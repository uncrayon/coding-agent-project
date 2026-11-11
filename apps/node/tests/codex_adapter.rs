//! The pinned Codex adapter (harness/codex, installed by `pnpm install`) under the supervisor,
//! against a mock model upstream behind the real gateway.

mod common;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use alethio_node::gateway::{Gateway, GatewayProfile, KeyHeader, ModelRoute, ProviderAuth, ProviderRoute, pricing::PriceTable};
use alethio_node::launch::{HarnessPaths, ProxyEnv};
use alethio_node::outbox::Store;
use alethio_node::supervisor::{Config, Local, Policy, Start, Supervisor};
use alethio_node::{hub, local_http, secrets, tokens::Tokens};
use alethio_protocol::*;
use common::{node_bin, temp_dir};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const HARNESS_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/harness");
const SSE: &str = include_str!("fixtures/gateway/openai_responses-sse.txt");

/// Answers every request with the recorded Responses stream, whose reply is "ok".
async fn upstream() -> String {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let (mut sock, _) = l.accept().await.unwrap();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 65536];
                let (head, start) = loop {
                    let n = sock.read(&mut chunk).await.unwrap();
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break (String::from_utf8_lossy(&buf[..i]).to_string(), i + 4);
                    }
                };
                let len: usize = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
                while buf.len() < start + len {
                    let n = sock.read(&mut chunk).await.unwrap();
                    buf.extend_from_slice(&chunk[..n]);
                }
                let resp = format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{SSE}", SSE.len());
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });
    url
}

async fn local(dir: &Path, store: &Arc<Store>) -> Local {
    let up = upstream().await;
    let db = dir.join("node.sqlite");
    secrets::set(&db, "provider/deepseek", "sk-test-key").unwrap();
    let (providers, mcp) = secrets::open(&db).unwrap();
    let deepseek = ProviderId::parse("deepseek").unwrap();
    let profile = GatewayProfile {
        providers: vec![ProviderRoute { id: deepseek.clone(), base: BTreeMap::from([(Wire::OpenaiResponses, up)]), auth: ProviderAuth::Key(KeyHeader::Bearer) }],
        models: vec![ModelRoute { id: "deepseek-flash".into(), provider: deepseek, upstream_model: "deepseek-flash".into(), price_id: None, context_window: Some(1_000_000), max_output_tokens: None }],
        helper_models: vec![],
    };
    let tokens = Arc::new(Tokens::default());
    let gateway = Gateway::new(store.clone(), profile, PriceTable::bundled(), providers, None, tokens.clone());
    let hub = hub::Hub::new(store.clone(), mcp, hub::trust::TrustTable::new(&db));
    let server = local_http::bind(0, tokens.clone(), gateway.clone(), hub.clone(), None).await.unwrap();
    Local { tokens, gateway, hub, url: format!("http://{}", server.addr), proxy_env: ProxyEnv::Drop }
}

fn setup(session: &SessionId) -> AgentSetup {
    AgentSetup {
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
        floor: ApprovalFloor::None,
        deny: vec![],
        tools: vec![],
    }
}

fn statuses(store: &Store, s: &SessionId) -> Vec<(StatusState, Option<u64>)> {
    store.events(s).unwrap().into_iter().filter_map(|e| if let EventBody::Status(st) = e.body { Some((st.state, st.turn)) } else { None }).collect()
}

async fn until(store: &Store, s: &SessionId, what: &str, ok: impl Fn(&[(StatusState, Option<u64>)]) -> bool) {
    let t = Instant::now();
    while !ok(&statuses(store, s)) {
        assert!(t.elapsed() < Duration::from_secs(60), "{what}: {:?}", statuses(store, s));
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The adapter names a session's thread after its first turn with one more model request, on a
/// model it hard-codes, unless the thread already has a name. The session is kept open past the
/// turn so that request has time to arrive.
#[tokio::test]
async fn a_codex_session_asks_the_gateway_for_the_session_model_only() {
    let entry = PathBuf::from(HARNESS_DIR).join("codex/node_modules/@agentclientprotocol/codex-acp/dist/index.js");
    assert!(entry.is_file(), "{} is missing: run pnpm install", entry.display());
    let dir = temp_dir("codex-models");
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node.clone()).unwrap());
    let paths = HarnessPaths { node_bin: node_bin(), harness_dir: HARNESS_DIR.into(), claude_bin: "/bin/false".into() };
    let cfg = Config { data_dir: dir.join("data"), work_root: dir.join("work"), paths, policy: Policy::AskUser, local: local(&dir, &store).await };
    let sup = Supervisor::new(store.clone(), cfg);

    let s = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let repo = RepoRef::NodeLocal { node, name: "scratch".into() };
    let start = Start { prompt: "Reply with the word ok.".into(), harness: HarnessId::parse("codex").unwrap(), model: "deepseek-flash".into(), effort: None, repo, registry: RegistrySnapshot::empty(), agent: Some(setup(&s)), source: ModelSource::Gateway };
    sup.start(s.clone(), start).unwrap().unwrap();
    until(&store, &s, "idle after turn 1", |st| st.contains(&(StatusState::Idle, Some(1)))).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(sup.handle_job(s.clone(), Job::Close { reason: CloseReason::Accepted }).await, JobResult::Ok);
    until(&store, &s, "done", |st| st.last().is_some_and(|x| x.0 == StatusState::Done)).await;

    let calls: Vec<(String, u64)> = store.events(&s).unwrap().into_iter().filter_map(|e| if let EventBody::ModelCall(c) = e.body { Some((c.requested_model, c.status)) } else { None }).collect();
    assert_eq!(calls, vec![("deepseek-flash".to_string(), 200)]);
}

#[tokio::test]
async fn the_node_never_sends_acp_authenticate_to_codex_acp() {
    let dir = temp_dir("codex-authenticate");
    let log = dir.join("to-adapter.log");
    let spy = dir.join("spy-node");
    std::fs::write(&spy, format!("#!/bin/sh\ntee '{}' | exec '{}' \"$@\"\n", log.display(), node_bin().display())).unwrap();
    std::fs::set_permissions(&spy, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node.clone()).unwrap());
    let paths = HarnessPaths { node_bin: spy, harness_dir: HARNESS_DIR.into(), claude_bin: "/bin/false".into() };
    let cfg = Config { data_dir: dir.join("data"), work_root: dir.join("work"), paths, policy: Policy::AskUser, local: local(&dir, &store).await };
    let sup = Supervisor::new(store.clone(), cfg);

    let s = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let repo = RepoRef::NodeLocal { node, name: "scratch".into() };
    let start = Start { prompt: "Reply with the word ok.".into(), harness: HarnessId::parse("codex").unwrap(), model: "deepseek-flash".into(), effort: None, repo, registry: RegistrySnapshot::empty(), agent: None, source: ModelSource::Gateway };
    sup.start(s.clone(), start).unwrap().unwrap().await.unwrap();
    assert!(statuses(&store, &s).iter().any(|(st, _)| *st == StatusState::Done));

    let mut methods: Vec<String> = std::fs::read_to_string(&log).unwrap().lines().filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok()).filter_map(|v| v["method"].as_str().map(str::to_string)).collect();
    methods.sort();
    methods.dedup();
    assert!(["initialize", "session/new", "session/prompt"].iter().all(|m| methods.iter().any(|x| x == m)), "{methods:?}");
    assert!(!methods.iter().any(|m| m.contains("authenticate")), "{methods:?}");
}
