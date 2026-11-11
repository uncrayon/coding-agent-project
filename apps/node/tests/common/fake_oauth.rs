//! An in-process OpenAI OAuth half for the broker's tests (M5.2 §2): the OpenID configuration,
//! an authorize endpoint that approves at once, a token endpoint with PKCE, a JWKS, ID tokens
//! signed RS256 (or broken on purpose) and a revocation endpoint. It records every request's
//! parameters; its tokens are random and fake.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::rand::SystemRandom;
use ring::signature::{RSA_PKCS1_SHA256, RSA_PKCS1_SHA512, RsaKeyPair};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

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

#[derive(Clone, Debug)]
pub struct OauthScript {
    pub sub: String,
    pub callback_id: CallbackId,
    pub fault: Fault,
    pub scope: String,
    /// The token endpoint answers 400 with this `error`.
    pub token_error: Option<String>,
    pub revoke_status: u16,
    /// How long the revocation endpoint holds its answer after it recorded the request.
    pub revoke_hold_ms: u64,
    /// Replaces the OpenID configuration document.
    pub discovery: Option<Value>,
    /// Paths answered with a 302 to the location.
    pub redirects: HashMap<String, String>,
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
        }
    }
}

#[derive(Clone, Debug)]
pub struct Seen {
    pub method: String,
    pub path: String,
    pub params: BTreeMap<String, String>,
}

struct Issued {
    client_id: String,
    redirect_uri: String,
    challenge: String,
    nonce: String,
    resource: String,
    sub: String,
}

#[derive(Default)]
pub struct FakeState {
    pub seen: Vec<Seen>,
    pub script: OauthScript,
    /// Every refresh token the token endpoint handed out, in order.
    pub refresh_tokens: Vec<String>,
    /// Every token of every kind it handed out: access, refresh and ID tokens.
    pub tokens: Vec<String>,
    codes: HashMap<String, Issued>,
    clients: u32,
}

pub struct FakeOauth {
    pub url: String,
    pub state: Arc<Mutex<FakeState>>,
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
        let path = dir.path().join("k.der");
        let out = std::process::Command::new("openssl")
            .args(["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-outform", "DER", "-out"])
            .arg(&path)
            .output()
            .expect("openssl runs");
        assert!(out.status.success(), "openssl genpkey: {}", String::from_utf8_lossy(&out.stderr));
        let pair = RsaKeyPair::from_pkcs8(&std::fs::read(&path).unwrap()).unwrap();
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
        let url = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(Mutex::new(FakeState::default()));
        let (u, s) = (url.clone(), state.clone());
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { continue };
                let (u, s) = (u.clone(), s.clone());
                tokio::spawn(async move {
                    let Some((method, target, body)) = read_request(&mut sock).await else { return };
                    let (status, headers, body) = answer(&u, &s, &method, &target, &body);
                    let hold = if target.starts_with("/oauth/revoke") { s.lock().unwrap().script.revoke_hold_ms } else { 0 };
                    tokio::time::sleep(std::time::Duration::from_millis(hold)).await;
                    let mut head = format!("HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n", body.len());
                    for (k, v) in headers {
                        head.push_str(&format!("{k}: {v}\r\n"));
                    }
                    head.push_str("\r\n");
                    let _ = sock.write_all(head.as_bytes()).await;
                    let _ = sock.write_all(body.as_bytes()).await;
                });
            }
        });
        FakeOauth { url, state }
    }

    pub fn script(&self, f: impl FnOnce(&mut OauthScript)) {
        f(&mut self.state.lock().unwrap().script);
    }

    pub fn seen(&self, path: &str) -> Vec<Seen> {
        self.state.lock().unwrap().seen.iter().filter(|s| s.path == path).cloned().collect()
    }

    pub fn all_seen(&self) -> Vec<Seen> {
        self.state.lock().unwrap().seen.clone()
    }

    pub fn refresh_tokens(&self) -> Vec<String> {
        self.state.lock().unwrap().refresh_tokens.clone()
    }

    pub fn tokens(&self) -> Vec<String> {
        self.state.lock().unwrap().tokens.clone()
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

/// A plain client that follows nothing and ignores the proxy environment.
pub fn browser() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap()
}

async fn read_request(sock: &mut tokio::net::TcpStream) -> Option<(String, String, String)> {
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
    let len: usize = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
    while buf.len() < start + len {
        let n = sock.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let mut line = head.lines().next()?.split(' ');
    Some((line.next()?.to_string(), line.next()?.to_string(), String::from_utf8_lossy(&buf[start..start + len]).to_string()))
}

fn pairs(query: &str) -> BTreeMap<String, String> {
    url::form_urlencoded::parse(query.as_bytes()).into_owned().collect()
}

type Answer = (u16, Vec<(&'static str, String)>, String);

fn answer(base: &str, state: &Mutex<FakeState>, method: &str, target: &str, body: &str) -> Answer {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let mut params = pairs(query);
    params.extend(pairs(body));
    let mut s = state.lock().unwrap();
    s.seen.push(Seen { method: method.into(), path: path.into(), params: params.clone() });
    if let Some(to) = s.script.redirects.get(path) {
        return (302, vec![("location", to.clone())], String::new());
    }
    let json = |status: u16, v: Value| (status, vec![("content-type", "application/json".to_string())], v.to_string());
    match path {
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
        "/oauth/authorize" => {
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
        "/oauth/token" => {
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
            let id_token = id_token(base, &issued, &s.script.fault);
            s.tokens.extend([access.clone(), refresh.clone(), id_token.clone()]);
            json(200, json!({"access_token": access, "refresh_token": refresh, "id_token": id_token, "token_type": "Bearer", "expires_in": 3600, "scope": s.script.scope}))
        }
        "/oauth/revoke" => (s.script.revoke_status, vec![], String::new()),
        _ => json(404, json!({"error": "not_found"})),
    }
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
