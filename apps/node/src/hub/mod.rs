//! The MCP hub (M2 §1.8): the one MCP server every harness gets. It speaks MCP Streamable HTTP
//! (JSON responses) to harnesses, proxies `tools/call` to the user's trusted stdio servers,
//! enforces the tool policy, and logs every call as an `mcp_call` event.

pub mod downstream;
pub mod policy;
pub mod trust;

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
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
use crate::outbox::{Draft, Store, open_db};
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
}

struct InFlight {
    downstream: Arc<Downstream>,
    downstream_id: u64,
    cancel: oneshot::Sender<()>,
}

struct HubSession {
    harness: HarnessId,
    policy: Policy,
    servers: HashMap<McpServerName, Arc<Downstream>>,
    exposed: BTreeMap<String, Exposed>,
    inflight: AtomicUsize,
    calls: Mutex<HashMap<String, InFlight>>,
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
    trust: TrustTable,
    db: std::path::PathBuf,
    sessions: Mutex<HashMap<SessionId, Arc<HubSession>>>,
    /// MCP session id to (bearer token, Alethio session).
    mcp_ids: Mutex<HashMap<String, (String, SessionId)>>,
}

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
    pub fn new(store: Arc<Store>, secrets: McpSecrets, trust: TrustTable, db: &Path) -> Arc<Self> {
        Arc::new(Self { store, secrets, trust, db: db.to_path_buf(), sessions: Mutex::default(), mcp_ids: Mutex::default() })
    }

    /// Spawns the session's trusted servers and builds its exposed tool map. Untrusted servers
    /// are listed, not spawned. Also records the snapshot for `alethio-node mcp list`.
    pub async fn open(&self, session: &SessionId, harness: &HarnessId, snapshot: &RegistrySnapshot, session_home: &Path) -> HubOpened {
        if let Ok(c) = open_db(&self.db) {
            let _ = c.execute("INSERT OR REPLACE INTO last_registry(id, snapshot) VALUES (1, ?)", [serde_json::to_string(snapshot).expect("json")]);
        }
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
            let dir = session_home.join("mcp").join(name.as_str());
            let log = session_home.join("mcp").join(format!("{name}.stderr"));
            let started = match Downstream::spawn(command, args, vars, &dir, &log).await {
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
                                exposed.insert(x, Exposed { server: name.clone(), tool, def });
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
        let policy = Policy::from_snapshot(snapshot);
        out.tools = exposed.iter().filter(|(_, x)| policy.decide(&x.server, &x.tool, harness).0 == Verdict::Allow).map(|(n, _)| n.clone()).collect();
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
        let draft = Draft { eid: self.store.mint_eid(), actor: Actor::Node { node: self.store.node().clone() }, causation_id: None, body: fit(EventBody::McpCall(call)) };
        if let Err(e) = self.store.append(session, vec![draft]) {
            eprintln!("hub: outbox append failed for {session}: {e}");
        }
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
            {
                let key = msg["params"]["requestId"].to_string();
                let found = lock_recover(&hs.calls).remove(&key);
                if let Some(c) = found {
                    c.downstream.notify("notifications/cancelled", json!({"requestId": c.downstream_id, "reason": msg["params"]["reason"]})).await;
                    let _ = c.cancel.send(());
                }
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
            .filter(|(_, x)| hs.policy.decide(&x.server, &x.tool, &hs.harness).0 == Verdict::Allow)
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
        let (verdict, rule_id) = hs.policy.decide(&x.server, &x.tool, &hs.harness);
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
        if hs.inflight.fetch_add(1, Ordering::SeqCst) >= MAX_INFLIGHT {
            hs.inflight.fetch_sub(1, Ordering::SeqCst);
            return rpc_error(id, -32000, "busy");
        }
        let d = hs.servers[&x.server].clone();
        record.server_pid = Some(d.pid as u64);
        let mut forwarded = params.clone();
        forwarded["name"] = json!(x.tool);
        let (outcome, reply) = match d.send("tools/call", forwarded).await {
            Err(_) => (McpCallOutcome::ServerError, rpc_result(id, tool_error("the MCP server is not running"))),
            Ok((downstream_id, rx)) => {
                let (cancel, cancelled) = oneshot::channel();
                let key = id.to_string();
                lock_recover(&hs.calls).insert(key.clone(), InFlight { downstream: d.clone(), downstream_id, cancel });
                let r = tokio::select! {
                    r = tokio::time::timeout(CALL_TIMEOUT, rx) => match r {
                        Ok(Ok(v)) => Ok(Some(v)),
                        Ok(Err(_)) => Err(CallError::Closed),
                        Err(_) => Err(CallError::Timeout),
                    },
                    _ = cancelled => Ok(None),
                };
                lock_recover(&hs.calls).remove(&key);
                match r {
                    Ok(None) => (McpCallOutcome::Cancelled, rpc_result(id, tool_error("cancelled"))),
                    Ok(Some(v)) if v.get("error").is_some() => {
                        record.result = truncate(v["error"].clone());
                        (McpCallOutcome::ToolError, json!({"jsonrpc": "2.0", "id": id, "error": v["error"]}))
                    }
                    Ok(Some(v)) => {
                        let result = v["result"].clone();
                        if serde_json::to_vec(&result).map(|b| b.len()).unwrap_or(0) > MAX_RESULT {
                            (McpCallOutcome::ResultTooLarge, rpc_result(id, tool_error("result too large")))
                        } else {
                            record.result = truncate(result.clone());
                            (if result["isError"] == true { McpCallOutcome::ToolError } else { McpCallOutcome::Ok }, rpc_result(id, result))
                        }
                    }
                    Err(CallError::Timeout) => (McpCallOutcome::Timeout, rpc_result(id, tool_error("timed out"))),
                    Err(CallError::Closed) => (McpCallOutcome::ServerError, rpc_result(id, tool_error("the MCP server closed"))),
                }
            }
        };
        hs.inflight.fetch_sub(1, Ordering::SeqCst);
        record.outcome = outcome;
        record.duration_ms = started.elapsed().as_millis() as u64;
        self.log(&grant.session, record);
        reply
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
