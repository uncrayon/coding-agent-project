//! Native tools (M3 §1.7): the hub lists the control plane's tools, applies inherited deny rules
//! and the native defaults, screens exact secret values, forwards each call as a `coord` frame
//! and logs it as an `mcp_call`; a session over its call slots logs `busy` (carry-over f).

use std::sync::Arc;
use std::time::Duration;

use alethio_node::coord::CoordClient;
use alethio_node::gateway::{Gateway, GatewayProfile, pricing::PriceTable};
use alethio_node::hub::Hub;
use alethio_node::hub::trust::TrustTable;
use alethio_node::local_http;
use alethio_node::outbox::Store;
use alethio_node::secrets;
use alethio_node::tokens::{Grant, Tokens};
use alethio_protocol::*;
use serde_json::{Value, json};
use tokio::sync::mpsc;

struct Rig {
    _dir: tempfile::TempDir,
    url: String,
    store: Arc<Store>,
    session: SessionId,
    token: String,
    coord: Arc<CoordClient>,
    frames: mpsc::UnboundedReceiver<String>,
}

fn tool(server: &str, name: &str) -> NativeTool {
    NativeTool { server: McpServerName::parse(server).unwrap(), tool: name.into(), description: format!("{server} {name}"), input_schema: json!({"type": "object"}) }
}

async fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("node.sqlite");
    let store = Arc::new(Store::open(&db, NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap()).unwrap());
    secrets::set(&db, "a2a/echo/token", "a2atok-0123456789abcdef").unwrap();
    for v in secrets::all_values(&db) {
        store.redactor.add(&v);
    }
    let (providers, mcp) = secrets::open(&db).unwrap();
    let tokens = Arc::new(Tokens::new(store.redactor.clone()));
    let gateway = Gateway::new(store.clone(), GatewayProfile::bundled(), PriceTable::bundled(), providers, None, tokens.clone());
    let hub = Hub::new(store.clone(), mcp, TrustTable::new(&db));
    let coord = CoordClient::new();
    let (tx, frames) = mpsc::unbounded_channel();
    coord.attach(tx);
    hub.connect(coord.clone(), secrets::A2aSecrets::new(&db));
    let server = local_http::bind(0, tokens.clone(), gateway, hub.clone(), None).await.unwrap();
    let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let token = tokens.mint(Grant::gateway(session.clone(), HarnessId::parse("codex").unwrap(), "m".into())).expose().to_string();
    let deny = serde_json::from_value::<ToolRule>(json!({"id": "no-topic", "server": "topic", "tool": "*", "harnesses": null, "verdict": "deny"})).unwrap();
    let setup = AgentSetup {
        required_api_lease: None,
        root: session.clone(),
        parent: None,
        name: AgentName::parse("root").unwrap(),
        depth: 0,
        profile: None,
        role: None,
        skills: None,
        brief_md: None,
        checks: vec![],
        limits: SessionLimits::default(),
        floor: ApprovalFloor::Escalation,
        deny: vec![deny],
        tools: vec![tool("agents", "status"), tool("agents", "wait"), tool("topic", "subscribe"), tool("a2a", "call")],
    };
    hub.open(&session, &HarnessId::parse("codex").unwrap(), &RegistrySnapshot::empty(), &dir.path().join("home"), Some(&setup)).await;
    Rig { _dir: dir, url: format!("http://{}/mcp", server.addr), store, session, token, coord, frames }
}

impl Rig {
    async fn rpc(&self, sid: Option<&str>, body: Value) -> Value {
        let mut req = reqwest::Client::builder().no_proxy().build().unwrap().post(&self.url).bearer_auth(&self.token).json(&body);
        if let Some(s) = sid {
            req = req.header("mcp-session-id", s);
        }
        let resp = req.send().await.unwrap();
        let sid = resp.headers().get("mcp-session-id").map(|v| v.to_str().unwrap().to_string());
        let mut v: Value = resp.json().await.unwrap_or(Value::Null);
        if let Some(s) = sid {
            v["sid"] = json!(s);
        }
        v
    }

    async fn init(&self) -> String {
        let v = self.rpc(None, json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}})).await;
        v["sid"].as_str().unwrap().to_string()
    }

    fn calls(&self) -> Vec<McpCall> {
        self.store.events(&self.session).unwrap().into_iter().filter_map(|e| if let EventBody::McpCall(c) = e.body { Some(c) } else { None }).collect()
    }
}

fn call_body(id: u64, name: &str, args: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {"name": name, "arguments": args}})
}

#[tokio::test]
async fn native_tools_are_listed_by_policy_and_a_call_round_trips_through_the_link() {
    let mut r = rig().await;
    let sid = r.init().await;
    let list = r.rpc(Some(&sid), json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})).await;
    let names: Vec<&str> = list["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names, vec!["agents__status", "agents__wait"], "a2a is denied by default and topic by the inherited profile rule");
    let url = r.url.clone();
    let token = r.token.clone();
    let sid2 = sid.clone();
    let call = tokio::spawn(async move {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        client.post(&url).bearer_auth(&token).header("mcp-session-id", sid2).json(&call_body(2, "agents__status", json!({"agents": null}))).send().await.unwrap().json::<Value>().await.unwrap()
    });
    let frame: Value = serde_json::from_str(&tokio::time::timeout(Duration::from_secs(5), r.frames.recv()).await.unwrap().unwrap()).unwrap();
    assert_eq!((frame["t"].as_str(), frame["tool"].as_str(), frame["session"].as_str()), (Some("coord"), Some("agents__status"), Some(r.session.as_str())));
    let call_id = HubCallId::parse(frame["call"].as_str().unwrap()).unwrap();
    r.coord.on_reply(call_id.clone(), CoordReply { ok: true, code: None, text: "--- notices ---\nno children".into(), data: json!({"agents": []}) });
    let reply = call.await.unwrap();
    assert_eq!(reply["result"]["content"][0]["text"], "--- notices ---\nno children");
    assert_eq!(reply["result"]["isError"], false);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let logged = r.calls();
    assert_eq!((logged[0].server.as_ref().map(|s| s.as_str()), logged[0].outcome, &logged[0].call_id), (Some("agents"), McpCallOutcome::Ok, &call_id));
    let denied = r.rpc(Some(&sid), call_body(3, "topic__subscribe", json!({"topic": "x"}))).await;
    assert_eq!(denied["result"]["isError"], true);
    assert!(r.frames.try_recv().is_err(), "a denied call sends no frame");
}

/// Codex shows its model `structuredContent` in place of the text, so the text must be in both.
#[tokio::test]
async fn the_structured_result_of_a_native_call_carries_the_text() {
    let mut r = rig().await;
    let sid = r.init().await;
    for (ok, data, expected) in [
        (false, Value::Null, json!({"reply": "why it was refused"})),
        (true, json!({"agents": []}), json!({"agents": [], "reply": "why it was refused"})),
    ] {
        let (url, token, sid) = (r.url.clone(), r.token.clone(), sid.clone());
        let call = tokio::spawn(async move {
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            client.post(&url).bearer_auth(&token).header("mcp-session-id", sid).json(&call_body(2, "agents__status", json!({"agents": null}))).send().await.unwrap().json::<Value>().await.unwrap()
        });
        let frame: Value = serde_json::from_str(&tokio::time::timeout(Duration::from_secs(5), r.frames.recv()).await.unwrap().unwrap()).unwrap();
        r.coord.on_reply(HubCallId::parse(frame["call"].as_str().unwrap()).unwrap(), CoordReply { ok, code: None, text: "why it was refused".into(), data });
        assert_eq!(call.await.unwrap()["result"]["structuredContent"], expected);
    }
}

#[tokio::test]
async fn a_secret_value_in_arguments_is_rejected_on_the_node_and_redacted_in_the_log() {
    let mut r = rig().await;
    let sid = r.init().await;
    let v = r.rpc(Some(&sid), call_body(4, "agents__status", json!({"note": "here is a2atok-0123456789abcdef"}))).await;
    assert_eq!(v["result"]["isError"], true);
    assert!(r.frames.try_recv().is_err(), "no coord frame left the node");
    tokio::time::sleep(Duration::from_millis(100)).await;
    let c = r.calls().pop().unwrap();
    assert_eq!(c.outcome, McpCallOutcome::RejectedSecret);
    assert_eq!(c.arguments["note"], "here is <redacted:secret>");
}

#[tokio::test]
async fn the_ninth_concurrent_call_is_busy_and_logged() {
    let mut r = rig().await;
    let sid = r.init().await;
    let mut waits = Vec::new();
    for i in 0..8 {
        let (url, token, sid) = (r.url.clone(), r.token.clone(), sid.clone());
        waits.push(tokio::spawn(async move {
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            client.post(&url).bearer_auth(&token).header("mcp-session-id", sid).json(&call_body(10 + i, "agents__wait", json!({"agents": ["a"]}))).send().await.unwrap().json::<Value>().await.unwrap()
        }));
    }
    let mut ids = Vec::new();
    for _ in 0..8 {
        let f: Value = serde_json::from_str(&tokio::time::timeout(Duration::from_secs(5), r.frames.recv()).await.unwrap().unwrap()).unwrap();
        ids.push(HubCallId::parse(f["call"].as_str().unwrap()).unwrap());
    }
    let ninth = r.rpc(Some(&sid), call_body(99, "agents__status", json!({}))).await;
    assert_eq!(ninth["error"]["message"], "busy");
    for id in ids {
        r.coord.on_reply(id, CoordReply { ok: true, code: None, text: "done".into(), data: json!({}) });
    }
    for w in waits {
        w.await.unwrap();
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(r.calls().iter().any(|c| c.outcome == McpCallOutcome::Busy && c.exposed_as == "agents__status"));
}
