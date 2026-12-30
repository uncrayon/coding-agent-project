//! The MCP hub (M2 §1.8): the one MCP server every harness gets. It speaks MCP Streamable HTTP
//! (JSON responses) to harnesses, proxies `tools/call` to the user's trusted stdio servers,
//! enforces the tool policy, and logs every call as an `mcp_call` event.

pub mod downstream;
pub mod policy;
pub mod trust;

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alethio_protocol::*;
use bytes::Bytes;
use http::{HeaderMap, Method, Response, StatusCode};
use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::local_http::{Body, full, json_response};
use crate::mapping::{fit, truncate};
use crate::outbox::{Draft, Store};
use crate::secrets::McpSecrets;
use crate::tokens::{Grant, TokenState, lock_recover};
use downstream::{CallError, Downstream};
use policy::Policy;
use trust::{TrustTable, launch_sha256};

pub const PROTOCOL_VERSIONS: [&str; 3] = ["2025-03-26", "2025-06-18", "2025-11-25"];
const MAX_EXPOSED: usize = 50;
const MAX_RESULT: usize = 4 << 20;
const CALL_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_INFLIGHT: usize = 8;

struct Exposed {
    server: McpServerName,
    tool: String,
    def: Value,
    /// Served by the control plane over the link (M3 §1.7), not by a downstream process.
    native: bool,
}

/// The longest a native call waits for its reply: the control plane holds a wait or an inbox
/// long-poll for at most 25 s, and every harness waits at least 30 s for a tool (M3 P0).
const NATIVE_WITHIN: Duration = Duration::from_secs(28);

/// A call's cancel handle, keyed in `HubSession::calls` by the harness's JSON-RPC id. The reason
/// is forwarded downstream in `notifications/cancelled`.
struct InFlight {
    call: HubCallId,
    cancel: oneshot::Sender<Value>,
}

/// One of a session's `MAX_INFLIGHT` call slots, released when the call task ends however it ends.
struct Slot(Arc<HubSession>);

impl Slot {
    fn take(hs: &Arc<HubSession>) -> Option<Self> {
        if hs.inflight.fetch_add(1, Ordering::SeqCst) >= MAX_INFLIGHT {
            hs.inflight.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some(Self(hs.clone()))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.inflight.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Held by the request future. If the harness drops the request before the call task finishes,
/// dropping this cancels the call; the task still logs it and frees its slot.
struct CancelOnDrop {
    hs: Arc<HubSession>,
    key: String,
    call: HubCallId,
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if let Some(c) = self.hs.take_call(&self.key, Some(&self.call)) {
            let _ = c.cancel.send(json!("client disconnected"));
        }
    }
}

struct HubSession {
    harness: HarnessId,
    policy: Policy,
    servers: HashMap<McpServerName, Arc<Downstream>>,
    exposed: BTreeMap<String, Exposed>,
    inflight: AtomicUsize,
    calls: Mutex<HashMap<String, InFlight>>,
}

impl HubSession {
    /// Removes the call registered under `key`, only if it is `call` when one is given.
    fn take_call(&self, key: &str, call: Option<&HubCallId>) -> Option<InFlight> {
        let mut calls = lock_recover(&self.calls);
        if call.is_some_and(|c| calls.get(key).is_some_and(|f| &f.call != c)) {
            return None;
        }
        calls.remove(key)
    }
}

/// A sandboxed session's hub servers (M5.2 §1.9): each runs under its own spec, with its
/// working dir and log under `dir` (`<work_root>/hub/<session>`), which no agent can reach.
pub struct HubSandbox {
    pub sandbox: Arc<crate::process::sandbox::Sandbox>,
    pub session: crate::process::sandbox::SessionRef,
    pub dir: PathBuf,
}

/// What `open` did, for the `compiled` event and the session's error events.
#[derive(Debug, Default)]
pub struct HubOpened {
    pub tools: Vec<String>,
    pub untrusted: Vec<UntrustedServer>,
    pub dropped: Vec<DroppedTool>,
    pub errors: Vec<String>,
}

pub struct Hub {
    store: Arc<Store>,
    secrets: McpSecrets,
    /// Set by `serve`; absent, no native tool is listed.
    coord: Mutex<Option<Arc<crate::coord::CoordClient>>>,
    /// A repo-backed spawner's fork snapshot, pushed before its `fork` spawn is forwarded (M4 §1.6).
    fork_hook: Mutex<Option<ForkHook>>,
    a2a: Mutex<Option<crate::secrets::A2aSecrets>>,
    client: reqwest::Client,
    trust: TrustTable,
    sessions: Mutex<HashMap<SessionId, Arc<HubSession>>>,
    /// MCP session id to (bearer token, Alethio session).
    mcp_ids: Mutex<HashMap<String, (String, SessionId)>>,
}

/// Snapshots and pushes a spawner's worktree for a cross-node `fork`; `Err` refuses the spawn.
pub type ForkHook = Arc<dyn Fn(&SessionId, &HubCallId) -> Result<Option<ForkRef>, String> + Send + Sync>;

fn exposed_name(server: &McpServerName, tool: &str) -> Result<String, DropReason> {
    let name = format!("{server}__{tool}");
    if !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        Err(DropReason::BadName)
    } else if name.len() > MAX_EXPOSED {
        Err(DropReason::NameTooLong)
    } else {
        Ok(name)
    }
}

fn rpc_result(id: &Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn rpc_error(id: &Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

fn tool_error(text: &str) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": true})
}

fn random_id() -> String {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).expect("os randomness");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

impl Hub {
    pub fn new(store: Arc<Store>, secrets: McpSecrets, trust: TrustTable) -> Arc<Self> {
        Arc::new(Self { store, secrets, trust, coord: Mutex::default(), fork_hook: Mutex::default(), a2a: Mutex::default(), client: crate::a2a::client(), sessions: Mutex::default(), mcp_ids: Mutex::default() })
    }

    /// Connects native tools to the control plane, and outbound A2A to its secrets.
    pub fn set_fork_hook(&self, hook: ForkHook) {
        *lock_recover(&self.fork_hook) = Some(hook);
    }

    pub fn connect(&self, coord: Arc<crate::coord::CoordClient>, a2a: crate::secrets::A2aSecrets) {
        *lock_recover(&self.coord) = Some(coord);
        *lock_recover(&self.a2a) = Some(a2a);
    }

    /// A call refused before the hub read it, because the token came from another process group.
    pub fn refuse_peer(&self, session: &SessionId, pid: Option<i32>) {
        let mut c = unresolved("", McpCallOutcome::DeniedPeer, &format!("peer_mismatch pid={}", pid.map(|p| p.to_string()).unwrap_or_else(|| "unknown".into())));
        c.tool = "(unread)".into();
        c.exposed_as = "(unread)".into();
        self.log(session, c);
    }

    /// Spawns the session's trusted servers and builds its exposed tool map. Untrusted servers
    /// are listed, not spawned.
    pub async fn open(&self, session: &SessionId, harness: &HarnessId, snapshot: &RegistrySnapshot, session_home: &Path, agent: Option<&AgentSetup>) -> HubOpened {
        self.open_with(session, harness, snapshot, session_home, agent, None).await
    }

    /// `open`, with the session's servers under `sandbox` when its launch took the profile.
    pub async fn open_with(&self, session: &SessionId, harness: &HarnessId, snapshot: &RegistrySnapshot, session_home: &Path, agent: Option<&AgentSetup>, sandbox: Option<&HubSandbox>) -> HubOpened {
        let mut out = HubOpened::default();
        let mut servers = HashMap::new();
        let mut exposed = BTreeMap::new();
        for item in &snapshot.items {
            let RegistryItem::McpServer { name, command, args, env, secret_env } = item else { continue };
            let sha = launch_sha256(item).expect("mcp_server");
            if !self.trust.is_trusted(name, &sha) {
                out.untrusted.push(UntrustedServer { server: name.clone(), launch_sha256: sha });
                continue;
            }
            let mut vars: Vec<(String, String)> = ["PATH", "LANG"].iter().filter_map(|k| std::env::var(k).ok().map(|v| (k.to_string(), v))).collect();
            vars.extend(env.iter().map(|(k, v)| (k.to_string(), v.clone())));
            for var in secret_env {
                match self.secrets.get(name, var) {
                    Some(v) => vars.push((var.to_string(), v)),
                    None => out.errors.push(format!("mcp server {name}: secret mcp/{name}/{var} is not set on this node")),
                }
            }
            let base = sandbox.map_or_else(|| session_home.join("mcp"), |s| s.dir.clone());
            let dir = base.join(name.as_str());
            let log = base.join(format!("{name}.stderr"));
            let mut launch = crate::process::LaunchSpec { program: command.into(), args: args.clone(), env: vars, cwd: dir.clone() };
            if let Some(s) = sandbox
                && let Err(e) = std::fs::create_dir_all(&dir).map_err(|e| e.to_string()).and_then(|()| s.sandbox.hub_spec(&s.session, &dir)).and_then(|spec| s.sandbox.wrap(&spec, &mut launch))
            {
                out.errors.push(format!("mcp server {name}: {e}"));
                continue;
            }
            let started = match Downstream::spawn(&launch, &log).await {
                Ok(d) => d,
                Err(e) => {
                    out.errors.push(format!("mcp server {name}: {e}"));
                    continue;
                }
            };
            match started.handshake().await {
                Ok(tools) => {
                    for def in tools {
                        let tool = def["name"].as_str().unwrap_or("").to_string();
                        match exposed_name(name, &tool) {
                            Ok(x) => {
                                exposed.insert(x, Exposed { server: name.clone(), tool, def, native: false });
                            }
                            Err(reason) => out.dropped.push(DroppedTool { server: name.clone(), tool, reason }),
                        }
                    }
                    servers.insert(name.clone(), started);
                }
                Err(e) => {
                    started.kill();
                    out.errors.push(format!("mcp server {name}: {e}"));
                }
            }
        }
        if let Some(a) = agent
            && lock_recover(&self.coord).is_some()
        {
            for t in &a.tools {
                if let Ok(x) = exposed_name(&t.server, &t.tool) {
                    let def = json!({ "name": x, "description": t.description, "inputSchema": t.input_schema });
                    exposed.insert(x, Exposed { server: t.server.clone(), tool: t.tool.clone(), def, native: true });
                }
            }
        }
        let policy = Policy::from_snapshot(snapshot).with_deny(agent.map(|a| a.deny.clone()).unwrap_or_default());
        out.tools = exposed.iter().filter(|(_, x)| policy.decide(&x.server, &x.tool, harness, x.native).0 == Verdict::Allow).map(|(n, _)| n.clone()).collect();
        let hs = HubSession { harness: harness.clone(), policy, servers, exposed, inflight: AtomicUsize::new(0), calls: Mutex::default() };
        lock_recover(&self.sessions).insert(session.clone(), Arc::new(hs));
        out
    }

    /// Kills each downstream group and forgets the session's MCP session ids.
    pub async fn close(&self, session: &SessionId) {
        let hs = lock_recover(&self.sessions).remove(session);
        if let Some(hs) = hs {
            for d in hs.servers.values() {
                d.kill();
            }
        }
        lock_recover(&self.mcp_ids).retain(|_, (_, s)| s != session);
    }

    fn log(&self, session: &SessionId, call: McpCall) {
        log_call(&self.store, session, call);
    }

    pub async fn handle(&self, state: &TokenState, token: &str, method: &Method, headers: &HeaderMap, body: Bytes) -> Response<Body> {
        let grant = state.grant();
        let sid = headers.get("mcp-session-id").and_then(|v| v.to_str().ok()).map(str::to_string);
        if matches!(state, TokenState::Revoked(_)) {
            if method == Method::POST {
                let msg: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                self.log(&grant.session, unresolved(msg["method"].as_str().unwrap_or(""), McpCallOutcome::ServerError, "revoked"));
            }
            return full(StatusCode::UNAUTHORIZED, "unauthorized");
        }
        if method == Method::GET {
            return full(StatusCode::METHOD_NOT_ALLOWED, "the hub opens no server-to-client stream");
        }
        let check_sid = |sid: &Option<String>| -> Result<(), Response<Body>> {
            let Some(id) = sid else { return Err(full(StatusCode::BAD_REQUEST, "missing Mcp-Session-Id")) };
            match lock_recover(&self.mcp_ids).get(id) {
                Some((t, _)) if t == token => Ok(()),
                _ => Err(full(StatusCode::NOT_FOUND, "unknown MCP session")),
            }
        };
        if method == Method::DELETE {
            if let Err(r) = check_sid(&sid) {
                return r;
            }
            lock_recover(&self.mcp_ids).remove(sid.as_deref().unwrap_or(""));
            return full(StatusCode::NO_CONTENT, Bytes::new());
        }
        if method != Method::POST {
            return full(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
        }
        let msg: Value = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => return json_response(StatusCode::OK, &rpc_error(&Value::Null, -32700, "parse error")),
        };
        if msg.is_array() {
            return json_response(StatusCode::OK, &rpc_error(&Value::Null, -32600, "batching is not supported"));
        }
        let id = msg.get("id").cloned();
        let rpc_method = msg["method"].as_str().unwrap_or("");
        if rpc_method == "initialize" {
            let asked = msg["params"]["protocolVersion"].as_str().unwrap_or("");
            let version = if PROTOCOL_VERSIONS.contains(&asked) { asked } else { "2025-11-25" };
            let new_id = random_id();
            lock_recover(&self.mcp_ids).insert(new_id.clone(), (token.to_string(), grant.session.clone()));
            let result = json!({"protocolVersion": version, "capabilities": {"tools": {"listChanged": false}}, "serverInfo": {"name": "alethio", "version": env!("CARGO_PKG_VERSION")}});
            let mut r = json_response(StatusCode::OK, &rpc_result(id.as_ref().unwrap_or(&Value::Null), result));
            r.headers_mut().insert("mcp-session-id", new_id.parse().expect("hex"));
            return r;
        }
        if let Err(r) = check_sid(&sid) {
            return r;
        }
        let hs = lock_recover(&self.sessions).get(&grant.session).cloned();
        let Some(id) = id else {
            if rpc_method == "notifications/cancelled"
                && let Some(hs) = &hs
                && let Some(c) = hs.take_call(&msg["params"]["requestId"].to_string(), None)
            {
                let _ = c.cancel.send(msg["params"]["reason"].clone());
            }
            return full(StatusCode::ACCEPTED, Bytes::new());
        };
        let reply = match (rpc_method, &hs) {
            ("ping", _) => rpc_result(&id, json!({})),
            ("tools/list", Some(hs)) => rpc_result(&id, json!({"tools": self.listed(hs)})),
            ("tools/list", None) => rpc_result(&id, json!({"tools": []})),
            ("tools/call", Some(hs)) => self.call(grant, hs, &id, &msg["params"]).await,
            ("tools/call", None) => rpc_result(&id, tool_error("no MCP servers for this session")),
            _ => rpc_error(&id, -32601, "method not found"),
        };
        json_response(StatusCode::OK, &reply)
    }

    fn listed(&self, hs: &HubSession) -> Vec<Value> {
        hs.exposed
            .iter()
            .filter(|(_, x)| hs.policy.decide(&x.server, &x.tool, &hs.harness, x.native).0 == Verdict::Allow)
            .map(|(name, x)| {
                let mut def = x.def.clone();
                def["name"] = json!(name);
                def
            })
            .collect()
    }

    async fn call(&self, grant: &Grant, hs: &Arc<HubSession>, id: &Value, params: &Value) -> Value {
        let started = Instant::now();
        let name = params["name"].as_str().unwrap_or("").to_string();
        let arguments = params.get("arguments").cloned().unwrap_or(json!({}));
        let Some(x) = hs.exposed.get(&name) else {
            let mut c = unresolved(&name, McpCallOutcome::UnknownTool, "unknown tool");
            c.arguments = truncate(arguments);
            self.log(&grant.session, c);
            return rpc_result(id, tool_error(&format!("unknown tool {name}")));
        };
        let (verdict, rule_id) = hs.policy.decide(&x.server, &x.tool, &hs.harness, x.native);
        let mut record = McpCall {
            call_id: HubCallId::parse(format!("hc_{}", ulid::Ulid::generate())).expect("valid"),
            server: Some(x.server.clone()),
            tool: x.tool.clone(),
            exposed_as: name.clone(),
            arguments: truncate(arguments),
            verdict: Some(verdict),
            policy: Some(McpPolicy { registry_version: hs.policy.version, rule_id: rule_id.clone() }),
            outcome: McpCallOutcome::Denied,
            result: Value::Null,
            server_pid: None,
            duration_ms: 0,
            error: None,
        };
        if verdict != Verdict::Allow {
            let text = format!("denied by policy {}", rule_id.as_ref().map(|r| format!("rule {r}")).unwrap_or_else(|| "default".into()));
            record.duration_ms = started.elapsed().as_millis() as u64;
            self.log(&grant.session, record);
            return rpc_result(id, tool_error(&text));
        }
        let Some(slot) = Slot::take(hs) else {
            record.outcome = McpCallOutcome::Busy;
            record.error = Some(format!("all {MAX_INFLIGHT} call slots of this session are taken"));
            record.duration_ms = started.elapsed().as_millis() as u64;
            self.log(&grant.session, record);
            return rpc_error(id, -32000, "busy");
        };
        if x.native {
            let reply = self.native(&grant.session, &name, params.get("arguments").cloned().unwrap_or(json!({})), &mut record).await;
            drop(slot);
            record.duration_ms = started.elapsed().as_millis() as u64;
            self.log(&grant.session, record);
            return rpc_result(id, reply);
        }
        let key = id.to_string();
        let (cancel, cancelled) = oneshot::channel();
        lock_recover(&hs.calls).insert(key.clone(), InFlight { call: record.call_id.clone(), cancel });
        let guard = CancelOnDrop { hs: hs.clone(), key, call: record.call_id.clone() };
        let d = hs.servers[&x.server].clone();
        let mut forwarded = params.clone();
        forwarded["name"] = json!(x.tool);
        let task = tokio::spawn(run_call(slot, self.store.clone(), grant.session.clone(), d, forwarded, record, id.clone(), started, cancelled));
        let reply = task.await.unwrap_or_else(|_| rpc_error(id, -32603, "internal error"));
        drop(guard);
        reply
    }
}

impl Hub {
    /// One native call: screened for exact secret values, then forwarded to the control plane.
    /// `a2a__call` makes the outbound call from here between two coordination calls.
    async fn native(&self, session: &SessionId, exposed: &str, args: Value, record: &mut McpCall) -> Value {
        let Some(coord) = lock_recover(&self.coord).clone() else {
            record.outcome = McpCallOutcome::ServerError;
            return tool_error("the control plane link is not configured");
        };
        if self.store.redactor.has_exact(&args) {
            record.outcome = McpCallOutcome::RejectedSecret;
            record.error = Some("a registered secret value is in the arguments; nothing was sent".into());
            return tool_error("refused: the arguments contain a secret value; nothing was sent");
        }
        let hook = lock_recover(&self.fork_hook).clone();
        let fork = match hook.filter(|_| exposed == "agents__spawn" && args["workspace"] == "fork") {
            Some(hook) => {
                let (s, c) = (session.clone(), record.call_id.clone());
                match tokio::task::spawn_blocking(move || hook(&s, &c)).await.unwrap_or_else(|e| Err(e.to_string())) {
                    Ok(f) => f,
                    Err(e) => {
                        record.outcome = McpCallOutcome::ToolError;
                        record.error = Some(if e.starts_with("fork_secret") { "fork_secret".into() } else { "fork_failed".into() });
                        return tool_error(&e);
                    }
                }
            }
            None => None,
        };
        let reply = match coord.call_with(session, &record.call_id, exposed, args.clone(), fork, NATIVE_WITHIN).await {
            Ok(r) => r,
            Err(_) => {
                record.outcome = McpCallOutcome::Timeout;
                return tool_error("the control plane did not answer; call again");
            }
        };
        let reply = if exposed == "a2a__call" && reply.ok { self.a2a_out(session, &coord, &reply, &args).await } else { reply };
        // Codex shows its model this in place of `content`, so the text has to be in it too.
        let mut structured = match reply.data {
            Value::Object(data) => data,
            Value::Null => Default::default(),
            data => [("value".to_string(), data)].into_iter().collect(),
        };
        structured.insert("reply".into(), reply.text.clone().into());
        let result = json!({
            "content": [{ "type": "text", "text": reply.text }],
            "structuredContent": structured,
            "isError": !reply.ok,
        });
        record.result = truncate(result.clone());
        record.outcome = if reply.ok { McpCallOutcome::Ok } else { McpCallOutcome::ToolError };
        record.error = reply.code.clone();
        result
    }

    async fn a2a_out(&self, session: &SessionId, coord: &crate::coord::CoordClient, out: &CoordReply, args: &Value) -> CoordReply {
        let agent = out.data["agent"].as_str().unwrap_or_default().to_string();
        let card = out.data["card_url"].as_str().unwrap_or_default().to_string();
        let bearer = match (out.data["auth"].as_str(), A2aName::parse(agent.clone())) {
            (Some("bearer_secret"), Ok(name)) => lock_recover(&self.a2a).as_ref().and_then(|s| s.token(&name)),
            _ => None,
        };
        let text = args["text"].as_str().unwrap_or_default();
        let reply = crate::a2a::call(&self.client, &card, bearer.as_deref(), text, Duration::from_secs(120)).await;
        let back = match &reply {
            Ok((t, state)) => json!({ "agent": agent, "out": out.data["message_id"], "text": t, "state": state }),
            Err(e) => json!({ "agent": agent, "out": out.data["message_id"], "error": e.0 }),
        };
        let call = HubCallId::parse(format!("hc_{}", ulid::Ulid::generate())).expect("valid");
        coord.call(session, &call, "a2a__reply", back, NATIVE_WITHIN).await.unwrap_or(CoordReply {
            ok: false,
            code: Some("unavailable".into()),
            text: "the control plane did not answer".into(),
            data: Value::Null,
        })
    }
}

/// Runs one allowed call to the end and logs it, detached from the request so a harness that
/// drops the connection cannot skip the log or leak the slot.
#[allow(clippy::too_many_arguments)]
async fn run_call(
    slot: Slot,
    store: Arc<Store>,
    session: SessionId,
    d: Arc<Downstream>,
    forwarded: Value,
    mut record: McpCall,
    id: Value,
    started: Instant,
    cancelled: oneshot::Receiver<Value>,
) -> Value {
    let key = id.to_string();
    record.server_pid = Some(d.pid as u64);
    let (outcome, reply) = match d.send("tools/call", forwarded).await {
        Err(_) => (McpCallOutcome::ServerError, rpc_result(&id, tool_error("the MCP server is not running"))),
        Ok((downstream_id, rx)) => {
            let r = tokio::select! {
                r = tokio::time::timeout(CALL_TIMEOUT, rx) => match r {
                    Ok(Ok(v)) => Ok(v),
                    Ok(Err(_)) => Err(CallError::Closed),
                    Err(_) => Err(CallError::Timeout),
                },
                Ok(reason) = cancelled => {
                    record.error = reason.as_str().map(str::to_string);
                    d.notify("notifications/cancelled", json!({"requestId": downstream_id, "reason": reason})).await;
                    Err(CallError::Cancelled)
                }
            };
            if r.is_err() {
                d.forget(downstream_id);
            }
            match r {
                Ok(v) if v.get("error").is_some() => {
                    record.result = truncate(v["error"].clone());
                    (McpCallOutcome::ToolError, json!({"jsonrpc": "2.0", "id": id, "error": v["error"]}))
                }
                Ok(v) => {
                    let result = v["result"].clone();
                    if serde_json::to_vec(&result).map(|b| b.len()).unwrap_or(0) > MAX_RESULT {
                        (McpCallOutcome::ResultTooLarge, rpc_result(&id, tool_error("result too large")))
                    } else {
                        record.result = truncate(result.clone());
                        (if result["isError"] == true { McpCallOutcome::ToolError } else { McpCallOutcome::Ok }, rpc_result(&id, result))
                    }
                }
                Err(CallError::Cancelled) => (McpCallOutcome::Cancelled, rpc_result(&id, tool_error("cancelled"))),
                Err(CallError::Timeout) => (McpCallOutcome::Timeout, rpc_result(&id, tool_error("timed out"))),
                Err(CallError::Closed) => (McpCallOutcome::ServerError, rpc_result(&id, tool_error("the MCP server closed"))),
            }
        }
    };
    slot.0.take_call(&key, Some(&record.call_id));
    record.outcome = outcome;
    record.duration_ms = started.elapsed().as_millis() as u64;
    log_call(&store, &session, record);
    reply
}

fn log_call(store: &Store, session: &SessionId, call: McpCall) {
    let draft = Draft { eid: store.mint_eid(), actor: Actor::Node { node: store.node().clone() }, causation_id: None, body: fit(EventBody::McpCall(call)) };
    if let Err(e) = store.append(session, vec![draft]) {
        eprintln!("hub: outbox append failed for {session}: {e}");
    }
}

fn unresolved(tool: &str, outcome: McpCallOutcome, error: &str) -> McpCall {
    McpCall {
        call_id: HubCallId::parse(format!("hc_{}", ulid::Ulid::generate())).expect("valid"),
        server: None,
        tool: tool.into(),
        exposed_as: tool.into(),
        arguments: Value::Null,
        verdict: None,
        policy: None,
        outcome,
        result: Value::Null,
        server_pid: None,
        duration_ms: 0,
        error: Some(error.into()),
    }
}
