//! The gateway against a mock upstream that serves the P0 fixtures byte for byte.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::process::Stdio;
use std::time::Duration;

use alethio_node::gateway::pricing::{PriceTable, nanousd, tier_at};
use alethio_node::gateway::{Gateway, GatewayProfile, KeyHeader, ModelRoute, ProviderAuth, ProviderRoute, TestLimits};
use alethio_node::hub::Hub;
use alethio_node::hub::trust::TrustTable;
use alethio_node::outbox::Store;
use alethio_node::tokens::{Grant, TokenRoute, Tokens};
use alethio_node::{local_http, secrets};
use alethio_protocol::*;
use futures::FutureExt;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

const FIX: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/gateway/");

#[derive(Clone, Debug, Default)]
struct Seen {
    head: String,
    body: Vec<u8>,
}

/// One canned response per request: status, content type, body, and an optional cut after
/// `cut` bytes (the connection closes mid-body).
#[derive(Clone)]
struct Canned {
    status: u16,
    content_type: &'static str,
    body: Vec<u8>,
    cut: Option<usize>,
    delay: Duration,
    disconnect: bool,
}

async fn mock(canned: Canned) -> (String, Arc<Mutex<Vec<Seen>>>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let seen: Arc<Mutex<Vec<Seen>>> = Arc::default();
    let s2 = seen.clone();
    tokio::spawn(async move {
        loop {
            let (mut sock, _) = l.accept().await.unwrap();
            let canned = canned.clone();
            let seen = s2.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 65536];
                let (head, body_start) = loop {
                    let n = sock.read(&mut chunk).await.unwrap();
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break (String::from_utf8_lossy(&buf[..i]).to_string(), i + 4);
                    }
                };
                let len: usize = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
                while buf.len() < body_start + len {
                    let n = sock.read(&mut chunk).await.unwrap();
                    buf.extend_from_slice(&chunk[..n]);
                }
                seen.lock().unwrap().push(Seen { head, body: buf[body_start..body_start + len].to_vec() });
                tokio::time::sleep(canned.delay).await;
                if canned.disconnect { return; }
                let status_line = format!("HTTP/1.1 {} X\r\ncontent-type: {}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", canned.status, canned.content_type, canned.body.len());
                sock.write_all(status_line.as_bytes()).await.unwrap();
                let end = canned.cut.unwrap_or(canned.body.len());
                let _ = sock.write_all(&canned.body[..end]).await;
                let _ = sock.flush().await;
            });
        }
    });
    (url, seen)
}

struct Rig {
    url: String,
    store: Arc<Store>,
    tokens: Arc<Tokens>,
    gateway: Arc<Gateway>,
    session: SessionId,
    token: String,
    seen: Arc<Mutex<Vec<Seen>>>,
    _dir: tempfile::TempDir,
}

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(format!("{FIX}{name}")).unwrap()
}

fn canned(name: &str) -> Canned {
    let sse = name.ends_with(".txt");
    Canned { status: 200, content_type: if sse { "text/event-stream" } else { "application/json" }, body: fixture(name), cut: None, delay: Duration::ZERO, disconnect: false }
}

async fn rig(c: Canned, limits: Option<TestLimits>) -> Rig {
    rig_on_node(c, limits, None).await
}

async fn rig_on_node(c: Canned, limits: Option<TestLimits>, node: Option<NodeId>) -> Rig {
    let (upstream, seen) = mock(c).await;
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("node.sqlite");
    let node = node.unwrap_or_else(|| NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap());
    let store = Arc::new(Store::open(&db, node).unwrap());
    secrets::set(&db, "provider/deepseek", "sk-test-key").unwrap();
    let (providers, mcp) = secrets::open(&db).unwrap();
    let mut base = BTreeMap::new();
    base.insert(Wire::AnthropicMessages, format!("{upstream}/anthropic"));
    base.insert(Wire::OpenaiResponses, upstream.clone());
    let deepseek = ProviderId::parse("deepseek").unwrap();
    let profile = GatewayProfile {
        providers: vec![ProviderRoute { id: deepseek.clone(), base, auth: ProviderAuth::Key(KeyHeader::Bearer) }],
        models: vec![
            GatewayProfile::bundled().models.remove(0),
            ModelRoute { id: "alias".into(), provider: deepseek, upstream_model: "deepseek-flash".into(), display_name: None, price_id: None, context_window: None, max_output_tokens: None },
        ],
        helper_models: vec![alethio_node::gateway::HelperRule { harness: HarnessId::parse("claude-code").unwrap(), pattern: "claude-*-haiku*".into() }],
    };
    let tokens = Arc::new(Tokens::default());
    let gateway = Gateway::new(store.clone(), profile, PriceTable::bundled(), providers, limits, tokens.clone());
    let hub = Hub::new(store.clone(), mcp, TrustTable::new(&db));
    let server = local_http::bind(0, tokens.clone(), gateway.clone(), hub, None).await.unwrap();
    let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let token = tokens.mint(Grant::gateway(session.clone(), HarnessId::parse("claude-code").unwrap(), "deepseek-flash".into())).expose().to_string();
    Rig { url: format!("http://{}", server.addr), store, tokens, gateway, session, token, seen, _dir: dir }
}

impl Rig {
    fn client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    async fn post(&self, path: &str, body: &Value) -> reqwest::Response {
        Self::client().post(format!("{}{path}", self.url)).bearer_auth(&self.token).json(body).send().await.unwrap()
    }

    async fn calls(&self, n: usize) -> Vec<ModelCall> {
        for _ in 0..200 {
            let calls: Vec<ModelCall> = self.store.events(&self.session).unwrap().into_iter().filter_map(|e| if let EventBody::ModelCall(c) = e.body { Some(c) } else { None }).collect();
            if calls.len() >= n {
                return calls;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("fewer than {n} model_call events");
    }
}

fn anthropic_req(stream: bool) -> Value {
    json!({"model": "deepseek-flash", "max_tokens": 64, "stream": stream, "output_config": {"effort": "low"}, "messages": [{"role": "user", "content": "hi"}], "tools": [{"name": "Bash"}, {"name": "mcp__alethio__tickets__ticket"}]})
}

fn required_helper(r: &Rig, nanousd: u64, grant_lease: bool) -> SessionId {
    let root = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    r.gateway.set_limits(&r.session, SessionLimits { tokens: Some(1_000_000), nanousd: Some(nanousd) });
    r.gateway.set_tree(&r.session, &root);
    r.gateway.require_api_lease(&r.session);
    r.gateway.leases().set_refill_wait(Duration::from_millis(20));
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    r.gateway.leases().attach(tx, true);
    r.gateway.leases().session_started(&root, LeaseAmount { tokens: 1_000_000, nanousd });
    if grant_lease {
        r.gateway.leases().on_grant(&root, &BudgetLease { grant: LeaseAmount { tokens: 1_000_000, nanousd }, total_granted: LeaseAmount { tokens: 1_000_000, nanousd }, lease_id: "test".into() });
    }
    root
}

#[tokio::test]
async fn a_mixed_api_helper_needs_a_real_lease_and_sufficient_priced_room_before_upstream() {
    let r = rig(canned("anthropic_messages-json.json"), None).await;
    required_helper(&r, 1_000_000_000, false);
    assert_eq!(r.post("/anthropic/v1/messages", &anthropic_req(false)).await.status(), 429);
    assert!(r.seen.lock().unwrap().is_empty());
    assert_eq!(r.calls(1).await[0].error.as_deref(), Some("tree_budget_reached"));

    let r = rig(canned("anthropic_messages-json.json"), None).await;
    required_helper(&r, 500_000_000, true);
    let refusal = r.post("/anthropic/v1/messages", &anthropic_req(false)).await;
    assert_eq!(refusal.status(), 429);
    let body: Value = refusal.json().await.unwrap();
    assert_eq!(body["error"]["minimum_reservation_nanousd"], 786_432_000);
    assert_eq!(body["error"]["remaining_helper_nanousd"], 500_000_000);
    assert_eq!(body["error"]["helper_cap_nanousd"], 500_000_000);
    assert!(body["error"]["message"].as_str().unwrap().contains("$0.7864"));
    assert!(r.seen.lock().unwrap().is_empty());
    assert_eq!(r.calls(1).await[0].error.as_deref(), Some("session_budget_reached_nanousd"));
}

#[tokio::test]
async fn a_missing_successful_usage_keeps_the_full_provider_bound_and_blocks_another_paid_call() {
    let mut answer = canned("anthropic_messages-json.json");
    let mut body: Value = serde_json::from_slice(&answer.body).unwrap();
    body.as_object_mut().unwrap().remove("usage");
    answer.body = serde_json::to_vec(&body).unwrap();
    let r = rig(answer, None).await;
    let root = required_helper(&r, 1_000_000_000, true);
    let response = r.post("/anthropic/v1/messages", &anthropic_req(false)).await;
    assert_eq!(response.status(), 200);
    response.bytes().await.unwrap();
    let calls = r.calls(1).await;
    assert_eq!(calls[0].cost.as_ref().unwrap().nanousd, 786_432_000);
    assert_eq!(calls[0].error.as_deref(), Some("usage_uncertain_full_reservation_retained"));
    assert_eq!(r.gateway.leases().held(&root).unwrap().spent_nanousd, 786_432_000);
    r.gateway.set_limits(&r.session, SessionLimits { tokens: Some(1_000_000), nanousd: Some(1_000_000_000) });
    r.gateway.require_api_lease(&r.session);
    assert_eq!(r.post("/anthropic/v1/messages", &anthropic_req(false)).await.status(), 429);
    assert_eq!(r.seen.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_provider_that_accepts_the_request_then_disconnects_retains_the_uncertain_charge() {
    let mut answer = canned("anthropic_messages-json.json");
    answer.disconnect = true;
    let r = rig(answer, None).await;
    let root = required_helper(&r, 1_000_000_000, true);
    let response = r.post("/anthropic/v1/messages", &anthropic_req(false)).await;
    assert_eq!(response.status(), 502);
    response.bytes().await.unwrap();
    let calls = r.calls(1).await;
    assert_eq!(calls[0].outcome, ModelCallOutcome::UpstreamError);
    assert_eq!(calls[0].error.as_deref(), Some("usage_uncertain_full_reservation_retained"));
    assert_eq!(calls[0].cost.as_ref().unwrap().nanousd, 786_432_000);
    assert_eq!(r.gateway.leases().held(&root).unwrap().spent_nanousd, 786_432_000);
    assert_eq!(r.post("/anthropic/v1/messages", &anthropic_req(false)).await.status(), 429);
    assert_eq!(r.seen.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_late_transport_failure_after_tree_teardown_keeps_its_admitted_budget_policy() {
    let mut answer = canned("anthropic_messages-json.json");
    answer.disconnect = true;
    answer.delay = Duration::from_millis(200);
    let r = Arc::new(rig(answer, None).await);
    let root = required_helper(&r, 1_000_000_000, true);
    let pending = tokio::spawn({
        let r = r.clone();
        async move {
            let response = r.post("/anthropic/v1/messages", &anthropic_req(false)).await;
            let status = response.status();
            response.bytes().await.unwrap();
            status
        }
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        while r.seen.lock().unwrap().is_empty() { tokio::time::sleep(Duration::from_millis(5)).await; }
    }).await.unwrap();
    assert_eq!(r.gateway.forget_tree(&r.session), Some(root.clone()));
    r.gateway.leases().session_ended(&root);
    assert_eq!(pending.await.unwrap(), 502);
    let calls = r.calls(1).await;
    assert_eq!(calls[0].error.as_deref(), Some("usage_uncertain_full_reservation_retained"));
    assert_eq!(calls[0].cost.as_ref().unwrap().nanousd, 786_432_000);
    let ledger: Value = serde_json::from_str(&r.store.load_gateway_lease(&root).unwrap().unwrap()).unwrap();
    assert_eq!(ledger["held"]["spent_nanousd"], 786_432_000);
    assert_eq!(ledger["held"]["reserved_nanousd"], 0);
}

#[tokio::test]
async fn cancelling_the_request_future_after_dispatch_never_leaves_a_dangling_reservation() {
    let mut answer = canned("anthropic_messages-json.json");
    answer.delay = Duration::from_secs(5);
    let r = Arc::new(rig(answer, None).await);
    let root = required_helper(&r, 1_000_000_000, true);
    let grant = r.tokens.lookup(&r.token).unwrap().grant().clone();
    let pending = tokio::spawn({
        let r = r.clone();
        async move { r.gateway.handle(&grant,false,Wire::AnthropicMessages,None,&http::HeaderMap::new(),bytes::Bytes::from(serde_json::to_vec(&anthropic_req(false)).unwrap())).await }
    });
    tokio::time::timeout(Duration::from_secs(2),async {
        while r.seen.lock().unwrap().is_empty() { tokio::time::sleep(Duration::from_millis(5)).await; }
    }).await.unwrap();
    pending.abort();
    assert!(pending.await.unwrap_err().is_cancelled());
    assert_eq!(r.gateway.drain(&r.session,Duration::ZERO).await.cut,0);
    let fence: Value = serde_json::from_str(&r.store.load_gateway_fence(&r.session).unwrap().unwrap()).unwrap();
    assert_eq!(fence["reserved_nanousd"],0);
    assert_eq!(fence["nanousd"],786_432_000);
    assert_eq!(r.gateway.leases().held(&root).unwrap().reserved_nanousd,0);
    assert_eq!(r.gateway.leases().held(&root).unwrap().spent_nanousd,786_432_000);
    let calls = r.calls(1).await;
    assert_eq!(calls[0].error.as_deref(),Some("usage_uncertain_full_reservation_retained"));
    assert_eq!(calls[0].cost.as_ref().unwrap().nanousd,786_432_000);
}

#[tokio::test]
async fn cancelling_a_request_waiting_for_its_first_lease_refunds_the_unsent_reservation() {
    let r = Arc::new(rig(canned("anthropic_messages-json.json"),None).await);
    required_helper(&r,1_000_000_000,false);
    r.gateway.leases().set_refill_wait(Duration::from_secs(5));
    let grant = r.tokens.lookup(&r.token).unwrap().grant().clone();
    let pending = tokio::spawn({
        let r = r.clone();
        async move { r.gateway.handle(&grant,false,Wire::AnthropicMessages,None,&http::HeaderMap::new(),bytes::Bytes::from(serde_json::to_vec(&anthropic_req(false)).unwrap())).await }
    });
    tokio::time::timeout(Duration::from_secs(2),async {
        loop {
            let fence: Value = serde_json::from_str(&r.store.load_gateway_fence(&r.session).unwrap().unwrap()).unwrap();
            if fence["reserved_nanousd"] == 786_432_000 { break; }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }).await.unwrap();
    pending.abort();
    assert!(pending.await.unwrap_err().is_cancelled());
    assert_eq!(r.gateway.drain(&r.session,Duration::ZERO).await.cut,0);
    let fence: Value = serde_json::from_str(&r.store.load_gateway_fence(&r.session).unwrap().unwrap()).unwrap();
    assert_eq!(fence["reserved_nanousd"],0);
    assert_eq!(fence["nanousd"],0);
    assert!(r.seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn disconnecting_the_http_client_after_dispatch_settles_the_uncertain_reservation() {
    let mut answer = canned("anthropic_messages-json.json");
    answer.delay = Duration::from_secs(5);
    let r = rig(answer,None).await;
    let root = required_helper(&r,1_000_000_000,true);
    let address = r.url.strip_prefix("http://").unwrap();
    let mut socket = TcpStream::connect(address).await.unwrap();
    let body = serde_json::to_vec(&anthropic_req(false)).unwrap();
    let headers = format!("POST /anthropic/v1/messages HTTP/1.1\r\nHost: {address}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",r.token,body.len());
    socket.write_all(headers.as_bytes()).await.unwrap();
    socket.write_all(&body).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2),async {
        while r.seen.lock().unwrap().is_empty() { tokio::time::sleep(Duration::from_millis(5)).await; }
    }).await.unwrap();
    drop(socket);
    let calls = tokio::time::timeout(Duration::from_secs(2),r.calls(1)).await.unwrap();
    assert_eq!(calls[0].outcome,ModelCallOutcome::ClientAborted);
    assert_eq!(calls[0].error.as_deref(),Some("usage_uncertain_full_reservation_retained"));
    assert_eq!(calls[0].cost.as_ref().unwrap().nanousd,786_432_000);
    assert_eq!(r.gateway.drain(&r.session,Duration::ZERO).await.cut,0);
    let fence: Value = serde_json::from_str(&r.store.load_gateway_fence(&r.session).unwrap().unwrap()).unwrap();
    assert_eq!(fence["reserved_nanousd"],0);
    assert_eq!(fence["nanousd"],786_432_000);
    assert_eq!(r.gateway.leases().held(&root).unwrap().reserved_nanousd,0);
    assert_eq!(r.gateway.leases().held(&root).unwrap().spent_nanousd,786_432_000);
}

#[tokio::test]
async fn an_authenticated_body_finished_after_drain_cannot_start_an_upstream_request() {
    let r = rig(canned("anthropic_messages-json.json"), None).await;
    let root = required_helper(&r, 1_000_000_000, true);
    let address = r.url.strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(address).await.unwrap();
    let body = serde_json::to_vec(&anthropic_req(false)).unwrap();
    let headers = format!("POST /anthropic/v1/messages HTTP/1.1\r\nHost: {address}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n", r.token, body.len());
    stream.write_all(headers.as_bytes()).await.unwrap();
    let mut interim = vec![];
    tokio::time::timeout(Duration::from_secs(2), async {
        while !interim.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            assert_eq!(stream.read(&mut byte).await.unwrap(), 1);
            interim.extend(byte);
        }
    }).await.unwrap();
    assert!(String::from_utf8(interim).unwrap().starts_with("HTTP/1.1 100 Continue"));
    assert_eq!(r.gateway.drain(&r.session, Duration::ZERO).await.cut, 0);
    assert_eq!(r.gateway.forget_tree(&r.session), Some(root.clone()));
    r.gateway.leases().session_ended(&root);
    stream.write_all(&body).await.unwrap();
    let mut response = vec![];
    tokio::time::timeout(Duration::from_secs(2), stream.read_to_end(&mut response)).await.unwrap().unwrap();
    assert!(String::from_utf8(response).unwrap().starts_with("HTTP/1.1 401"));
    assert!(r.seen.lock().unwrap().is_empty());
    let calls = r.calls(1).await;
    assert_eq!(calls[0].outcome, ModelCallOutcome::RejectedRevoked);
    assert_eq!(calls[0].error.as_deref(), Some("session_closed_before_upstream"));
    assert!(calls[0].cost.is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn standalone_workerd_negotiates_real_leases_for_concurrent_subscription_task_helpers() {
    use alethio_node::{connector::{self, JobHandler, Link}, coord::CoordClient, outbox::{Draft, SessionRow}};
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../control-plane/test/mixed-node-fixture.ts");
    let mut cp = tokio::process::Command::new("node").arg(script).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).kill_on_drop(true).spawn().unwrap();
    let mut lines = BufReader::new(cp.stdout.take().unwrap()).lines();
    let config: Value = serde_json::from_str(&tokio::time::timeout(Duration::from_secs(30), lines.next_line()).await.unwrap().unwrap().unwrap()).unwrap();
    let node = NodeId::parse(config["node"].as_str().unwrap()).unwrap();
    let mut answer = canned("anthropic_messages-json.json");
    answer.delay = Duration::from_millis(100);
    let r = rig_on_node(answer, None, Some(node)).await;
    r.gateway.leases().set_refill_wait(Duration::from_secs(5));
    let coord = CoordClient::new();
    coord.set_leases(r.gateway.leases());
    let caps: NodeCapabilities = serde_json::from_value(json!({
        "os":"darwin-arm64", "features":["agents","leases","capabilities","logins","mixed_funding_v1"],"max_live_sessions":12,
        "workspaces":[{"provider":"git-worktree","ready":true,"detail":null}],
        "gateway":{"models":r.gateway.models()},
        "harnesses":[
            {"id":"codex","version":"fixture","adapter_version":"fixture","models":["deepseek-flash"],"efforts":["low"],"state":"ready","detail":null,"approval_model":"escalation_only","auth":"gateway_api_key","logins":[{"provider":"openai","state":"signed_in","models":["gpt-5-codex"]}]},
            {"id":"claude-code","version":"fixture","adapter_version":"fixture","models":["deepseek-flash"],"efforts":["low"],"state":"ready","detail":null,"approval_model":"per_tool","auth":"gateway_api_key"}
        ]
    })).unwrap();
    let (started, mut jobs) = tokio::sync::mpsc::unbounded_channel();
    let gateway = r.gateway.clone();
    let store = r.store.clone();
    let handler: JobHandler = Arc::new(move |session, _, job| {
        if let Job::StartSession { harness, model, agent: Some(setup), source, .. } = job {
            gateway.set_limits(&session, setup.limits);
            gateway.set_tree(&session, &setup.root);
            if setup.required_api_lease.unwrap_or(false) { gateway.require_api_lease(&session); }
            let dollars = if matches!(source, Some(ModelSource::Login { .. })) { 0 } else { setup.limits.nanousd.unwrap_or(1_000_000_000) };
            gateway.leases().session_started(&setup.root, LeaseAmount { tokens: setup.limits.tokens.unwrap_or(1_000_000), nanousd: dollars });
            store.put_session(&SessionRow { session: session.to_string(), harness: harness.to_string(), model, state:"running".into(), ..SessionRow::default() }).unwrap();
            let status = |state, turn| Draft { eid:store.mint_eid(), actor:Actor::Node {node:store.node().clone()}, causation_id:None, body:EventBody::Status(StatusChange {state,stop_reason:None,detail:None,turn,login:None}) };
            store.append(&session, vec![status(StatusState::Starting,None),status(StatusState::Running,Some(1))]).unwrap();
            started.send((session,setup,source)).unwrap();
        }
        async { JobResult::Ok }.boxed()
    });
    let connection = tokio::spawn(connector::run(r.store.clone(), Link { coord:Some(coord.clone()),cp_url:config["url"].as_str().unwrap().into(),token:config["token"].as_str().unwrap().into(),name:"mixed-node-fixture".into(),version:"fixture".into(),capabilities:caps,ping_every:Duration::from_millis(100) }, handler));
    let root_line = tokio::time::timeout(Duration::from_secs(15),lines.next_line()).await.unwrap().unwrap().unwrap();
    let root_data: Value = serde_json::from_str(&root_line).unwrap();
    let root = SessionId::parse(root_data["root"].as_str().unwrap()).unwrap();
    let (parent,_,source) = tokio::time::timeout(Duration::from_secs(5),jobs.recv()).await.unwrap().unwrap();
    assert_eq!(parent,root);
    assert_eq!(source,Some(ModelSource::Login {provider:LoginProvider::Openai}));
    let call = HubCallId::parse(format!("hc_{}",ulid::Ulid::generate())).unwrap();
    let spawned = coord.call(&root,&call,"agents__spawn",json!({"name":"paid-status","harness":"claude-code","model":"deepseek-flash","funding":"api","workspace":"fork","budget":{"nanousd":1_000_000_000},"brief":{"goal":"read-only status","acceptance":[{"id":"status","text":"report status"}],"report":"short status"}}),Duration::from_secs(10)).await.unwrap();
    assert!(spawned.ok,"{}",spawned.text);
    let (child,setup,source) = tokio::time::timeout(Duration::from_secs(5),jobs.recv()).await.unwrap().unwrap();
    assert_eq!(source,Some(ModelSource::Gateway));
    assert_eq!(setup.required_api_lease,Some(true));
    assert_eq!(setup.limits.nanousd,Some(1_000_000_000));
    let token = r.tokens.mint(Grant::gateway(child.clone(),HarnessId::parse("claude-code").unwrap(),"deepseek-flash".into())).expose().to_string();
    let client = Rig::client();
    let request = || client.post(format!("{}/anthropic/v1/messages",r.url)).bearer_auth(&token).json(&anthropic_req(false));
    let (a,b) = tokio::join!(request().send(),request().send());
    let (a,b) = (a.unwrap(),b.unwrap());
    assert_eq!((a.status().as_u16(),b.status().as_u16()),(200,200));
    a.bytes().await.unwrap(); b.bytes().await.unwrap();
    tokio::time::timeout(Duration::from_secs(3),async {
        while r.store.events(&child).unwrap().iter().filter(|e|matches!(e.body,EventBody::ModelCall(_))).count()<2 { tokio::time::sleep(Duration::from_millis(10)).await; }
    }).await.unwrap();
    assert_eq!(r.seen.lock().unwrap().len(),2);
    let held = r.gateway.leases().held(&root).unwrap();
    assert!(held.granted_nanousd>0 && held.granted_nanousd<=1_000_000_000);
    assert!(held.spent_nanousd>0 && held.spent_nanousd<1_000_000);
    assert_eq!(held.reserved_nanousd,0);
    assert_eq!(r.gateway.leases().reserve(&root,10,0,Duration::from_secs(1)).await,alethio_node::gateway::leases::LeaseCheck::Fits,"the subscription parent still has token room");
    r.gateway.leases().settle(&root,(10,0),(10,0));
    connection.abort();
    cp.stdin.take().unwrap().write_all(b"stop\n").await.unwrap();
    assert!(tokio::time::timeout(Duration::from_secs(10),cp.wait()).await.unwrap().unwrap().success());
}

#[tokio::test]
async fn a_mixed_api_helper_queues_concurrent_calls_until_known_actual_usage_releases_room() {
    let mut answer = canned("anthropic_messages-json.json");
    answer.delay = Duration::from_millis(100);
    let r = rig(answer, None).await;
    required_helper(&r, 1_000_000_000, true);
    let request = anthropic_req(false);
    let first = r.post("/anthropic/v1/messages", &request);
    let second = r.post("/anthropic/v1/messages", &request);
    let (a, b) = tokio::join!(first, second);
    let mut statuses = [a.status().as_u16(), b.status().as_u16()];
    statuses.sort();
    assert_eq!(statuses, [200, 200]);
    a.bytes().await.unwrap();
    b.bytes().await.unwrap();
    r.calls(2).await;
    assert_eq!(r.seen.lock().unwrap().len(), 2);
    let next = r.post("/anthropic/v1/messages", &anthropic_req(false)).await;
    assert_eq!(next.status(), 200);
    next.bytes().await.unwrap();
}

#[tokio::test]
async fn mixed_helpers_refuse_unknown_unpriced_models_and_unmodeled_modalities() {
    let r = rig(canned("anthropic_messages-json.json"), None).await;
    let harness = HarnessId::parse("claude-code").unwrap();
    assert_eq!(r.gateway.validate_api_helper(&harness, "deepseek-v4-flash-latest"), Err("api_helper_model_unknown"));
    assert_eq!(r.gateway.validate_api_helper(&harness, "alias"), Err("api_helper_pricing_unavailable"));
    required_helper(&r, 1_000_000_000, true);
    let mut req = anthropic_req(false);
    req["messages"][0]["content"] = json!([{"type":"image","source":{"type":"url","url":"https://example.invalid/image.png"}}]);
    assert_eq!(r.post("/anthropic/v1/messages", &req).await.status(), 503);
    assert!(r.seen.lock().unwrap().is_empty());
    let mut req = anthropic_req(false);
    req["tools"] = json!([{"type":"web_search_20250305","name":"web_search"}]);
    assert_eq!(r.post("/anthropic/v1/messages", &req).await.status(), 503);
    assert!(r.seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn provider_cards_observe_billing_failure_and_recovery_from_actual_gateway_responses() {
    let mut billing = canned("anthropic_messages-json.json");
    billing.status = 402;
    let r = rig(billing, None).await;
    r.post("/anthropic/v1/messages", &anthropic_req(false)).await.bytes().await.unwrap();
    r.calls(1).await;
    let providers = secrets::providers(&r._dir.path().join("node.sqlite")).unwrap();
    assert_eq!(providers.iter().find(|p| p.provider.as_str() == "deepseek").unwrap().health, ProviderKeyHealth::Billing);

    let r = rig(canned("anthropic_messages-json.json"), None).await;
    r.post("/anthropic/v1/messages", &anthropic_req(false)).await.bytes().await.unwrap();
    r.calls(1).await;
    let providers = secrets::providers(&r._dir.path().join("node.sqlite")).unwrap();
    assert_eq!(providers.iter().find(|p| p.provider.as_str() == "deepseek").unwrap().health, ProviderKeyHealth::Ready);
}

/// Every fixture total is a whole number of nano-USD, so peak is exactly double.
fn expected(_t: &TokenCounts, tier: PriceTier, off_peak: u64) -> u64 {
    if tier == PriceTier::Peak { off_peak * 2 } else { off_peak }
}

fn hit_miss_write_is_total(t: &TokenCounts) {
    assert_eq!(t.input_cache_hit + t.input_cache_miss + t.input_cache_write, t.input_total);
}

#[tokio::test]
async fn wire_anthropic_messages_stream_usage_maps_per_table_and_bytes_reach_the_client_unchanged() {
    let r = rig(canned("anthropic_messages-sse.txt"), None).await;
    let resp = r.post("/anthropic/v1/messages?beta=true", &anthropic_req(true)).await;
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.bytes().await.unwrap().to_vec(), fixture("anthropic_messages-sse.txt"));
    let c = &r.calls(1).await[0];
    let t = c.tokens.as_ref().unwrap();
    hit_miss_write_is_total(t);
    assert_eq!((t.input_total, t.input_cache_miss, t.output), (37, 37, 13));
    assert_eq!((c.outcome, c.partial, c.served_model.as_deref(), c.request_effort.as_deref()), (ModelCallOutcome::Ok, false, Some("deepseek-flash"), Some("low")));
    assert_eq!(c.request_tools, vec!["Bash", "mcp__alethio__tickets__ticket"]);
    let cost = c.cost.as_ref().unwrap();
    assert_eq!(cost.nanousd, expected(t, cost.tier, 13_350));
    assert!(r.seen.lock().unwrap()[0].head.starts_with("POST /anthropic/v1/messages?beta=true "));
}

#[tokio::test]
async fn wire_anthropic_messages_body_usage_maps_per_table() {
    let r = rig(canned("anthropic_messages-json.json"), None).await;
    assert_eq!(r.post("/anthropic/v1/messages", &anthropic_req(false)).await.status(), 200);
    let c = &r.calls(1).await[0];
    let t = c.tokens.as_ref().unwrap();
    hit_miss_write_is_total(t);
    assert_eq!((t.input_total, t.output), (37, 12));
    let cost = c.cost.as_ref().unwrap();
    assert_eq!(cost.nanousd, expected(t, cost.tier, 12_750));
    assert_eq!(c.usage_raw.as_ref().unwrap().source, UsageSource::Body);
}

#[tokio::test]
async fn wire_openai_responses_stream_and_body_usage_map_per_table() {
    let r = rig(canned("openai_responses-sse.txt"), None).await;
    let req = json!({"model": "deepseek-flash", "stream": true, "reasoning": {"effort": "low"}, "input": "hi", "tools": [{"type": "namespace", "name": "mcp__alethio", "tools": [{"type": "function", "name": "tickets__ticket"}]}]});
    assert_eq!(r.post("/openai/v1/responses", &req).await.status(), 200);
    let c = &r.calls(1).await[0];
    let t = c.tokens.as_ref().unwrap();
    hit_miss_write_is_total(t);
    assert_eq!((t.input_total, t.output, t.reasoning), (37, 15, Some(13)));
    assert_eq!(c.request_tools, vec!["mcp__alethio", "mcp__alethio/tickets__ticket"]);
    assert_eq!(c.cost.as_ref().unwrap().nanousd, expected(t, c.cost.as_ref().unwrap().tier, 14_550));
    let r = rig(canned("openai_responses-json.json"), None).await;
    assert_eq!(r.post("/openai/v1/responses", &json!({"model": "deepseek-flash", "input": "hi"})).await.status(), 200);
    let c = &r.calls(1).await[0];
    assert_eq!(c.tokens.as_ref().unwrap().output, 12);
    assert_eq!(c.served_model.as_deref(), Some("deepseek-flash"));
}

#[tokio::test]
async fn wire_usage_invariant_failure_gives_cost_null_and_error() {
    let body = json!({"model": "deepseek-flash", "usage": {"input_tokens": 5, "input_tokens_details": {"cached_tokens": 9}, "output_tokens": 1}});
    let r = rig(Canned { status: 200, content_type: "application/json", body: body.to_string().into_bytes(), cut: None, delay: Duration::ZERO, disconnect: false }, None).await;
    r.post("/openai/v1/responses", &json!({"model": "deepseek-flash"})).await;
    let c = &r.calls(1).await[0];
    assert!(c.cost.is_none());
    assert!(c.error.as_deref().unwrap().starts_with("usage_invariant:"), "{:?}", c.error);
}

#[tokio::test]
async fn wire_identity_body_untouched_and_only_allowlisted_headers_forwarded() {
    let r = rig(canned("anthropic_messages-json.json"), None).await;
    let raw = br#"{"model":"deepseek-flash",   "max_tokens":8,"messages":[]}"#.to_vec();
    Rig::client()
        .post(format!("{}/anthropic/v1/messages", r.url))
        .header("authorization", format!("Bearer {}", r.token))
        .header("anthropic-version", "2023-06-01")
        .header("cookie", "a=b")
        .header("x-forwarded-for", "1.2.3.4")
        .header("x-stainless-lang", "js")
        .header("content-type", "application/json")
        .body(raw.clone())
        .send()
        .await
        .unwrap();
    r.calls(1).await;
    let seen = r.seen.lock().unwrap()[0].clone();
    assert_eq!(seen.body, raw, "identity mapping leaves the bytes alone");
    let head = seen.head.to_ascii_lowercase();
    assert!(head.contains("authorization: bearer sk-test-key"), "provider key sent");
    assert!(!head.contains(&r.token.to_ascii_lowercase()), "inbound token stripped");
    assert!(head.contains("accept-encoding: identity"));
    assert!(head.contains("anthropic-version: 2023-06-01") && head.contains("x-stainless-lang: js"));
    assert!(!head.contains("cookie") && !head.contains("x-forwarded-for"));
}

#[tokio::test]
async fn upstream_sees_beta_true_and_no_other_query_parameter() {
    let r = rig(canned("anthropic_messages-json.json"), None).await;
    let send = |q: &'static str| Rig::client().post(format!("{}/anthropic/v1/messages?{q}", r.url)).bearer_auth(&r.token).json(&anthropic_req(false)).send();
    send("beta=true&api_key=sk-leak&beta=false&redirect=http://evil").await.unwrap();
    send("api_key=sk-leak").await.unwrap();
    r.calls(2).await;
    let seen = r.seen.lock().unwrap().clone();
    let request_line = |i: usize| seen[i].head.lines().next().unwrap().to_string();
    assert!(request_line(0).starts_with("POST /anthropic/v1/messages?beta=true HTTP/1.1"), "{}", request_line(0));
    assert!(request_line(1).starts_with("POST /anthropic/v1/messages HTTP/1.1"), "{}", request_line(1));
}

#[test]
fn bundled_profile_carries_model_metadata_for_deepseek_flash() {
    let p = GatewayProfile::bundled();
    let m = p.models.iter().find(|m| m.id == "deepseek-flash").unwrap();
    assert_eq!((m.context_window, m.max_output_tokens), (Some(1_048_576), Some(393_216)));
}

#[tokio::test]
async fn wire_model_mapping_rewrites_only_the_model_and_helpers_map_to_the_session_model() {
    let mut r = rig(canned("anthropic_messages-json.json"), None).await;
    let session_model = r.token.clone();
    r.token = r.tokens.mint(Grant::gateway(r.session.clone(), HarnessId::parse("claude-code").unwrap(), "alias".into())).expose().to_string();
    r.post("/anthropic/v1/messages", &json!({"model": "alias", "max_tokens": 8})).await;
    r.token = session_model;
    r.post("/anthropic/v1/messages", &json!({"model": "claude-3-5-haiku-latest", "max_tokens": 8})).await;
    let calls = r.calls(2).await;
    let seen = r.seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 2, "both went upstream");
    for s in &seen {
        assert_eq!(serde_json::from_slice::<Value>(&s.body).unwrap()["model"], "deepseek-flash");
    }
    assert_eq!(calls[1].requested_model, "claude-3-5-haiku-latest");
    assert_eq!(calls[1].upstream_model, "deepseek-flash");
}

#[tokio::test]
async fn wire_guard_tokens_hosts_and_origins() {
    let r = rig(canned("anthropic_messages-json.json"), None).await;
    let c = Rig::client();
    let url = format!("{}/anthropic/v1/messages", r.url);
    let unknown = c.post(&url).bearer_auth("alt_nope").json(&anthropic_req(false)).send().await.unwrap();
    assert_eq!(unknown.status(), 401, "unknown token 401");
    let foreign = c.post(&url).bearer_auth(&r.token).header("host", "evil.example").json(&anthropic_req(false)).send().await.unwrap();
    assert_eq!(foreign.status(), 403, "foreign Host 403");
    let origin = c.post(&url).bearer_auth(&r.token).header("origin", "http://evil.example").json(&anthropic_req(false)).send().await.unwrap();
    assert_eq!(origin.status(), 403, "Origin header 403");
    let missing = c.get(format!("{}/elsewhere", r.url)).bearer_auth(&r.token).send().await.unwrap();
    assert_eq!(missing.status(), 404);
    let xkey = c.post(&url).header("x-api-key", &r.token).json(&anthropic_req(false)).send().await.unwrap();
    assert_eq!(xkey.status(), 200, "x-api-key carries the token too");
    assert_eq!(r.calls(1).await.len(), 1, "only the authorized call is logged");
    r.tokens.revoke(&r.session);
    let revoked = r.post("/anthropic/v1/messages", &anthropic_req(false)).await;
    assert_eq!(revoked.status(), 401);
    let calls = r.calls(2).await;
    assert_eq!((calls[1].outcome, calls[1].cost.as_ref().map(|c| c.nanousd)), (ModelCallOutcome::RejectedRevoked, None));
    assert_eq!(r.seen.lock().unwrap().len(), 1, "a revoked call never reaches upstream");
}

#[tokio::test]
async fn wire_unknown_model_404_logs_gateway_error_and_33_mib_body_413() {
    let r = rig(canned("anthropic_messages-json.json"), None).await;
    assert_eq!(r.post("/anthropic/v1/messages", &json!({"model": "gpt-9"})).await.status(), 404);
    assert_eq!(r.calls(1).await[0].outcome, ModelCallOutcome::GatewayError);
    let big = vec![b' '; 33 << 20];
    let resp = Rig::client().post(format!("{}/anthropic/v1/messages", r.url)).bearer_auth(&r.token).body(big).send().await;
    assert!(resp.map(|r| r.status() == 413).unwrap_or(true), "413 or a closed connection");
}

#[tokio::test]
async fn wire_upstream_429_passed_through_and_logged_upstream_error() {
    let r = rig(Canned { status: 429, content_type: "application/json", body: br#"{"error":"slow down"}"#.to_vec(), cut: None, delay: Duration::ZERO, disconnect: false }, None).await;
    let resp = r.post("/anthropic/v1/messages", &anthropic_req(false)).await;
    assert_eq!(resp.status(), 429);
    assert_eq!(resp.text().await.unwrap(), r#"{"error":"slow down"}"#);
    let c = &r.calls(1).await[0];
    assert_eq!((c.outcome, c.status), (ModelCallOutcome::UpstreamError, 429));
}

#[tokio::test]
async fn wire_mid_stream_upstream_close_logs_partial_upstream_error() {
    let mut c = canned("anthropic_messages-sse.txt");
    c.cut = Some(400);
    let r = rig(c, None).await;
    let resp = r.post("/anthropic/v1/messages", &anthropic_req(true)).await;
    let _ = resp.bytes().await;
    let call = &r.calls(1).await[0];
    assert_eq!((call.outcome, call.partial), (ModelCallOutcome::UpstreamError, true));
    assert_eq!(call.tokens.as_ref().unwrap().input_total, 37, "priced from the usage seen");
}

#[tokio::test]
async fn wire_max_calls_gives_429_rejected_limit_and_output_cap_applies() {
    let r = rig(canned("anthropic_messages-json.json"), Some(TestLimits { max_calls: 1, max_output_tokens: 16 })).await;
    assert_eq!(r.post("/anthropic/v1/messages", &anthropic_req(false)).await.status(), 200);
    assert_eq!(r.post("/anthropic/v1/messages", &anthropic_req(false)).await.status(), 429);
    let calls = r.calls(2).await;
    assert_eq!(calls[1].outcome, ModelCallOutcome::RejectedLimit);
    assert_eq!(serde_json::from_slice::<Value>(&r.seen.lock().unwrap()[0].body).unwrap()["max_tokens"], 16);
}

#[tokio::test]
async fn wire_models_endpoints_match_the_documented_shapes() {
    let r = rig(canned("anthropic_messages-json.json"), None).await;
    let a: Value = Rig::client().get(format!("{}/anthropic/v1/models", r.url)).bearer_auth(&r.token).send().await.unwrap().json().await.unwrap();
    assert_eq!(a["data"][0], json!({"type": "model", "id": "deepseek-flash", "display_name": "deepseek-flash", "created_at": "1970-01-01T00:00:00Z"}));
    assert_eq!((a["has_more"].clone(), a["first_id"].clone()), (json!(false), json!("deepseek-flash")));
    let o: Value = Rig::client().get(format!("{}/openai/v1/models", r.url)).bearer_auth(&r.token).send().await.unwrap().json().await.unwrap();
    assert_eq!(o["data"][0], json!({"id": "deepseek-flash", "object": "model", "created": 0, "owned_by": "deepseek"}));
    let models = r.gateway.models();
    assert!(models[0].available && models[0].price.as_ref().unwrap().tiered);
    assert_eq!(models[0].display_name.as_deref(), Some("DeepSeek-V4.1-Flash"));
    assert_eq!(models[0].upstream_model.as_deref(), Some("deepseek-flash"));
    assert_eq!(models[0].required_request_reserve_nanousd, Some(786_432_000));
    assert_eq!(models[1].required_request_reserve_nanousd, None);
}

#[tokio::test]
async fn drain_waits_for_an_in_flight_stream_then_revokes() {
    let mut c = canned("anthropic_messages-sse.txt");
    c.delay = Duration::from_millis(500);
    let r = rig(c, None).await;
    let pending = tokio::spawn({
        let (url, token) = (r.url.clone(), r.token.clone());
        async move { Rig::client().post(format!("{url}/anthropic/v1/messages")).bearer_auth(token).json(&anthropic_req(true)).send().await.unwrap().bytes().await.unwrap() }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    let report = r.gateway.drain(&r.session, Duration::from_secs(10)).await;
    assert_eq!(report.cut, 0);
    assert!(report.waited >= Duration::from_millis(300));
    assert_eq!(r.calls(1).await[0].outcome, ModelCallOutcome::Ok, "logged before drain returned");
    pending.await.unwrap();
    assert!(matches!(r.tokens.lookup(&r.token), Some(alethio_node::tokens::TokenState::Revoked(_))));
}

#[tokio::test]
async fn drain_ceiling_cuts_and_logs_partial() {
    let mut c = canned("anthropic_messages-sse.txt");
    c.delay = Duration::from_secs(5);
    let r = rig(c, None).await;
    let _pending = tokio::spawn({
        let (url, token) = (r.url.clone(), r.token.clone());
        async move { Rig::client().post(format!("{url}/anthropic/v1/messages")).bearer_auth(token).json(&anthropic_req(true)).send().await }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    let report = r.gateway.drain(&r.session, Duration::from_millis(300)).await;
    assert_eq!(report.cut, 1);
    let c = &r.calls(1).await[0];
    assert_eq!(c.outcome, ModelCallOutcome::ClientAborted);
}

#[test]
fn pricing_peak_window_edges_01_04_06_10_and_weekend() {
    let table = PriceTable::bundled();
    let e = table.entry("deepseek-flash").unwrap();
    let at = |s: &str| time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339).unwrap();
    let tier = |s: &str| tier_at(e, at(s)).tier;
    assert_eq!(tier("2026-11-05T00:59:59Z"), PriceTier::OffPeak);
    assert_eq!(tier("2026-11-05T01:00:00Z"), PriceTier::Peak);
    assert_eq!(tier("2026-11-05T03:59:59Z"), PriceTier::Peak);
    assert_eq!(tier("2026-11-05T04:00:00Z"), PriceTier::OffPeak);
    assert_eq!(tier("2026-11-05T06:00:00Z"), PriceTier::Peak);
    assert_eq!(tier("2026-11-05T09:59:00Z"), PriceTier::Peak);
    assert_eq!(tier("2026-11-05T10:00:00Z"), PriceTier::OffPeak);
    assert_eq!(tier("2026-11-07T02:00:00Z"), PriceTier::OffPeak, "Saturday");
    assert_eq!(tier("2026-11-05T02:30:00+05:00"), PriceTier::OffPeak, "21:30 UTC the day before");
}

#[test]
fn pricing_fixture_cost_equals_hand_computation_and_rounds_half_up_once() {
    let table = PriceTable::bundled();
    let off = &table.entry("deepseek-flash").unwrap().tiers[1];
    let t = |hit, miss, out| TokenCounts { input_total: hit + miss, input_cache_hit: hit, input_cache_miss: miss, input_cache_write: 0, output: out, reasoning: None };
    let cases = [((0, 37, 12), 12_750), ((0, 37, 13), 13_350), ((1, 0, 0), 3), ((0, 0, 1), 600), ((1000, 1, 0), 3_150), ((1, 1, 1), 753)];
    for ((hit, miss, out), want) in cases {
        assert_eq!(nanousd(&t(hit, miss, out), off), want, "hit {hit} miss {miss} out {out}");
    }
    assert_eq!(nanousd(&t(167, 0, 0), off), 501, "167 x 3_000_000 = 501_000_000 is exact");
    assert_eq!(nanousd(&t(1, 0, 0), &alethio_node::gateway::pricing::Tier { input_cache_hit: 500_000, ..off.clone() }), 1, "half rounds up");
    assert_eq!(nanousd(&t(3, 0, 0), &alethio_node::gateway::pricing::Tier { input_cache_hit: 500_000, ..off.clone() }), 2, "1.5 rounds up once, not per token");
}

#[test]
fn pricing_non_integer_price_rejected_at_load() {
    let text = include_str!("../data/pricing.json").replace("3000000,", "3000000.5,");
    assert!(PriceTable::load(&text).unwrap_err().contains("integer"));
    let unpriced = TokenCounts { input_total: 1, input_cache_hit: 0, input_cache_miss: 1, input_cache_write: 0, output: 1, reasoning: None };
    assert!(PriceTable::bundled().cost("nope", &unpriced, time::OffsetDateTime::now_utc()).is_none(), "unpriced model gives cost null");
}

#[test]
fn openrouter_route_builds_url_and_bearer_without_a_call() {
    let p = GatewayProfile::bundled();
    let or = p.providers.iter().find(|x| x.id.as_str() == "openrouter").unwrap();
    assert_eq!(or.auth, ProviderAuth::Key(KeyHeader::Bearer));
    assert_eq!(or.base[&Wire::AnthropicMessages], "https://openrouter.ai/api");
    assert_eq!(or.base[&Wire::OpenaiResponses], "https://openrouter.ai/api/v1");
    let m = p.models.iter().find(|m| m.provider.as_str() == "openrouter").unwrap();
    assert!(m.price_id.is_none());
}

#[tokio::test]
async fn another_gateway_model_with_this_token_is_403_rejected_scope_and_never_sent() {
    let r = rig(canned("anthropic_messages-sse.txt"), None).await;
    let mut req = anthropic_req(true);
    req["model"] = json!("alias");
    let resp = r.post("/anthropic/v1/messages", &req).await;
    assert_eq!(resp.status(), 403);
    let c = &r.calls(1).await[0];
    assert_eq!((c.outcome, c.cost.is_none()), (ModelCallOutcome::RejectedScope, true));
    assert!(r.seen.lock().unwrap().is_empty(), "nothing went upstream");
    let mut helper = anthropic_req(true);
    helper["model"] = json!("claude-3-5-haiku-latest");
    assert_eq!(r.post("/anthropic/v1/messages", &helper).await.status(), 200, "a helper name still maps to the session model");
}

#[tokio::test]
async fn a_budget_refusal_records_the_dimension_that_could_not_fit_the_request() {
    for (limits, padding, expected) in [
        (SessionLimits { tokens: Some(1), nanousd: Some(10_000_000) }, 0, "session_budget_reached_tokens"),
        (SessionLimits { tokens: Some(4_000_000), nanousd: Some(10_000_000) }, 240_000, "session_budget_reached_nanousd"),
    ] {
        let r = rig(canned("anthropic_messages-sse.txt"), None).await;
        r.gateway.set_limits(&r.session, limits);
        let mut req = anthropic_req(true);
        req["system"] = json!("x".repeat(padding));
        assert_eq!(r.post("/anthropic/v1/messages", &req).await.status(), 429);
        let calls = r.calls(1).await;
        assert_eq!(calls[0].error.as_deref(), Some(expected));
        assert_eq!(calls[0].outcome, ModelCallOutcome::RejectedBudget);
        assert!(r.seen.lock().unwrap().is_empty(), "a refused request must never go upstream");
    }
}

#[tokio::test]
async fn an_unlimited_dollar_fence_admits_a_request_above_the_default_cap_and_still_records_usage() {
    let mut request = anthropic_req(true);
    request["system"] = json!("x".repeat(2_400_000));
    for (cap, status) in [(Some(100_000_000), 429), (None, 200)] {
        let r = rig(canned("anthropic_messages-sse.txt"), None).await;
        r.gateway.set_limits(&r.session, SessionLimits { tokens: Some(4_000_000), nanousd: cap });
        assert_eq!(r.post("/anthropic/v1/messages", &request).await.status(), status);
        let calls = r.calls(1).await;
        if cap.is_none() {
            assert_eq!(calls[0].outcome, ModelCallOutcome::Ok);
            assert!(calls[0].cost.as_ref().unwrap().nanousd > 0);
            assert_eq!(r.seen.lock().unwrap().len(), 1);
        } else {
            assert_eq!(calls[0].outcome, ModelCallOutcome::RejectedBudget);
            assert!(r.seen.lock().unwrap().is_empty());
        }
    }
}

#[tokio::test]
async fn a_call_after_the_session_fence_is_rejected_budget_and_not_sent() {
    let r = rig(canned("anthropic_messages-sse.txt"), None).await;
    let one_call = alethio_node::gateway::limits::reserved_tokens(serde_json::to_vec(&anthropic_req(true)).unwrap().len(), 64);
    r.gateway.set_limits(&r.session, SessionLimits { tokens: Some(one_call), nanousd: None });
    assert_eq!(r.post("/anthropic/v1/messages", &anthropic_req(true)).await.status(), 200);
    r.calls(1).await;
    let resp = r.post("/anthropic/v1/messages", &anthropic_req(true)).await;
    assert_eq!(resp.status(), 429);
    let calls = r.calls(2).await;
    assert_eq!(calls[1].outcome, ModelCallOutcome::RejectedBudget);
    assert_eq!(r.seen.lock().unwrap().len(), 1, "the second call never went upstream");
}

#[tokio::test]
async fn a_gateway_token_resolves_its_one_model_and_its_harness_s_helper_names_as_in_m5_1() {
    let r = rig(canned("anthropic_messages-json.json"), None).await;
    let mut own = anthropic_req(false);
    own["model"] = json!("deepseek-flash");
    assert_eq!(r.post("/anthropic/v1/messages", &own).await.status(), 200);
    let mut helper = anthropic_req(false);
    helper["model"] = json!("claude-3-5-haiku-latest");
    assert_eq!(r.post("/anthropic/v1/messages", &helper).await.status(), 200);
    let mut other = anthropic_req(false);
    other["model"] = json!("alias");
    assert_eq!(r.post("/anthropic/v1/messages", &other).await.status(), 403);
    let seen = r.seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 2);
    for s in &seen {
        assert_eq!(serde_json::from_slice::<Value>(&s.body).unwrap()["model"], "deepseek-flash");
    }
}

#[tokio::test]
async fn a_plan_token_with_no_plan_route_resolves_nothing() {
    let mut r = rig(canned("anthropic_messages-json.json"), None).await;
    let grant = Grant { session: r.session.clone(), harness: HarnessId::parse("claude-code").unwrap(), route: TokenRoute::Plan, models: vec!["deepseek-flash".into(), "alias".into()] };
    r.token = r.tokens.mint(grant).expose().to_string();
    for (model, status) in [("deepseek-flash", 403), ("alias", 403), ("claude-3-5-haiku-latest", 404)] {
        let mut req = anthropic_req(false);
        req["model"] = json!(model);
        assert_eq!(r.post("/anthropic/v1/messages", &req).await.status(), status, "{model}: a keyed id is out of a plan token's scope, an unknown one is not found");
    }
    assert!(r.seen.lock().unwrap().is_empty(), "nothing went upstream");
}
