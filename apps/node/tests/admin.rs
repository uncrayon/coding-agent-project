//! The loopback admin routes (M5.2 §1.6, unit L1a2): `/admin/logins/*` answer only the node
//! token, after M5.1's Host and Origin check and before the session-token lookup.
#![cfg(feature = "test-fake-upstream")]

mod common;

use std::net::SocketAddr;
use std::sync::Arc;

use alethio_node::gateway::{Gateway, GatewayProfile, pricing::PriceTable};
use alethio_node::local_http::{Admin, PeerCheck, admin_routes, bind_node};
use alethio_node::tokens::{Grant, Tokens};
use alethio_protocol::{HarnessId, NodeId, SessionId};
use common::logins::{Host, LoginsRig};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const NODE_TOKEN: &str = "node-token-for-admin-tests";

struct Server {
    addr: SocketAddr,
    tokens: Arc<Tokens>,
    _rig: LoginsRig,
}

/// A loopback server with the admin routes; `peers` as the node passes them.
async fn server(name: &str, peers: Option<PeerCheck>) -> Server {
    let rig = LoginsRig::new(name, Host::NoSandbox).await;
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Arc::new(alethio_node::outbox::Store::open(&rig.node_db(), node).unwrap());
    let (providers, mcp) = alethio_node::secrets::open(&rig.node_db()).unwrap();
    let tokens = Arc::new(Tokens::default());
    let gateway = Gateway::new(store.clone(), GatewayProfile::bundled(), PriceTable::bundled(), providers, None, tokens.clone());
    let hub = alethio_node::hub::Hub::new(store, mcp, alethio_node::hub::trust::TrustTable::new(&rig.node_db()));
    let admin = Admin { node_token: NODE_TOKEN.into(), logins: rig.logins.clone() };
    let s = bind_node(0, tokens.clone(), gateway, hub, peers, None, Some(admin)).await.unwrap();
    Server { addr: s.addr, tokens, _rig: rig }
}

fn every_peer() -> [(&'static str, Option<PeerCheck>); 3] {
    let none: Arc<dyn Fn() -> Vec<(SessionId, i32)> + Send + Sync> = Arc::new(Vec::new);
    [
        ("no peer check", None),
        ("an unknown peer", Some(PeerCheck { groups: none.clone(), trusted_pid: None })),
        ("a trusted peer", Some(PeerCheck { groups: none, trusted_pid: Some(std::process::id() as i32) })),
    ]
}

impl Server {
    fn session_token(&self, revoked: bool) -> String {
        let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
        let grant = Grant::gateway(session.clone(), HarnessId::parse("codex").unwrap(), "deepseek-flash".into());
        let t = self.tokens.mint(grant).expose().to_string();
        if revoked {
            self.tokens.revoke(&session);
        }
        t
    }

    /// One raw HTTP/1.1 request, so the test sets `Host` and `Origin` exactly.
    async fn call(&self, method: &str, path: &str, headers: &[(&str, &str)]) -> (u16, String) {
        let mut s = tokio::net::TcpStream::connect(self.addr).await.unwrap();
        let mut req = format!("{method} {path} HTTP/1.1\r\nconnection: close\r\ncontent-length: 0\r\n");
        if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
            req.push_str(&format!("host: {}\r\n", self.addr));
        }
        for (k, v) in headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        req.push_str("\r\n");
        s.write_all(req.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        s.read_to_end(&mut raw).await.unwrap();
        let text = String::from_utf8_lossy(&raw).to_string();
        let status = text.split_whitespace().nth(1).unwrap().parse().unwrap();
        (status, text.split_once("\r\n\r\n").map(|(_, b)| b.to_string()).unwrap_or_default())
    }
}

fn bearer(t: &str) -> String {
    format!("Bearer {t}")
}

#[tokio::test]
async fn no_bearer_or_an_unknown_one_is_401_and_every_session_token_is_403_admin_needs_node_token_on_every_admin_route_whatever_its_peer() {
    for (peer, check) in every_peer() {
        let s = server("admin-auth", check).await;
        let (live, revoked) = (bearer(&s.session_token(false)), bearer(&s.session_token(true)));
        for (path, method) in admin_routes() {
            for m in [method.as_str(), "GET", "POST"] {
                let at = format!("{m} {path} with {peer}");
                assert_eq!(s.call(m, path, &[]).await.0, 401, "no bearer, {at}");
                assert_eq!(s.call(m, path, &[("authorization", "Bearer not-a-token")]).await.0, 401, "an unknown bearer, {at}");
                for (what, header) in [("a live session token", ("authorization", live.as_str())), ("a revoked one", ("authorization", revoked.as_str()))] {
                    assert_eq!(s.call(m, path, &[header]).await, (403, "admin_needs_node_token".into()), "{what}, {at}");
                }
                let key = live.strip_prefix("Bearer ").unwrap();
                assert_eq!(s.call(m, path, &[("x-api-key", key)]).await, (403, "admin_needs_node_token".into()), "x-api-key, {at}");
            }
        }
    }
}

#[tokio::test]
async fn the_node_token_reaches_an_admin_route_without_the_session_token_lookup_and_is_refused_on_every_other_route() {
    let (_, unknown_peer) = every_peer().into_iter().nth(1).unwrap();
    let s = server("admin-node-token", unknown_peer).await;
    let node = bearer(NODE_TOKEN);
    let auth = [("authorization", node.as_str())];
    let (status, body) = s.call("GET", "/admin/logins/status", &auth).await;
    assert_eq!(status, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    assert_eq!((v["storage"].as_str(), v["any_on"].as_bool(), v["logins"][0]["state"].as_str()), (Some("none"), Some(false), Some("no_sandbox")));
    let (status, body) = s.call("POST", "/admin/logins/chatgpt/check", &auth).await;
    assert_eq!((status, serde_json::from_str::<Value>(&body).unwrap()["state"].as_str()), (200, Some("no_sandbox")));
    assert_eq!(s.call("POST", "/admin/logins/status", &auth).await.0, 405);
    assert_eq!(s.call("GET", "/admin/logins/nothing", &auth).await.0, 404);
    for (m, path) in [("GET", "/openai/v1/models"), ("GET", "/anthropic/v1/models"), ("POST", "/openai/v1/responses"), ("POST", "/anthropic/v1/messages"), ("POST", "/mcp"), ("GET", "/elsewhere")] {
        assert_eq!(s.call(m, path, &auth).await.0, 401, "the node token on {m} {path}");
    }
}

#[tokio::test]
async fn a_request_with_a_foreign_host_or_an_origin_is_403_on_every_admin_route_before_the_bearer_is_read() {
    let s = server("admin-host", None).await;
    let node = bearer(NODE_TOKEN);
    for (path, method) in admin_routes() {
        let m = method.as_str();
        for bearer in [None, Some(node.as_str())] {
            let with = |extra: (&'static str, &'static str)| -> Vec<(&str, &str)> { bearer.map(|b| ("authorization", b)).into_iter().chain([extra]).collect() };
            assert_eq!(s.call(m, path, &with(("origin", "http://evil.example"))).await, (403, "forbidden".into()), "an Origin on {path}, bearer {}", bearer.is_some());
            assert_eq!(s.call(m, path, &with(("host", "evil.example"))).await, (403, "forbidden".into()), "a foreign Host on {path}, bearer {}", bearer.is_some());
            assert_eq!(s.call(m, path, &with(("host", "127.0.0.1:1"))).await, (403, "forbidden".into()), "another port on {path}");
        }
    }
}
