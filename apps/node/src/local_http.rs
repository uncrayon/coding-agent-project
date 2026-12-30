//! The node's loopback HTTP/1.1 server (M2 §1.8): one per node process on 127.0.0.1, serving the
//! model gateway and the MCP hub to harnesses, and `/admin/logins/*` to the node's own commands
//! (M5.2 §1.6). Every request needs a loopback `Host` and no `Origin`; an admin route needs the
//! node token and every other route a session token. Each connection runs in its own task, so a
//! panicking handler ends that connection and nothing else.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;

use alethio_protocol::Wire;
use bytes::Bytes;
use futures::FutureExt as _;
use http::{HeaderMap, Method, Request, Response, StatusCode};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt as _, Full, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio::net::TcpListener;
use tokio::sync::mpsc;

use crate::gateway::Gateway;
use crate::hub::Hub;
use crate::logins::{Consent, Logins, SignOutOpts, refusal_name, sign_out_outcome};
use crate::peer::{self, Peer};
use crate::tokens::{TokenState, Tokens};

/// Peer binding (M3 §3): a token is accepted only from a process in its own session's process
/// group, and git's also from any process that group's leader started. `groups` lists the live
/// sessions' groups; `trusted_pid` is `--unsafe-trust-peer-pid`.
#[derive(Clone)]
pub struct PeerCheck {
    pub groups: Arc<dyn Fn() -> Vec<(alethio_protocol::SessionId, i32)> + Send + Sync>,
    pub trusted_pid: Option<i32>,
}

/// Who holds the client end of one connection, resolved once when it is accepted.
#[derive(Clone, Debug)]
struct ConnPeer {
    peer: Peer,
    remote: std::net::SocketAddr,
    local: std::net::SocketAddr,
    trusted_pid: Option<i32>,
}

pub type Body = BoxBody<Bytes, std::io::Error>;

pub fn full(status: StatusCode, bytes: impl Into<Bytes>) -> Response<Body> {
    let body = Full::new(bytes.into()).map_err(|never: Infallible| match never {}).boxed();
    Response::builder().status(status).body(body).expect("valid response")
}

pub fn json_response(status: StatusCode, v: &Value) -> Response<Body> {
    let mut r = full(status, serde_json::to_vec(v).expect("json"));
    r.headers_mut().insert("content-type", "application/json".parse().expect("valid"));
    r
}

/// A body fed from a channel; an `Err` item aborts the connection.
pub fn streaming(rx: mpsc::Receiver<Result<Bytes, std::io::Error>>) -> Body {
    let stream = futures::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|item| (item.map(Frame::data), rx)) });
    StreamBody::new(stream).boxed()
}

pub const MAX_GATEWAY_BODY: usize = 32 << 20;
pub const MAX_HUB_BODY: usize = 1 << 20;

pub struct LocalServer {
    pub addr: SocketAddr,
}

/// The bearer a harness sent: `Authorization: Bearer <t>` or `x-api-key: <t>`.
pub fn bearer(headers: &HeaderMap) -> Option<&str> {
    let h = |n: &str| headers.get(n).and_then(|v| v.to_str().ok());
    h("authorization").and_then(|v| v.strip_prefix("Bearer ")).or_else(|| h("x-api-key")).map(str::trim)
}

/// Git's credential: `Authorization: Basic base64(alethio:<session token>)` (M4 §1.7).
fn basic_token(headers: &HeaderMap) -> Option<String> {
    use base64::Engine as _;
    let v = headers.get("authorization")?.to_str().ok()?.strip_prefix("Basic ")?;
    let decoded = String::from_utf8(base64::engine::general_purpose::STANDARD.decode(v.trim()).ok()?).ok()?;
    decoded.strip_prefix("alethio:").map(str::to_string)
}

fn loopback_host(headers: &HeaderMap, port: u16) -> bool {
    let host = headers.get("host").and_then(|v| v.to_str().ok()).unwrap_or("");
    host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}")
}

enum Route {
    Gateway(Wire),
    Models { anthropic: bool },
    Mcp,
    Git,
    NotFound,
}

fn route(method: &Method, path: &str) -> Route {
    match (method, path) {
        (&Method::POST, "/anthropic/v1/messages") => Route::Gateway(Wire::AnthropicMessages),
        (&Method::POST, "/openai/v1/responses") => Route::Gateway(Wire::OpenaiResponses),
        (&Method::GET, "/anthropic/v1/models") => Route::Models { anthropic: true },
        (&Method::GET, "/openai/v1/models") => Route::Models { anthropic: false },
        (_, "/mcp") => Route::Mcp,
        (&Method::GET | &Method::POST, p) if p.starts_with("/git/") => Route::Git,
        _ => Route::NotFound,
    }
}

/// The node's own side of the server: `/admin/logins/*`, answered only to the node token.
#[derive(Clone)]
pub struct Admin {
    pub node_token: String,
    pub logins: Arc<Logins>,
}

#[derive(Clone, Copy)]
enum AdminRoute {
    Status,
    Check,
    SignIn,
    Cancel,
    SignOut,
    StopUnsandboxed,
    ClaudeCheck,
    ClaudeSignIn,
    ClaudeSignOut,
}

const ADMIN_ROUTES: [(&str, Method, AdminRoute); 9] = [
    ("/admin/logins/status", Method::GET, AdminRoute::Status),
    ("/admin/logins/chatgpt/check", Method::POST, AdminRoute::Check),
    ("/admin/logins/chatgpt/sign-in", Method::POST, AdminRoute::SignIn),
    ("/admin/logins/chatgpt/cancel", Method::POST, AdminRoute::Cancel),
    ("/admin/logins/chatgpt/sign-out", Method::POST, AdminRoute::SignOut),
    ("/admin/logins/stop-unsandboxed", Method::POST, AdminRoute::StopUnsandboxed),
    ("/admin/logins/claude/check", Method::POST, AdminRoute::ClaudeCheck),
    ("/admin/logins/claude/sign-in", Method::POST, AdminRoute::ClaudeSignIn),
    ("/admin/logins/claude/sign-out", Method::POST, AdminRoute::ClaudeSignOut),
];

/// Every admin path with its method.
pub fn admin_routes() -> impl Iterator<Item = (&'static str, Method)> {
    ADMIN_ROUTES.iter().map(|(p, m, _)| (*p, m.clone()))
}

const MAX_ADMIN_BODY: usize = 4 << 10;

/// Compares in time that depends only on the lengths.
fn same_token(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

struct Ctx {
    port: u16,
    tokens: Arc<Tokens>,
    gateway: Arc<Gateway>,
    hub: Arc<Hub>,
    peers: Option<PeerCheck>,
    git: Option<crate::gitproxy::GitUpstream>,
    admin: Option<Admin>,
}

async fn read(body: Incoming, limit: usize) -> Result<Bytes, Response<Body>> {
    match Limited::new(body, limit).collect().await {
        Ok(b) => Ok(b.to_bytes()),
        Err(_) => Err(full(StatusCode::PAYLOAD_TOO_LARGE, "request body too large")),
    }
}

/// Git is also taken from a process the session's harness started outside its own group: every
/// harness runs shell commands in a session of their own. The gateway and the hub are not, so a
/// shell command cannot spend or act past the harness's own approvals.
async fn started_by_session(ctx: &Ctx, c: &ConnPeer, session: &alethio_protocol::SessionId) -> bool {
    let Some(check) = &ctx.peers else { return false };
    let leaders: Vec<i32> = (check.groups)().into_iter().filter(|(s, _)| s == session).map(|(_, leader)| leader).collect();
    let (remote, local) = (c.remote, c.local);
    tokio::task::spawn_blocking(move || leaders.into_iter().any(|leader| peer::started_by(remote, local, leader))).await.unwrap_or(false)
}

async fn serve(ctx: Arc<Ctx>, conn: Option<ConnPeer>, req: Request<Incoming>) -> Response<Body> {
    let (parts, body) = req.into_parts();
    if !loopback_host(&parts.headers, ctx.port) || parts.headers.contains_key("origin") {
        return full(StatusCode::FORBIDDEN, "forbidden");
    }
    if parts.uri.path().starts_with("/admin/") {
        return admin(&ctx, &parts, body).await;
    }
    let is_git = matches!(route(&parts.method, parts.uri.path()), Route::Git);
    let presented = if is_git { basic_token(&parts.headers) } else { bearer(&parts.headers).map(str::to_string) };
    if is_git && presented.is_none() {
        let mut r = full(StatusCode::UNAUTHORIZED, "unauthorized");
        r.headers_mut().insert("www-authenticate", "Basic realm=\"alethio\"".parse().expect("valid"));
        return r;
    }
    let Some(state) = presented.as_deref().and_then(|t| ctx.tokens.lookup(t)) else {
        eprintln!("local: {} {} with an unknown token", parts.method, parts.uri.path());
        return full(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let revoked = matches!(state, TokenState::Revoked(_));
    if let Some(c) = &conn
        && !revoked
        && c.peer != Peer::Session(state.grant().session.clone())
        && !(is_git && started_by_session(&ctx, c, &state.grant().session).await)
    {
        let pid = peer::peer_pid(c.remote, c.local);
        if c.trusted_pid.is_none() || pid != c.trusted_pid {
            let grant = state.grant();
            eprintln!("local: {} {} for {} from pid {pid:?}: peer_mismatch", parts.method, parts.uri.path(), grant.session);
            match route(&parts.method, parts.uri.path()) {
                Route::Gateway(wire) => {
                    let bytes = read(body, MAX_GATEWAY_BODY).await.unwrap_or_default();
                    ctx.gateway.refuse_peer(grant, wire, &bytes, pid);
                }
                Route::Mcp => ctx.hub.refuse_peer(&grant.session, pid),
                _ => {}
            }
            if !is_git {
                return full(StatusCode::FORBIDDEN, "peer_mismatch");
            }
            // git prints a text/plain body to whoever ran it, so the agent can tell this from a
            // missing branch.
            let mut r = full(StatusCode::FORBIDDEN, "peer_mismatch: run git in the foreground of your own shell");
            r.headers_mut().insert("content-type", "text/plain".parse().expect("valid"));
            return r;
        }
    }
    match route(&parts.method, parts.uri.path()) {
        Route::Gateway(wire) => match read(body, MAX_GATEWAY_BODY).await {
            Ok(bytes) => ctx.gateway.handle(state.grant(), revoked, wire, parts.uri.query(), &parts.headers, bytes).await,
            Err(r) => r,
        },
        Route::Models { .. } if revoked => full(StatusCode::UNAUTHORIZED, "unauthorized"),
        Route::Models { anthropic } => ctx.gateway.models_response(state.grant(), anthropic),
        Route::Mcp => match read(body, MAX_HUB_BODY).await {
            Ok(bytes) => ctx.hub.handle(&state, bearer(&parts.headers).unwrap_or(""), &parts.method, &parts.headers, bytes).await,
            Err(r) => r,
        },
        Route::Git if revoked => full(StatusCode::UNAUTHORIZED, "revoked"),
        Route::Git => match &ctx.git {
            Some(up) => crate::gitproxy::serve_git(Request::from_parts(parts, body), &state.grant().session, up).await,
            None => full(StatusCode::NOT_FOUND, "this node has no repo remote"),
        },
        Route::NotFound => full(StatusCode::NOT_FOUND, "not found"),
    }
}

/// `/admin/*`: the node token, compared before any session-token lookup; a known session token
/// is 403 whatever its peer, anything else 401.
async fn admin(ctx: &Ctx, parts: &http::request::Parts, body: Incoming) -> Response<Body> {
    let presented = bearer(&parts.headers).unwrap_or("");
    let admin = match &ctx.admin {
        Some(a) if !presented.is_empty() && same_token(presented, &a.node_token) => a,
        _ if ctx.tokens.lookup(presented).is_some() => return full(StatusCode::FORBIDDEN, "admin_needs_node_token"),
        _ => return full(StatusCode::UNAUTHORIZED, "unauthorized"),
    };
    let Some((_, method, route)) = ADMIN_ROUTES.iter().find(|(p, ..)| *p == parts.uri.path()) else {
        return full(StatusCode::NOT_FOUND, "not found");
    };
    if parts.method != method {
        return full(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
    }
    let body: Value = match read(body, MAX_ADMIN_BODY).await {
        Ok(b) if b.is_empty() => serde_json::json!({}),
        Ok(b) => match serde_json::from_slice(&b) {
            Ok(v) => v,
            Err(_) => return full(StatusCode::BAD_REQUEST, "the body is not JSON"),
        },
        Err(r) => return r,
    };
    let logins = &admin.logins;
    let json = |v: Value| json_response(StatusCode::OK, &v);
    match route {
        AdminRoute::Status => json(serde_json::to_value(logins.status()).expect("the status serializes")),
        AdminRoute::Check => {
            let state = logins.check(alethio_protocol::LoginProvider::Openai).await;
            json(serde_json::json!({ "provider": "openai", "state": state }))
        }
        AdminRoute::Cancel => {
            logins.chatgpt_cancel().await;
            json(serde_json::json!({}))
        }
        AdminRoute::SignOut => match serde_json::from_value::<SignOutOpts>(body) {
            Ok(o) => json(serde_json::to_value(sign_out_outcome(logins.chatgpt_sign_out(o).await)).expect("an outcome serializes")),
            Err(_) => full(StatusCode::BAD_REQUEST, "forget_registration and without_revoking are booleans"),
        },
        AdminRoute::SignIn => sign_in(logins.clone(), body["consent_background_use"] == Value::Bool(true)).await,
        AdminRoute::StopUnsandboxed => json(serde_json::json!({ "stopped": logins.stop_unsandboxed().await })),
        AdminRoute::ClaudeCheck => {
            let state = logins.check(alethio_protocol::LoginProvider::Anthropic).await;
            json(serde_json::json!({ "provider": "anthropic", "state": state }))
        }
        AdminRoute::ClaudeSignIn => match logins.claude_sign_in().await {
            Ok(()) => json(serde_json::json!({ "step": "terminal_opened" })),
            Err(why) => json_response(StatusCode::CONFLICT, &serde_json::json!({ "refused": refusal_name(why) })),
        },
        AdminRoute::ClaudeSignOut => json(serde_json::to_value(logins.claude_sign_out().await).expect("an outcome serializes")),
    }
}

/// The attempt's steps as JSON lines, to this caller only: the URL is never logged or stored.
async fn sign_in(logins: Arc<Logins>, consent: bool) -> Response<Body> {
    use futures::StreamExt as _;
    let (started, start) = tokio::sync::oneshot::channel();
    let (tx, rx) = mpsc::channel(8);
    tokio::spawn(async move {
        let steps = match logins.chatgpt_sign_in(Consent { background_use: consent }).await {
            Ok(steps) => steps,
            Err(why) => {
                let _ = started.send(Err(why));
                return;
            }
        };
        let _ = started.send(Ok(()));
        let mut steps = std::pin::pin!(steps);
        while let Some(step) = steps.next().await {
            let mut line = serde_json::to_vec(&step).expect("a step serializes");
            line.push(b'\n');
            if tx.send(Ok(Bytes::from(line))).await.is_err() {
                return;
            }
        }
    });
    match start.await {
        Ok(Ok(())) => {
            let mut r = Response::new(streaming(rx));
            r.headers_mut().insert("content-type", "application/x-ndjson".parse().expect("valid"));
            r
        }
        Ok(Err(why)) => json_response(StatusCode::CONFLICT, &serde_json::json!({ "refused": refusal_name(why) })),
        Err(_) => full(StatusCode::INTERNAL_SERVER_ERROR, "the sign-in ended"),
    }
}

pub async fn bind(port: u16, tokens: Arc<Tokens>, gateway: Arc<Gateway>, hub: Arc<Hub>, peers: Option<PeerCheck>) -> std::io::Result<LocalServer> {
    bind_node(port, tokens, gateway, hub, peers, None, None).await
}

/// [`bind`] with the loopback `/git` endpoint forwarding to `git` (M4 §1.7).
pub async fn bind_with_git(port: u16, tokens: Arc<Tokens>, gateway: Arc<Gateway>, hub: Arc<Hub>, peers: Option<PeerCheck>, git: Option<crate::gitproxy::GitUpstream>) -> std::io::Result<LocalServer> {
    bind_node(port, tokens, gateway, hub, peers, git, None).await
}

/// [`bind_with_git`] with the admin routes (M5.2 §1.6).
pub async fn bind_node(
    port: u16,
    tokens: Arc<Tokens>,
    gateway: Arc<Gateway>,
    hub: Arc<Hub>,
    peers: Option<PeerCheck>,
    git: Option<crate::gitproxy::GitUpstream>,
    admin: Option<Admin>,
) -> std::io::Result<LocalServer> {
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    let addr = listener.local_addr()?;
    let ctx = Arc::new(Ctx { port: addr.port(), tokens, gateway, hub, peers, git, admin });
    tokio::spawn(async move {
        loop {
            let (stream, _) = match listener.accept().await {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("local: accept failed: {e}");
                    continue;
                }
            };
            let ctx = ctx.clone();
            let conn = tokio::spawn(async move {
                let who = match (&ctx.peers, stream.peer_addr(), stream.local_addr()) {
                    (Some(check), Ok(remote), Ok(local)) => {
                        let groups = (check.groups)();
                        Some(ConnPeer { peer: peer::resolve(remote, local, &groups), remote, local, trusted_pid: check.trusted_pid })
                    }
                    _ => None,
                };
                let svc = service_fn(move |req| {
                    let ctx = ctx.clone();
                    let who = who.clone();
                    async move {
                        let resp = std::panic::AssertUnwindSafe(serve(ctx, who, req)).catch_unwind().await;
                        Ok::<_, Infallible>(resp.unwrap_or_else(|_| {
                            eprintln!("local: a handler panicked");
                            full(StatusCode::INTERNAL_SERVER_ERROR, "internal error")
                        }))
                    }
                });
                let _ = http1::Builder::new().serve_connection(TokioIo::new(stream), svc).await;
            });
            tokio::spawn(async move {
                if let Err(e) = conn.await
                    && e.is_panic()
                {
                    eprintln!("local: a connection task panicked");
                }
            });
        }
    });
    Ok(LocalServer { addr })
}
