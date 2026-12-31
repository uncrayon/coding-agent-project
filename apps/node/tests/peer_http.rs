//! Peer binding on the loopback server (M3 §3): a token from a process outside its session's
//! group is refused 403 and logged in that session; `--unsafe-trust-peer-pid` admits one pid.

mod common;

use std::os::unix::process::CommandExt as _;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

use alethio_node::gateway::{Gateway, GatewayProfile, pricing::PriceTable};
use alethio_node::hub::Hub;
use alethio_node::hub::trust::TrustTable;
use alethio_node::local_http::{self, PeerCheck};
use alethio_node::outbox::Store;
use alethio_node::secrets;
use alethio_node::tokens::{Grant, Tokens};
use alethio_protocol::*;
use serde_json::json;

async fn serve(trusted_pid: Option<i32>) -> (String, Arc<Store>, SessionId, String, tempfile::TempDir) {
    serve_led(trusted_pid, Arc::new(Mutex::new(1))).await
}

/// `serve`, with the session's group leader read from `leader`.
async fn serve_led(trusted_pid: Option<i32>, leader: Arc<Mutex<i32>>) -> (String, Arc<Store>, SessionId, String, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("node.sqlite");
    let store = Arc::new(Store::open(&db, NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap()).unwrap());
    let (providers, mcp) = secrets::open(&db).unwrap();
    let tokens = Arc::new(Tokens::default());
    let gateway = Gateway::new(store.clone(), GatewayProfile::bundled(), PriceTable::bundled(), providers, None, tokens.clone());
    let hub = Hub::new(store.clone(), mcp, TrustTable::new(&db));
    let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let in_group = session.clone();
    let check = PeerCheck { groups: Arc::new(move || vec![(in_group.clone(), *leader.lock().unwrap())]), trusted_pid };
    let server = local_http::bind(0, tokens.clone(), gateway, hub, Some(check)).await.unwrap();
    let token = tokens.mint(Grant::gateway(session.clone(), HarnessId::parse("codex").unwrap(), "deepseek-flash".into())).expose().to_string();
    (format!("http://{}", server.addr), store, session, token, dir)
}

async fn post(url: &str, path: &str, token: &str, body: serde_json::Value) -> u16 {
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    client.post(format!("{url}{path}")).bearer_auth(token).json(&body).send().await.unwrap().status().as_u16()
}

#[tokio::test]
async fn a_token_from_outside_its_group_is_403_and_logged_in_its_session() {
    let (url, store, session, token, _dir) = serve(None).await;
    let init = json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}});
    assert_eq!(post(&url, "/mcp", &token, init).await, 403);
    assert_eq!(post(&url, "/anthropic/v1/messages", &token, json!({"model": "deepseek-flash", "max_tokens": 8})).await, 403);
    let kinds: Vec<String> = store
        .events(&session)
        .unwrap()
        .into_iter()
        .filter_map(|e| match e.body {
            EventBody::McpCall(c) => Some(format!("mcp:{:?}", c.outcome)),
            EventBody::ModelCall(c) => Some(format!("model:{:?}", c.outcome)),
            _ => None,
        })
        .collect();
    assert_eq!(kinds, vec!["mcp:DeniedPeer", "model:RejectedPeer"]);
    let pid = std::process::id().to_string();
    assert!(store.events(&session).unwrap().iter().all(|e| !serde_json::to_string(&e.body).unwrap().contains(&token)));
    assert!(serde_json::to_string(&store.events(&session).unwrap()[0].body).unwrap().contains(&pid), "the refusal names the peer pid");
}

#[tokio::test]
async fn the_trusted_pid_is_admitted() {
    let (url, _store, _session, token, _dir) = serve(Some(std::process::id() as i32)).await;
    let init = json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}});
    assert_eq!(post(&url, "/mcp", &token, init).await, 200);
}

/// The statuses of an MCP `initialize` and a model call that `curl` makes as `wrap` runs it, in a
/// group of its own that is the session's.
fn curls(url: &str, token: &str, leader: &Mutex<i32>, wrap: fn(&str) -> String) -> String {
    let curl = |path: &str| format!("curl -s -o /dev/null -w '%{{http_code}} ' --noproxy '*' -H 'authorization: Bearer {token}' -H 'content-type: application/json' -d \"$BODY\" {url}{path}");
    let script = format!("BODY=\"$INIT\"; {}; BODY=\"$CALL\"; {}", curl("/mcp"), curl("/anthropic/v1/messages"));
    let init = json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}});
    let child = Command::new("sh")
        .args(["-c", &format!("sleep 0.3; {}", wrap(&script))])
        .env("INIT", init.to_string())
        .env("CALL", json!({"model": "deepseek-flash", "max_tokens": 8}).to_string())
        .process_group(0)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    *leader.lock().unwrap() = child.id() as i32;
    String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_detached_shell_of_the_session_is_still_403_on_mcp_and_the_gateway() {
    let leader = Arc::new(Mutex::new(1));
    let (url, store, session, token, _dir) = serve_led(None, leader.clone()).await;
    let in_group = curls(&url, &token, &leader, |s| s.to_string());
    assert!(in_group.starts_with("200 "), "the same calls from the group itself are bound: {in_group}");
    let before = store.events(&session).unwrap().len();
    assert_eq!(curls(&url, &token, &leader, common::detached), "403 403 ");
    let kinds: Vec<String> = store.events(&session).unwrap()[before..]
        .iter()
        .filter_map(|e| match &e.body {
            EventBody::McpCall(c) => Some(format!("mcp:{:?}", c.outcome)),
            EventBody::ModelCall(c) => Some(format!("model:{:?}", c.outcome)),
            _ => None,
        })
        .collect();
    assert_eq!(kinds, vec!["mcp:DeniedPeer", "model:RejectedPeer"]);
}
