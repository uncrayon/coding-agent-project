//! The MCP hub against the real test server (scripts/e2e/mcp-ticket.mjs) and the official SDK
//! client (scripts/e2e/hub-client.mjs).

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use alethio_node::gateway::{Gateway, GatewayProfile, pricing::PriceTable};
use alethio_node::hub::trust::{TrustTable, launch_sha256};
use alethio_node::hub::{Hub, HubOpened};
use alethio_node::outbox::Store;
use alethio_node::tokens::{Grant, Tokens};
use alethio_node::{local_http, secrets};
use alethio_protocol::*;
use serde_json::{Value, json};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../..");

fn node_bin() -> String {
    std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|d| d.join("node")).find(|p| p.is_file()).unwrap().display().to_string()
}

fn snapshot(dir: &Path, rules: Value, extra_args: &[&str]) -> RegistrySnapshot {
    let mut args = vec![format!("{ROOT}/scripts/e2e/mcp-ticket.mjs")];
    args.extend(extra_args.iter().map(|s| s.to_string()));
    let items = json!([
        {"kind": "mcp_server", "name": "tickets", "command": node_bin(), "args": args, "env": [["TICKET_LOG", dir.join("log.jsonl")]], "secret_env": ["TICKET_SECRET"]},
        {"kind": "tool_policy", "name": "default", "rules": rules, "default_verdict": "deny"},
    ]);
    serde_json::from_value(json!({"version": 4, "sha256": "x", "items": items})).unwrap()
}

fn allow_ticket() -> Value {
    json!([{"id": "allow-ticket", "server": "tickets", "tool": "ticket", "harnesses": null, "verdict": "allow"}])
}

struct Rig {
    dir: tempfile::TempDir,
    url: String,
    store: Arc<Store>,
    hub: Arc<Hub>,
    trust: TrustTable,
    tokens: Arc<Tokens>,
    session: SessionId,
    token: String,
}

async fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("node.sqlite");
    let store = Arc::new(Store::open(&db, NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap()).unwrap());
    secrets::set(&db, "mcp/tickets/TICKET_SECRET", "s3cret").unwrap();
    let (providers, mcp) = secrets::open(&db).unwrap();
    let tokens = Arc::new(Tokens::default());
    let gateway = Gateway::new(store.clone(), GatewayProfile::bundled(), PriceTable::bundled(), providers, None, tokens.clone());
    let trust = TrustTable::new(&db);
    let hub = Hub::new(store.clone(), mcp, trust.clone());
    let server = local_http::bind(0, tokens.clone(), gateway, hub.clone(), None).await.unwrap();
    let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let token = tokens.mint(Grant { session: session.clone(), harness: HarnessId::parse("codex").unwrap(), model: "m".into() }).expose().to_string();
    Rig { dir, url: format!("http://{}/mcp", server.addr), store, hub, trust, tokens, session, token }
}

impl Rig {
    async fn open(&self, s: &RegistrySnapshot, trusted: bool) -> HubOpened {
        if trusted {
            let sha = launch_sha256(&s.items[0]).unwrap();
            self.trust.trust(&McpServerName::parse("tickets").unwrap(), &sha).unwrap();
        }
        self.hub.open(&self.session, &HarnessId::parse("codex").unwrap(), s, &self.dir.path().join("home"), None).await
    }

    async fn rpc(&self, token: &str, sid: Option<&str>, body: Value) -> (u16, Option<String>, Value) {
        let mut req = reqwest::Client::builder().no_proxy().build().unwrap().post(&self.url).bearer_auth(token).json(&body);
        if let Some(s) = sid {
            req = req.header("mcp-session-id", s);
        }
        let resp = req.send().await.unwrap();
        let status = resp.status().as_u16();
        let sid = resp.headers().get("mcp-session-id").map(|v| v.to_str().unwrap().to_string());
        (status, sid, resp.json().await.unwrap_or(Value::Null))
    }

    async fn init(&self, version: &str) -> (String, Value) {
        let (s, sid, v) = self.rpc(&self.token, None, json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": version, "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}})).await;
        assert_eq!(s, 200);
        (sid.unwrap(), v)
    }

    async fn call(&self, sid: &str, name: &str) -> Value {
        self.rpc(&self.token, Some(sid), json!({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": name, "arguments": {"nonce": "n-1"}}})).await.2
    }

    fn mcp_calls(&self) -> Vec<McpCall> {
        self.store.events(&self.session).unwrap().into_iter().filter_map(|e| if let EventBody::McpCall(c) = e.body { Some(c) } else { None }).collect()
    }

    fn ticket_log(&self) -> Vec<Value> {
        std::fs::read_to_string(self.dir.path().join("log.jsonl")).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }
}

#[tokio::test]
async fn sdk_client_initializes_lists_calls_and_deletes() {
    let r = rig().await;
    r.open(&snapshot(r.dir.path(), allow_ticket(), &[]), true).await;
    let out = tokio::process::Command::new(node_bin())
        .arg(format!("{ROOT}/scripts/e2e/hub-client.mjs"))
        .args(["--url", &r.url, "--call", "tickets__ticket", "--args", r#"{"nonce":"sdk"}"#])
        .env("ALETHIO_GATEWAY_TOKEN", &r.token)
        .env_remove("HTTP_PROXY")
        .env_remove("http_proxy")
        .output()
        .await
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("RESULT PASS"), "{stdout}\n{}", String::from_utf8_lossy(&out.stderr));
    assert!(stdout.contains(r#"TOOLS ["tickets__ticket"]"#), "{stdout}");
    assert!(stdout.contains(r#""sent":true"#), "DELETE sent with the session id: {stdout}");
}

#[tokio::test]
async fn protocol_version_session_ids_get_and_batch() {
    let r = rig().await;
    r.open(&snapshot(r.dir.path(), allow_ticket(), &[]), true).await;
    let (_, v) = r.init("2025-06-18").await;
    assert_eq!(v["result"]["protocolVersion"], "2025-06-18", "known version echoed");
    let (sid, v) = r.init("1999-01-01").await;
    assert_eq!(v["result"]["protocolVersion"], "2025-11-25", "unknown version gets the latest");
    let list = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"});
    assert_eq!(r.rpc(&r.token, None, list.clone()).await.0, 400, "missing Mcp-Session-Id 400");
    let other = r.tokens.mint(Grant { session: r.session.clone(), harness: HarnessId::parse("codex").unwrap(), model: "m".into() });
    assert_eq!(r.rpc(other.expose(), Some(&sid), list.clone()).await.0, 404, "session id from another token 404");
    let get = reqwest::Client::builder().no_proxy().build().unwrap().get(&r.url).bearer_auth(&r.token).send().await.unwrap();
    assert_eq!(get.status(), 405);
    let (_, _, batch) = r.rpc(&r.token, Some(&sid), json!([list])).await;
    assert_eq!(batch["error"]["code"], -32600);
    let (_, _, unknown) = r.rpc(&r.token, Some(&sid), json!({"jsonrpc": "2.0", "id": 2, "method": "server/discover"})).await;
    assert_eq!(unknown["error"]["code"], -32601);
}

#[tokio::test]
async fn policy_lists_allowed_tools_only_and_denied_call_never_reaches_downstream() {
    let r = rig().await;
    let opened = r.open(&snapshot(r.dir.path(), allow_ticket(), &[]), true).await;
    assert_eq!(opened.tools, vec!["tickets__ticket"]);
    let (sid, _) = r.init("2025-11-25").await;
    let (_, _, list) = r.rpc(&r.token, Some(&sid), json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})).await;
    let names: Vec<&str> = list["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names, vec!["tickets__ticket"]);
    let denied = r.call(&sid, "tickets__forbidden").await;
    assert_eq!(denied["result"]["isError"], true);
    assert!(r.ticket_log().is_empty(), "denied call never reaches downstream");
    let ok = r.call(&sid, "tickets__ticket").await;
    assert_ne!(ok["result"]["isError"], true, "{ok}");
    assert!(ok["result"]["content"][0]["text"].as_str().unwrap().starts_with("T-"));
    let calls = r.mcp_calls();
    assert_eq!((calls[0].outcome, calls[0].policy.as_ref().unwrap().rule_id.clone()), (McpCallOutcome::Denied, None));
    assert_eq!(calls[1].outcome, McpCallOutcome::Ok);
    assert_eq!(calls[1].policy.as_ref().unwrap().registry_version, RegistryVersion(4));
    assert_eq!(calls[1].policy.as_ref().unwrap().rule_id.as_ref().unwrap().as_str(), "allow-ticket");
    let log = r.ticket_log();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0]["pid"].as_u64(), calls[1].server_pid, "every TICKET_LOG line has one ok mcp_call with the same server_pid");
    assert_eq!(calls[1].result["content"][0]["text"], log[0]["ticket"], "result is verbatim");
}

#[tokio::test]
async fn default_deny_with_no_policy_and_rule_harness_filter() {
    let r = rig().await;
    let codex_only_dsh = json!([{"id": "dsh-only", "server": "tickets", "tool": "*", "harnesses": ["dsh"], "verdict": "allow"}]);
    let opened = r.open(&snapshot(r.dir.path(), codex_only_dsh, &[]), true).await;
    assert!(opened.tools.is_empty(), "a rule for dsh does not allow codex");
}

#[tokio::test]
async fn untrusted_server_not_spawned_and_changed_args_make_it_untrusted() {
    let r = rig().await;
    let s = snapshot(r.dir.path(), allow_ticket(), &[]);
    let trusted_sha = launch_sha256(&s.items[0]).unwrap();
    r.trust.trust(&McpServerName::parse("tickets").unwrap(), &trusted_sha).unwrap();
    let changed = snapshot(r.dir.path(), allow_ticket(), &["--prefix", "x"]);
    let opened = r.open(&changed, false).await;
    assert_eq!(opened.untrusted.len(), 1);
    assert_ne!(opened.untrusted[0].launch_sha256, trusted_sha);
    assert!(opened.tools.is_empty());
}

#[tokio::test]
async fn revoked_token_gets_401_and_close_kills_downstream_group() {
    let r = rig().await;
    r.open(&snapshot(r.dir.path(), allow_ticket(), &[]), true).await;
    let (sid, _) = r.init("2025-11-25").await;
    r.call(&sid, "tickets__ticket").await;
    let pid = r.mcp_calls()[0].server_pid.unwrap() as i32;
    assert!(alethio_node::process::is_alive(pid), "the downstream runs");
    r.hub.close(&r.session).await;
    r.tokens.revoke(&r.session);
    for _ in 0..100 {
        if alethio_node::process::group_members(pid).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(alethio_node::process::group_members(pid).is_empty(), "downstream group killed");
    let (status, _, _) = r.rpc(&r.token, Some(&sid), json!({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "tickets__ticket"}})).await;
    assert_eq!(status, 401);
    let last = r.mcp_calls().pop().unwrap();
    assert_eq!((last.outcome, last.error.as_deref()), (McpCallOutcome::ServerError, Some("revoked")));
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn downstream_cwd_is_the_empty_per_session_dir_and_env_is_built_from_empty() {
    let r = rig().await;
    r.open(&snapshot(r.dir.path(), allow_ticket(), &[]), true).await;
    let (sid, _) = r.init("2025-11-25").await;
    r.call(&sid, "tickets__ticket").await;
    let pid = r.mcp_calls()[0].server_pid.unwrap();
    let cwd = std::fs::read_link(format!("/proc/{pid}/cwd")).unwrap();
    assert_eq!(cwd, r.dir.path().join("home/mcp/tickets").canonicalize().unwrap());
    let environ = std::fs::read(format!("/proc/{pid}/environ")).unwrap();
    let mut names: Vec<String> = environ.split(|b| *b == 0).filter(|v| !v.is_empty()).map(|v| String::from_utf8_lossy(v).split('=').next().unwrap().to_string()).collect();
    names.sort();
    names.retain(|n| n != "LANG");
    assert_eq!(names, vec!["PATH", "TICKET_LOG", "TICKET_SECRET"]);
    r.hub.close(&r.session).await;
}

#[tokio::test]
async fn harness_dropping_calls_mid_flight_never_wedges_the_hub() {
    let r = rig().await;
    let rules = json!([{"id": "allow-all", "server": "tickets", "tool": "*", "harnesses": null, "verdict": "allow"}]);
    r.open(&snapshot(r.dir.path(), rules, &[]), true).await;
    let (sid, _) = r.init("2025-11-25").await;
    let impatient = reqwest::Client::builder().no_proxy().timeout(Duration::from_millis(300)).build().unwrap();
    for n in 0..9 {
        let body = json!({"jsonrpc": "2.0", "id": 100 + n, "method": "tools/call", "params": {"name": "tickets__wait", "arguments": {"ms": 30000}}});
        let sent = impatient.post(&r.url).bearer_auth(&r.token).header("mcp-session-id", &sid).json(&body).send().await;
        assert!(sent.unwrap_err().is_timeout(), "call {n} dropped by the client");
    }
    let ok = r.call(&sid, "tickets__ticket").await;
    assert!(ok["result"]["content"][0]["text"].as_str().is_some_and(|t| t.starts_with("T-")), "hub still serves after 9 dropped calls: {ok}");
    let dropped = |calls: &[McpCall]| calls.iter().filter(|c| c.outcome == McpCallOutcome::Cancelled && c.error.as_deref() == Some("client disconnected")).count();
    for _ in 0..100 {
        if dropped(&r.mcp_calls()) == 9 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let calls = r.mcp_calls();
    assert_eq!(dropped(&calls), 9, "every dropped call is logged as cancelled: {calls:?}");
    assert_eq!(calls.iter().filter(|c| c.outcome == McpCallOutcome::Ok).count(), 1);
    r.hub.close(&r.session).await;
}

#[tokio::test]
async fn cancelled_notification_ends_the_running_call_and_logs_it() {
    let r = rig().await;
    let rules = json!([{"id": "allow-all", "server": "tickets", "tool": "*", "harnesses": null, "verdict": "allow"}]);
    r.open(&snapshot(r.dir.path(), rules, &[]), true).await;
    let (sid, _) = r.init("2025-11-25").await;
    let started = std::time::Instant::now();
    let wait = r.rpc(&r.token, Some(&sid), json!({"jsonrpc": "2.0", "id": "w-1", "method": "tools/call", "params": {"name": "tickets__wait", "arguments": {"ms": 30000}}}));
    let cancel = async {
        tokio::time::sleep(Duration::from_millis(300)).await;
        r.rpc(&r.token, Some(&sid), json!({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": "w-1", "reason": "user stop"}})).await
    };
    let ((_, _, reply), (accepted, _, _)) = tokio::join!(wait, cancel);
    assert_eq!(accepted, 202);
    assert_eq!(reply["result"]["content"][0]["text"], "cancelled", "{reply}");
    assert!(started.elapsed() < Duration::from_secs(10), "the call ended on cancel, not on the tool");
    let calls = r.mcp_calls();
    assert_eq!((calls[0].outcome, calls[0].error.as_deref()), (McpCallOutcome::Cancelled, Some("user stop")));
    r.hub.close(&r.session).await;
}
