//! One sign-in attempt's pieces (§1.7 Sign-in): its random values, the authorize URL and the
//! loopback listener that waits for the callback.

use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::Url;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

pub(super) fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("os randomness");
    bytes
}

pub(super) fn random_text() -> String {
    URL_SAFE_NO_PAD.encode(random::<32>())
}

/// `urn:uuid:<v4>`.
pub(super) fn host_id() -> String {
    let mut b = random::<16>();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("urn:uuid:{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

pub(super) fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

pub(super) fn authorize_url(endpoint: &Url, params: &[(&str, &str)]) -> String {
    let mut url = endpoint.clone();
    url.query_pairs_mut().extend_pairs(params);
    url.into()
}

/// The callback's query, once its `state` matched.
pub(super) struct Callback {
    pub code: Option<String>,
    pub client_id: Option<String>,
    pub error: Option<String>,
}

const PAGE: &str = "<!doctype html><title>Alethio</title><p>Signed in. You can close this window.</p>";

/// Answers every request on the listener until one on `path` carries `state`; any other gets a
/// 400 and changes nothing. The listener closes when this returns or is dropped.
pub(super) async fn serve(listener: TcpListener, path: &str, state: &str) -> Callback {
    loop {
        let Ok((mut sock, _)) = listener.accept().await else { continue };
        let target = tokio::time::timeout(Duration::from_secs(10), request_target(&mut sock)).await.ok().flatten();
        let callback = target.as_deref().and_then(|t| matching(t, path, state));
        let (status, body) = if callback.is_some() { ("200 OK", PAGE) } else { ("400 Bad Request", "") };
        let head = format!("HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
        let _ = sock.write_all(head.as_bytes()).await;
        let _ = sock.write_all(body.as_bytes()).await;
        let _ = sock.shutdown().await;
        if let Some(c) = callback {
            return c;
        }
    }
}

async fn request_target(sock: &mut tokio::net::TcpStream) -> Option<String> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 2048];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = sock.read(&mut chunk).await.ok()?;
        if n == 0 || buf.len() > 16 * 1024 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let line = std::str::from_utf8(&buf).ok()?.lines().next()?;
    match line.split(' ').collect::<Vec<_>>()[..] {
        ["GET", target, _] => Some(target.to_string()),
        _ => None,
    }
}

fn matching(target: &str, path: &str, state: &str) -> Option<Callback> {
    let url = Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    if url.path() != path {
        return None;
    }
    let get = |k: &str| url.query_pairs().find(|(name, _)| name == k).map(|(_, v)| v.into_owned());
    (get("state")? == state).then(|| Callback { code: get("code"), client_id: get("client_id"), error: get("error") })
}
