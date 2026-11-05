//! Peer binding on the loopback server (M3 §3): a token from a process outside its session's
//! group is refused 403 and logged in that session; `--unsafe-trust-peer-pid` admits one pid.

use std::sync::Arc;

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
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("node.sqlite");
    let store = Arc::new(Store::open(&db, NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap()).unwrap());
    let (providers, mcp) = secrets::open(&db).unwrap();
    let tokens = Arc::new(Tokens::default());
    let gateway = Gateway::new(store.clone(), GatewayProfile::bundled(), PriceTable::bundled(), providers, None, tokens.clone());
    let hub = Hub::new(store.clone(), mcp, TrustTable::new(&db));
    let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let in_group = session.clone();
    let check = PeerCheck { groups: Arc::new(move || vec![(in_group.clone(), 1)]), trusted_pid };
    let server = local_http::bind(0, tokens.clone(), gateway, hub, Some(check)).await.unwrap();
    let token = tokens.mint(Grant { session: session.clone(), harness: HarnessId::parse("codex").unwrap(), model: "deepseek-flash".into() }).expose().to_string();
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
