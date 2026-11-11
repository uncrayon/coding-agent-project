//! The node's loopback HTTP/1.1 server (M2 §1.8): one per node process on 127.0.0.1, serving the
//! model gateway and the MCP hub to harnesses. Every request needs a loopback `Host`, no
//! `Origin`, and a session token; each connection runs in its own task, so a panicking handler
//! ends that connection and nothing else.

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
use crate::peer::{self, Peer};
use crate::tokens::{TokenState, Tokens};

/// Peer binding (M3 §3): a token is accepted only from a process in its own session's process
/// group. `groups` lists the live sessions' groups; `trusted_pid` is `--unsafe-trust-peer-pid`.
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

struct Ctx {
    port: u16,
    tokens: Arc<Tokens>,
    gateway: Arc<Gateway>,
    hub: Arc<Hub>,
    peers: Option<PeerCheck>,
    git: Option<crate::gitproxy::GitUpstream>,
}

async fn read(body: Incoming, limit: usize) -> Result<Bytes, Response<Body>> {
    match Limited::new(body, limit).collect().await {
        Ok(b) => Ok(b.to_bytes()),
        Err(_) => Err(full(StatusCode::PAYLOAD_TOO_LARGE, "request body too large")),
    }
}

async fn serve(ctx: Arc<Ctx>, conn: Option<ConnPeer>, req: Request<Incoming>) -> Response<Body> {
    let (parts, body) = req.into_parts();
    if !loopback_host(&parts.headers, ctx.port) || parts.headers.contains_key("origin") {
        return full(StatusCode::FORBIDDEN, "forbidden");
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
            return full(StatusCode::FORBIDDEN, "peer_mismatch");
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

pub async fn bind(port: u16, tokens: Arc<Tokens>, gateway: Arc<Gateway>, hub: Arc<Hub>, peers: Option<PeerCheck>) -> std::io::Result<LocalServer> {
    bind_with_git(port, tokens, gateway, hub, peers, None).await
}

/// [`bind`] with the loopback `/git` endpoint forwarding to `git` (M4 §1.7).
pub async fn bind_with_git(port: u16, tokens: Arc<Tokens>, gateway: Arc<Gateway>, hub: Arc<Hub>, peers: Option<PeerCheck>, git: Option<crate::gitproxy::GitUpstream>) -> std::io::Result<LocalServer> {
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    let addr = listener.local_addr()?;
    let ctx = Arc::new(Ctx { port: addr.port(), tokens, gateway, hub, peers, git });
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
