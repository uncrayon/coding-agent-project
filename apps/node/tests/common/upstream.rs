//! A model upstream for budget tests: each answer's usage is the most its request could cost
//! (input at two bytes a token, output at `max_tokens`), so spend equals the reservation unless the
//! test caps the output.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use alethio_node::gateway::{Gateway, GatewayProfile, KeyHeader, ModelRoute, ProviderAuth, ProviderRoute};
use alethio_node::outbox::Store;
use alethio_node::tokens::{Grant, Tokens};
use alethio_node::{local_http, secrets};
use alethio_protocol::*;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// `statuses` answer the first requests in order; then every answer is 200.
pub async fn upstream(delay: Duration, statuses: Vec<u16>, most_output: u64) -> (String, Arc<Mutex<usize>>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(0usize));
    let statuses = Arc::new(Mutex::new(statuses));
    let s2 = seen.clone();
    tokio::spawn(async move {
        loop {
            let (mut sock, _) = l.accept().await.unwrap();
            let (seen, statuses) = (s2.clone(), statuses.clone());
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
                let req: Value = serde_json::from_slice(&buf[start..start + len]).unwrap();
                *seen.lock().unwrap() += 1;
                let status = { let mut s = statuses.lock().unwrap(); if s.is_empty() { 200 } else { s.remove(0) } };
                tokio::time::sleep(delay).await;
                let input = alethio_node::gateway::limits::reserved_input(len);
                let body = json!({"id": "m", "type": "message", "role": "assistant", "model": "deepseek-flash", "content": [{"type": "text", "text": "ok"}], "stop_reason": "end_turn", "usage": {"input_tokens": input, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "output_tokens": req["max_tokens"].as_u64().unwrap_or(0).min(most_output)}}).to_string();
                let head = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                let _ = sock.write_all(head.as_bytes()).await;
                let _ = sock.write_all(body.as_bytes()).await;
            });
        }
    });
    (url, seen)
}

pub struct Budgeted {
    pub url: String,
    pub store: Arc<Store>,
    pub gateway: Arc<Gateway>,
    pub session: SessionId,
    pub token: String,
    pub upstream_seen: Arc<Mutex<usize>>,
    tokens: Arc<Tokens>,
    _dir: tempfile::TempDir,
}

pub fn request() -> Value {
    json!({"model": "deepseek-flash", "max_tokens": 64, "messages": [{"role": "user", "content": "hi"}]})
}

/// The reservation of one [`request`].
pub fn one_call() -> u64 {
    alethio_node::gateway::limits::reserved_tokens(serde_json::to_vec(&request()).unwrap().len(), 64)
}

pub async fn gateway(delay: Duration, statuses: Vec<u16>) -> Budgeted {
    gateway_spending(delay, statuses, u64::MAX).await
}

/// [`gateway`] whose upstream spends at most `most_output` of the output a call reserved.
pub async fn gateway_spending(delay: Duration, statuses: Vec<u16>, most_output: u64) -> Budgeted {
    gateway_priced(delay, statuses, most_output, None).await
}

/// [`gateway_spending`] with the model priced as `price`, for dollar caps.
pub async fn gateway_priced(delay: Duration, statuses: Vec<u16>, most_output: u64, price: Option<&str>) -> Budgeted {
    let (up, upstream_seen) = upstream(delay, statuses, most_output).await;
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("node.sqlite");
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Arc::new(Store::open(&db, node).unwrap());
    secrets::set(&db, "provider/deepseek", "sk-test-key").unwrap();
    let (providers, mcp) = secrets::open(&db).unwrap();
    let mut base = BTreeMap::new();
    base.insert(Wire::AnthropicMessages, format!("{up}/anthropic"));
    let deepseek = ProviderId::parse("deepseek").unwrap();
    let profile = GatewayProfile {
        providers: vec![ProviderRoute { id: deepseek.clone(), base, auth: ProviderAuth::Key(KeyHeader::Bearer) }],
        models: vec![ModelRoute { id: "deepseek-flash".into(), provider: deepseek, upstream_model: "deepseek-flash".into(), display_name: None, price_id: price.map(Into::into), context_window: None, max_output_tokens: None }],
        helper_models: vec![],
    };
    let tokens = Arc::new(Tokens::default());
    let gateway = Gateway::new(store.clone(), profile, alethio_node::gateway::pricing::PriceTable::bundled(), providers, None, tokens.clone());
    let hub = alethio_node::hub::Hub::new(store.clone(), mcp, alethio_node::hub::trust::TrustTable::new(&db));
    let server = local_http::bind(0, tokens.clone(), gateway.clone(), hub, None).await.unwrap();
    let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let token = tokens.mint(Grant::gateway(session.clone(), HarnessId::parse("claude-code").unwrap(), "deepseek-flash".into())).expose().to_string();
    Budgeted { url: format!("http://{}", server.addr), store, gateway, session, token, upstream_seen, tokens, _dir: dir }
}

impl Budgeted {
    /// Another session of the node, with its token.
    pub fn other(&self) -> (SessionId, String) {
        let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
        let token = self.tokens.mint(Grant::gateway(session.clone(), HarnessId::parse("claude-code").unwrap(), "deepseek-flash".into())).expose().to_string();
        (session, token)
    }

    pub async fn call(&self) -> u16 {
        self.send(&request()).await
    }

    pub async fn send(&self, body: &Value) -> u16 {
        self.send_as(&self.token, body).await
    }

    pub async fn send_as(&self, token: &str, body: &Value) -> u16 {
        let c = reqwest::Client::builder().no_proxy().build().unwrap();
        let resp = c.post(format!("{}/anthropic/v1/messages", self.url)).bearer_auth(token).json(body).send().await.unwrap();
        let status = resp.status().as_u16();
        let _ = resp.bytes().await;
        status
    }

    /// The `model_call` events once `n` are logged.
    pub async fn calls(&self, n: usize) -> Vec<ModelCall> {
        for _ in 0..500 {
            let calls: Vec<ModelCall> = self.store.events(&self.session).unwrap().into_iter().filter_map(|e| if let EventBody::ModelCall(c) = e.body { Some(c) } else { None }).collect();
            if calls.len() >= n {
                return calls;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("fewer than {n} model_call events");
    }

    pub fn spent(calls: &[ModelCall]) -> u64 {
        calls.iter().filter(|c| c.outcome == ModelCallOutcome::Ok).filter_map(|c| c.tokens.as_ref()).map(|t| t.input_total + t.output).sum()
    }
}
