//! An in-process OpenAI for the broker's tests (M5.2 §2). The OAuth half: the OpenID
//! configuration, an authorize endpoint that approves at once, a token endpoint with PKCE,
//! refresh-token rotation and reuse detection, a JWKS, ID tokens signed RS256 (or broken on
//! purpose) and a revocation endpoint. The plan half: `/v1/models` and `/v1/responses`, which
//! check the bearer is a live access token. Both answer from scripts, record every request,
//! and hand out random fake tokens.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::rand::SystemRandom;
use ring::signature::{RSA_PKCS1_SHA256, RSA_PKCS1_SHA512, RsaKeyPair};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Semaphore;

pub const PLACEHOLDER: &str = "dynamic_agent_client";
pub const PLAN_SCOPE: &str = "chatgpt.tokens.use.direct";
/// The ID token's `email` claim, which the node must never store.
pub const EMAIL: &str = "plan-user@example.test";

/// What the callback's `client_id` carries.
#[derive(Clone, Debug, Default)]
pub enum CallbackId {
    /// The issued id on a registering authorize, the authorize's own id otherwise.
    #[default]
    Issue,
    Omit,
    Give(String),
}

/// How the next ID token is spoiled.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Fault {
    #[default]
    None,
    BadSignature,
    Issuer,
    Audience,
    AudArray,
    Expired,
    Nonce,
    AlgNone,
    Hs256,
    Rs512,
    Azp(String),
}

/// How the token endpoint answers the next refresh grant; `Rotate` once the queue is empty.
#[derive(Clone, Debug)]
pub enum RefreshAnswer {
    /// Checks the token (reuse, revocation, owner), rotates it and answers new tokens.
    Rotate,
    /// This status and JSON body; nothing rotates.
    Status(u16, Value),
    /// This status and a body that is not JSON; nothing rotates.
    Raw(u16, String),
    /// Reads the request and closes the connection unanswered, after rotating when `rotated`.
    Drop { rotated: bool },
    /// Waits for a permit on the gate, then gives the next scripted answer, `Rotate` when none.
    Hold(Arc<Semaphore>),
    /// Rotates at once, then holds the answer until a permit on the gate.
    Late(Arc<Semaphore>),
}

/// How the plan API answers its next request; the bearer check and a 200 once the queue is empty.
#[derive(Clone, Debug)]
pub enum ApiAnswer {
    /// This status and JSON body, after the bearer check passed.
    Status(u16, Value),
    /// This status and JSON body whatever the bearer.
    Always(u16, Value),
    /// This status, JSON body and extra headers (a `Retry-After`, an `x-request-id`), after
    /// the bearer check passed.
    With(u16, Value, Vec<(&'static str, String)>),
    /// A 200 event stream of these events, each `event: <type>` and its JSON, then the close.
    /// A list with no `response.completed`, `.failed` or `.incomplete` is a truncated stream.
    Stream(Vec<Value>),
    /// Waits for a permit on the gate, then answers as usual.
    Hold(Arc<Semaphore>),
    /// A 200 whose body never ends: a chunk every 20 ms until the reader goes away.
    Trickle,
}

#[derive(Clone, Debug)]
pub struct OauthScript {
    pub sub: String,
    pub callback_id: CallbackId,
    pub fault: Fault,
    pub scope: String,
    /// The token endpoint answers 400 with this `error` to every grant.
    pub token_error: Option<String>,
    pub revoke_status: u16,
    /// How long the revocation endpoint holds its answer after it recorded the request.
    pub revoke_hold_ms: u64,
    /// Replaces the OpenID configuration document.
    pub discovery: Option<Value>,
    /// Paths answered with a 302 to the location.
    pub redirects: HashMap<String, String>,
    /// Every access token's lifetime.
    pub expires_in: i64,
    /// A refresh answer's `earliest_refresh_at`, this many seconds ahead.
    pub earliest_refresh_in: Option<i64>,
    pub refresh: VecDeque<RefreshAnswer>,
    pub api: VecDeque<ApiAnswer>,
    /// The `models` list `/v1/models` answers.
    pub models: Value,
    /// Headers every plan API answer adds, as OpenAI's do.
    pub api_headers: Vec<(&'static str, String)>,
    /// `/v1/responses` answers 413 to a body longer than this.
    pub body_limit: Option<usize>,
}

impl Default for OauthScript {
    fn default() -> Self {
        Self {
            sub: "user-a".into(),
            callback_id: CallbackId::Issue,
            fault: Fault::None,
            scope: format!("openid profile email offline_access resource.invoke {PLAN_SCOPE}"),
            token_error: None,
            revoke_status: 200,
            revoke_hold_ms: 0,
            discovery: None,
            redirects: HashMap::new(),
            expires_in: 3600,
            earliest_refresh_in: None,
            refresh: VecDeque::new(),
            api: VecDeque::new(),
            models: json!([
                {"slug": "gpt-5.5", "display_name": "GPT-5.5", "visibility": "list", "context_window": 272000, "max_output_tokens": 128000},
                {"slug": "gpt-hidden-internal", "display_name": "Hidden", "visibility": "hide", "context_window": 8000, "max_output_tokens": 1000},
            ]),
            api_headers: vec![],
            body_limit: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Seen {
    pub method: String,
    pub path: String,
    pub params: BTreeMap<String, String>,
    /// The `Authorization` header, as sent.
    pub authorization: Option<String>,
    /// What the test's probe returned when this request arrived.
    pub probe: Option<String>,
    /// Every header, its name lowercased, in the order sent.
    pub headers: Vec<(String, String)>,
    pub body: String,
}

/// The headers the plan API takes (§1.8): the application headers `content-type`, `accept` and
/// `user-agent`, and the transport headers. Any other is refused.
const PLAN_HEADERS: [&str; 7] = ["host", "content-length", "content-encoding", "authorization", "content-type", "accept", "user-agent"];

/// The first header of a plan API request the plan route may not send.
fn unlisted_header(headers: &[(String, String)]) -> Option<String> {
    headers.iter().find(|(k, v)| !(PLAN_HEADERS.contains(&k.as_str()) || (k == "accept-encoding" && v == "identity"))).map(|(k, _)| k.clone())
}

struct Issued {
    client_id: String,
    redirect_uri: String,
    challenge: String,
    nonce: String,
    resource: String,
    sub: String,
}

type Probe = Arc<dyn Fn() -> String + Send + Sync>;

#[derive(Default)]
pub struct FakeState {
    pub seen: Vec<Seen>,
    pub script: OauthScript,
    /// Every refresh token the token endpoint handed out, in order.
    pub refresh_tokens: Vec<String>,
    /// Every token of every kind it handed out: access, refresh and ID tokens.
    pub tokens: Vec<String>,
    /// Every access token handed out, newest last; any of them passes the bearer check.
    pub access_tokens: Vec<String>,
    /// Refresh tokens a rotation replaced.
    pub rotated: HashSet<String>,
    pub revoked: HashSet<String>,
    /// Called as each plan API request arrives; its answer is kept on that request's `Seen`.
    pub probe: Option<Probe>,
    /// Each header a plan API request was refused for.
    pub refused_headers: Vec<String>,
    owners: HashMap<String, String>,
    codes: HashMap<String, Issued>,
    clients: u32,
}

pub struct FakeOauth {
    pub url: String,
    pub state: Arc<Mutex<FakeState>>,
    addr: SocketAddr,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

struct Key {
    pair: RsaKeyPair,
    n: String,
    e: String,
}

/// One RSA key per test binary, made by `openssl` so no private key sits in the repo.
fn key() -> &'static Key {
    static KEY: OnceLock<Key> = OnceLock::new();
    KEY.get_or_init(|| {
        let dir = tempfile::tempdir().unwrap();
        let (pem, der) = (dir.path().join("k.pem"), dir.path().join("k.der"));
        let openssl = |args: &[&str], out: &std::path::Path| {
            let run = std::process::Command::new("openssl").args(args).arg(out).output().expect("openssl runs");
            assert!(run.status.success(), "openssl {}: {}", args[0], String::from_utf8_lossy(&run.stderr));
        };
        // `genpkey -outform DER` writes PKCS#1 on OpenSSL 3 and LibreSSL but PKCS#8 on OpenSSL 4,
        // so the key is converted to PKCS#8 by name.
        openssl(&["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out"], &pem);
        openssl(&["pkcs8", "-topk8", "-nocrypt", "-outform", "DER", "-in", pem.to_str().unwrap(), "-out"], &der);
        let pair = RsaKeyPair::from_pkcs8(&std::fs::read(&der).unwrap()).unwrap();
        let (n, e) = rsa_public(pair.public().as_ref());
        Key { pair, n: URL_SAFE_NO_PAD.encode(n), e: URL_SAFE_NO_PAD.encode(e) }
    })
}

/// The modulus and exponent of a DER `RSAPublicKey`.
fn rsa_public(der: &[u8]) -> (Vec<u8>, Vec<u8>) {
    fn tlv(d: &[u8]) -> (u8, &[u8], &[u8]) {
        let (tag, first) = (d[0], d[1] as usize);
        let (len, at) = if first < 0x80 { (first, 2) } else { (d[2..2 + (first & 0x7f)].iter().fold(0, |a, b| (a << 8) | *b as usize), 2 + (first & 0x7f)) };
        (tag, &d[at..at + len], &d[at + len..])
    }
    let (_, seq, _) = tlv(der);
    let (_, n, rest) = tlv(seq);
    let (_, e, _) = tlv(rest);
    let strip = |b: &[u8]| b.iter().skip_while(|x| **x == 0).copied().collect::<Vec<u8>>();
    (strip(n), strip(e))
}

pub fn fake_token(kind: &str) -> String {
    let mut b = [0u8; 24];
    getrandom::fill(&mut b).unwrap();
    format!("eyJ{kind}.{}.fake", URL_SAFE_NO_PAD.encode(b))
}

fn b64json(v: &Value) -> String {
    URL_SAFE_NO_PAD.encode(v.to_string())
}

impl FakeOauth {
    pub async fn start() -> FakeOauth {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let url = format!("http://{addr}");
        let state = Arc::new(Mutex::new(FakeState::default()));
        let task = tokio::spawn(serve(listener, url.clone(), state.clone()));
        FakeOauth { url, state, addr, task: Mutex::new(Some(task)) }
    }

    /// Closes the listener, so a new connection is refused before any byte is written.
    pub fn pause(&self) {
        if let Some(t) = self.task.lock().unwrap().take() {
            t.abort();
        }
    }

    pub async fn resume(&self) {
        let mut tries = 0;
        let listener = loop {
            match TcpListener::bind(self.addr).await {
                Ok(l) => break l,
                Err(e) if tries < 100 => {
                    tries += 1;
                    let _ = e;
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                Err(e) => panic!("rebind {}: {e}", self.addr),
            }
        };
        *self.task.lock().unwrap() = Some(tokio::spawn(serve(listener, self.url.clone(), self.state.clone())));
    }

    pub fn script(&self, f: impl FnOnce(&mut OauthScript)) {
        f(&mut self.state.lock().unwrap().script);
    }

    pub fn seen(&self, path: &str) -> Vec<Seen> {
        self.state.lock().unwrap().seen.iter().filter(|s| s.path == path).cloned().collect()
    }

    /// The refresh grants the token endpoint received, answered or not.
    pub fn refreshes(&self) -> Vec<Seen> {
        self.seen("/oauth/token").into_iter().filter(|s| s.params.get("grant_type").map(String::as_str) == Some("refresh_token")).collect()
    }

    pub fn all_seen(&self) -> Vec<Seen> {
        self.state.lock().unwrap().seen.clone()
    }

    pub fn refused_headers(&self) -> Vec<String> {
        self.state.lock().unwrap().refused_headers.clone()
    }

    pub fn refresh_tokens(&self) -> Vec<String> {
        self.state.lock().unwrap().refresh_tokens.clone()
    }

    pub fn tokens(&self) -> Vec<String> {
        self.state.lock().unwrap().tokens.clone()
    }

    pub fn access_tokens(&self) -> Vec<String> {
        self.state.lock().unwrap().access_tokens.clone()
    }

    /// The browser's part: the authorize request, then its redirect to the node's callback.
    /// The callback's HTTP status.
    pub async fn approve(&self, authorize_url: &str) -> u16 {
        let client = browser();
        let res = client.get(authorize_url).send().await.unwrap();
        assert_eq!(res.status().as_u16(), 302, "the fake approves at once");
        let callback = res.headers()["location"].to_str().unwrap().to_string();
        client.get(callback).send().await.map(|r| r.status().as_u16()).unwrap_or(0)
    }
}

impl Drop for FakeOauth {
    fn drop(&mut self) {
        self.pause();
    }
}

/// A plain client that follows nothing and ignores the proxy environment.
pub fn browser() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap()
}

async fn serve(listener: TcpListener, base: String, state: Arc<Mutex<FakeState>>) {
    loop {
        let Ok((mut sock, _)) = listener.accept().await else { continue };
        let (base, state) = (base.clone(), state.clone());
        tokio::spawn(async move {
            let Some(req) = read_request(&mut sock).await else { return };
            let reply = match act(&base, &state, &req) {
                Action::Reply(a) => a,
                Action::Close => return,
                Action::HoldRefresh(gate, params) => {
                    gate.acquire().await.unwrap().forget();
                    let mut s = state.lock().unwrap();
                    let next = s.script.refresh.pop_front().unwrap_or(RefreshAnswer::Rotate);
                    match refresh_answer(&mut s, &params, next) {
                        Some(answer) => answer,
                        None => return,
                    }
                }
                Action::HoldReply(gate, answer) => {
                    gate.acquire().await.unwrap().forget();
                    answer
                }
                Action::HoldApi(gate) => {
                    gate.acquire().await.unwrap().forget();
                    api(&mut state.lock().unwrap(), &req, None)
                }
                Action::Trickle => return trickle(sock).await,
            };
            let hold = if req.target.starts_with("/oauth/revoke") { state.lock().unwrap().script.revoke_hold_ms } else { 0 };
            tokio::time::sleep(std::time::Duration::from_millis(hold)).await;
            let (status, headers, body) = reply;
            let mut head = format!("HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n", body.len());
            for (k, v) in headers {
                head.push_str(&format!("{k}: {v}\r\n"));
            }
            head.push_str("\r\n");
            let _ = sock.write_all(head.as_bytes()).await;
            let _ = sock.write_all(body.as_bytes()).await;
        });
    }
}

async fn trickle(mut sock: tokio::net::TcpStream) {
    let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n";
    if sock.write_all(head.as_bytes()).await.is_err() {
        return;
    }
    let chunk = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"x\"}\n\n";
    loop {
        if sock.write_all(format!("{:x}\r\n{chunk}\r\n", chunk.len()).as_bytes()).await.is_err() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

struct Request {
    method: String,
    target: String,
    authorization: Option<String>,
    headers: Vec<(String, String)>,
    body: String,
}

async fn read_request(sock: &mut tokio::net::TcpStream) -> Option<Request> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let (head, start) = loop {
        let n = sock.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break (String::from_utf8_lossy(&buf[..i]).to_string(), i + 4);
        }
    };
    let header = |name: &str| head.lines().find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.trim().to_string()));
    let len: usize = header("content-length").map(|v| v.parse().unwrap()).unwrap_or(0);
    while buf.len() < start + len {
        let n = sock.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let mut line = head.lines().next()?.split(' ');
    Some(Request {
        method: line.next()?.to_string(),
        target: line.next()?.to_string(),
        authorization: header("authorization"),
        headers: head.lines().skip(1).filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())).collect(),
        body: String::from_utf8_lossy(&buf[start..start + len]).to_string(),
    })
}

fn pairs(query: &str) -> BTreeMap<String, String> {
    url::form_urlencoded::parse(query.as_bytes()).into_owned().collect()
}

type Answer = (u16, Vec<(&'static str, String)>, String);

enum Action {
    Reply(Answer),
    Close,
    HoldRefresh(Arc<Semaphore>, BTreeMap<String, String>),
    HoldReply(Arc<Semaphore>, Answer),
    HoldApi(Arc<Semaphore>),
    Trickle,
}

fn json(status: u16, v: Value) -> Answer {
    (status, vec![("content-type", "application/json".to_string())], v.to_string())
}

fn act(base: &str, state: &Mutex<FakeState>, req: &Request) -> Action {
    let (path, query) = req.target.split_once('?').unwrap_or((&req.target, ""));
    let mut params = pairs(query);
    if !path.starts_with("/v1/") {
        params.extend(pairs(&req.body));
    }
    let mut s = state.lock().unwrap();
    let probe = path.starts_with("/v1/").then(|| s.probe.clone()).flatten().map(|p| p());
    s.seen.push(Seen { method: req.method.clone(), path: path.into(), params: params.clone(), authorization: req.authorization.clone(), probe, headers: req.headers.clone(), body: req.body.clone() });
    if let Some(to) = s.script.redirects.get(path) {
        return Action::Reply((302, vec![("location", to.clone())], String::new()));
    }
    if path.starts_with("/v1/")
        && let Some(name) = unlisted_header(&req.headers)
    {
        s.refused_headers.push(name.clone());
        return Action::Reply(json(400, json!({"error": {"message": "unlisted header", "type": "invalid_request_error", "code": "unlisted_header", "param": name}})));
    }
    if path == "/v1/responses" && s.script.body_limit.is_some_and(|limit| req.body.len() > limit) {
        return Action::Reply(json(413, json!({"error": {"message": "request too large", "type": "invalid_request_error", "code": "request_too_large"}})));
    }
    let reply = match path {
        "/.well-known/openid-configuration" => json(
            200,
            s.script.discovery.clone().unwrap_or_else(|| {
                json!({
                    "issuer": base,
                    "authorization_endpoint": format!("{base}/oauth/authorize"),
                    "token_endpoint": format!("{base}/oauth/token"),
                    "revocation_endpoint": format!("{base}/oauth/revoke"),
                    "jwks_uri": format!("{base}/jwks"),
                })
            }),
        ),
        "/jwks" => {
            let k = key();
            json(200, json!({"keys": [{"kty": "RSA", "kid": "k1", "alg": "RS256", "use": "sig", "n": k.n, "e": k.e}]}))
        }
        "/oauth/authorize" => authorize(&mut s, &params),
        "/oauth/token" if params.get("grant_type").map(String::as_str) == Some("refresh_token") && s.script.token_error.is_none() => {
            let next = s.script.refresh.pop_front().unwrap_or(RefreshAnswer::Rotate);
            match next {
                RefreshAnswer::Hold(gate) => return Action::HoldRefresh(gate, params),
                RefreshAnswer::Late(gate) => return Action::HoldReply(gate, rotate(&mut s, &params)),
                next => match refresh_answer(&mut s, &params, next) {
                    Some(answer) => answer,
                    None => return Action::Close,
                },
            }
        }
        "/oauth/token" => exchange(base, &mut s, &params),
        "/oauth/revoke" => {
            if s.script.revoke_status == 200 {
                s.revoked.extend(params.get("token").cloned());
            }
            (s.script.revoke_status, vec![], String::new())
        }
        "/v1/models" | "/v1/responses" => match s.script.api.pop_front() {
            Some(ApiAnswer::Hold(gate)) => return Action::HoldApi(gate),
            Some(ApiAnswer::Trickle) if bearer_ok(&s, req) => return Action::Trickle,
            Some(ApiAnswer::Always(status, body)) => json(status, body),
            answer => api(&mut s, req, answer),
        },
        _ => json(404, json!({"error": "not_found"})),
    };
    Action::Reply(reply)
}

fn bearer_ok(s: &FakeState, req: &Request) -> bool {
    let bearer = req.authorization.as_deref().and_then(|a| a.strip_prefix("Bearer "));
    bearer.is_some_and(|b| s.access_tokens.iter().any(|t| t == b))
}

/// The plan half: a 401 without a live access token, else the scripted answer or the default.
fn api(s: &mut FakeState, req: &Request, answer: Option<ApiAnswer>) -> Answer {
    if !bearer_ok(s, req) {
        return json(401, json!({"error": {"message": "invalid bearer", "type": "invalid_request_error", "code": "invalid_token"}}));
    }
    let (status, mut headers, body) = match answer {
        Some(ApiAnswer::Status(status, body)) => json(status, body),
        Some(ApiAnswer::With(status, body, extra)) => {
            let (status, mut headers, body) = json(status, body);
            headers.extend(extra);
            (status, headers, body)
        }
        Some(ApiAnswer::Stream(events)) => {
            let body: String = events.iter().map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap_or("message"))).collect();
            (200, vec![("content-type", "text/event-stream".to_string())], body)
        }
        _ if req.target.starts_with("/v1/models") => json(200, json!({"models": s.script.models})),
        _ => json(200, json!({"id": "resp_fake", "object": "response", "status": "completed"})),
    };
    headers.extend(s.script.api_headers.iter().cloned());
    (status, headers, body)
}

fn authorize(s: &mut FakeState, params: &BTreeMap<String, String>) -> Answer {
    let asked = params.get("client_id").cloned().unwrap_or_default();
    let issued = if asked == PLACEHOLDER {
        s.clients += 1;
        format!("oaiapp_fake{}", s.clients)
    } else {
        asked
    };
    let code = fake_token("code");
    let redirect = params.get("redirect_uri").cloned().unwrap_or_default();
    let issue = Issued {
        client_id: issued.clone(),
        redirect_uri: redirect.clone(),
        challenge: params.get("code_challenge").cloned().unwrap_or_default(),
        nonce: params.get("nonce").cloned().unwrap_or_default(),
        resource: params.get("resource").cloned().unwrap_or_default(),
        sub: s.script.sub.clone(),
    };
    s.codes.insert(code.clone(), issue);
    let mut back = vec![("code", code), ("state", params.get("state").cloned().unwrap_or_default())];
    match &s.script.callback_id {
        CallbackId::Issue => back.push(("client_id", issued)),
        CallbackId::Omit => {}
        CallbackId::Give(id) => back.push(("client_id", id.clone())),
    }
    let query = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(back).finish();
    (302, vec![("location", format!("{redirect}?{query}"))], String::new())
}

fn exchange(base: &str, s: &mut FakeState, params: &BTreeMap<String, String>) -> Answer {
    if let Some(e) = &s.script.token_error {
        return json(400, json!({"error": e, "error_description": "scripted"}));
    }
    let code = params.get("code").cloned().unwrap_or_default();
    let Some(issued) = s.codes.remove(&code) else { return json(400, json!({"error": "invalid_grant"})) };
    let verifier = params.get("code_verifier").cloned().unwrap_or_default();
    let pkce = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())) == issued.challenge;
    let ok = pkce
        && params.get("client_id") == Some(&issued.client_id)
        && params.get("redirect_uri") == Some(&issued.redirect_uri)
        && params.get("resource") == Some(&issued.resource)
        && params.get("grant_type").map(String::as_str) == Some("authorization_code");
    if !ok {
        return json(400, json!({"error": "invalid_grant"}));
    }
    let (access, refresh) = (fake_token("access"), fake_token("refresh"));
    s.refresh_tokens.push(refresh.clone());
    s.access_tokens.push(access.clone());
    s.owners.insert(refresh.clone(), issued.client_id.clone());
    let id_token = id_token(base, &issued, &s.script.fault);
    s.tokens.extend([access.clone(), refresh.clone(), id_token.clone()]);
    json(200, json!({"access_token": access, "refresh_token": refresh, "id_token": id_token, "token_type": "Bearer", "expires_in": s.script.expires_in, "scope": s.script.scope}))
}

/// One scripted refresh answer, or `None` to close the connection unanswered.
fn refresh_answer(s: &mut FakeState, params: &BTreeMap<String, String>, next: RefreshAnswer) -> Option<Answer> {
    match next {
        RefreshAnswer::Rotate | RefreshAnswer::Hold(_) | RefreshAnswer::Late(_) => Some(rotate(s, params)),
        RefreshAnswer::Status(status, body) => Some(json(status, body)),
        RefreshAnswer::Raw(status, body) => Some((status, vec![], body)),
        RefreshAnswer::Drop { rotated } => {
            if rotated {
                rotate(s, params);
            }
            None
        }
    }
}

/// A refresh grant: a revoked or unknown token is `invalid_grant`, a replaced one
/// `refresh_token_reused`; a live one is replaced by a new pair.
fn rotate(s: &mut FakeState, params: &BTreeMap<String, String>) -> Answer {
    let token = params.get("refresh_token").cloned().unwrap_or_default();
    if s.rotated.contains(&token) {
        return json(400, json!({"error": "refresh_token_reused"}));
    }
    let Some(owner) = s.owners.get(&token).cloned().filter(|_| !s.revoked.contains(&token)) else {
        return json(400, json!({"error": "invalid_grant"}));
    };
    if params.get("client_id") != Some(&owner) {
        return json(401, json!({"error": "invalid_client"}));
    }
    let (access, refresh) = (fake_token("access"), fake_token("refresh"));
    s.rotated.insert(token);
    s.owners.insert(refresh.clone(), owner);
    s.refresh_tokens.push(refresh.clone());
    s.access_tokens.push(access.clone());
    s.tokens.extend([access.clone(), refresh.clone()]);
    let mut body = json!({"access_token": access, "refresh_token": refresh, "token_type": "Bearer", "expires_in": s.script.expires_in, "scope": s.script.scope});
    if let Some(ahead) = s.script.earliest_refresh_in {
        body["earliest_refresh_at"] = json!(time::OffsetDateTime::now_utc().unix_timestamp() + ahead);
    }
    json(200, body)
}

fn id_token(base: &str, issued: &Issued, fault: &Fault) -> String {
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let mut claims = json!({"iss": base, "aud": issued.client_id, "sub": issued.sub, "email": EMAIL, "nonce": issued.nonce, "iat": now, "exp": now + 3600});
    let mut alg = "RS256";
    match fault {
        Fault::Issuer => claims["iss"] = json!("https://elsewhere.example"),
        Fault::Audience => claims["aud"] = json!("oaiapp_someone_else"),
        Fault::AudArray => claims["aud"] = json!(["https://api.openai.com/v1", issued.client_id]),
        Fault::Expired => claims["exp"] = json!(now - 3600),
        Fault::Nonce => claims["nonce"] = json!("another-nonce"),
        Fault::Azp(azp) => claims["azp"] = json!(azp),
        Fault::AlgNone => alg = "none",
        Fault::Hs256 => alg = "HS256",
        Fault::Rs512 => alg = "RS512",
        Fault::None | Fault::BadSignature => {}
    }
    let signed = format!("{}.{}", b64json(&json!({"alg": alg, "kid": "k1", "typ": "JWT"})), b64json(&claims));
    let sig = match alg {
        "none" => vec![],
        "HS256" => ring::hmac::sign(&ring::hmac::Key::new(ring::hmac::HMAC_SHA256, key().n.as_bytes()), signed.as_bytes()).as_ref().to_vec(),
        _ => {
            let k = key();
            let mut sig = vec![0u8; k.pair.public().modulus_len()];
            let params = if alg == "RS512" { &RSA_PKCS1_SHA512 } else { &RSA_PKCS1_SHA256 };
            k.pair.sign(params, &SystemRandom::new(), signed.as_bytes(), &mut sig).unwrap();
            if *fault == Fault::BadSignature {
                sig[10] ^= 0xff;
            }
            sig
        }
    };
    format!("{signed}.{}", URL_SAFE_NO_PAD.encode(sig))
}
