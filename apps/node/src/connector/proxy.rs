//! The node link through an HTTP proxy (M4 §1.12): `wss://` goes through `HTTPS_PROXY` and
//! `ws://` through `HTTP_PROXY` with an HTTP `CONNECT` tunnel, unless `NO_PROXY` names the host.
//! TLS trusts the native roots, which include `SSL_CERT_FILE` (the proxy's CA here).

use std::net::IpAddr;

use base64::Engine as _;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::outbox::Result;

pub type Env = std::sync::Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

pub fn process_env() -> Env {
    std::sync::Arc::new(|k: &str| std::env::var(k).ok().filter(|v| !v.is_empty()))
}

/// `scheme://host:port` of a ws or http URL, with the default port filled in.
pub fn host_port(url: &str) -> Option<(String, String, u16)> {
    let (scheme, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit_once('@').map_or(authority, |(_, a)| a);
    let default = match scheme {
        "wss" | "https" => 443,
        "ws" | "http" => 80,
        _ => return None,
    };
    let (host, port) = match authority.strip_prefix('[') {
        Some(v6) => {
            let (h, after) = v6.split_once(']')?;
            (h.to_string(), after.strip_prefix(':').map(str::parse).transpose().ok()?.unwrap_or(default))
        }
        None => match authority.rsplit_once(':') {
            Some((h, p)) => (h.to_string(), p.parse().ok()?),
            None => (authority.to_string(), default),
        },
    };
    Some((scheme.to_string(), host, port))
}

fn cidr_match(entry: &str, ip: IpAddr) -> bool {
    let Some((net, bits)) = entry.split_once('/') else { return false };
    let (Ok(net), Ok(bits)) = (net.parse::<IpAddr>(), bits.parse::<u32>()) else { return false };
    match (net, ip) {
        (IpAddr::V4(n), IpAddr::V4(i)) if bits <= 32 => {
            let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
            u32::from(n) & mask == u32::from(i) & mask
        }
        (IpAddr::V6(n), IpAddr::V6(i)) if bits <= 128 => {
            let mask = if bits == 0 { 0 } else { u128::MAX << (128 - bits) };
            u128::from(n) & mask == u128::from(i) & mask
        }
        _ => false,
    }
}

/// Whether `NO_PROXY` (or `no_proxy`) exempts `host`: `*`, an exact host or IP, a domain suffix
/// (with or without a leading dot), or a CIDR block.
pub fn bypass(env: &Env, host: &str) -> bool {
    let list = env("NO_PROXY").or_else(|| env("no_proxy")).unwrap_or_default();
    let ip = host.parse::<IpAddr>().ok();
    list.split(',').map(str::trim).filter(|e| !e.is_empty()).any(|e| {
        if e == "*" {
            return true;
        }
        if let Some(ip) = ip {
            return cidr_match(e, ip) || e.parse::<IpAddr>().ok() == Some(ip);
        }
        let e = e.trim_start_matches('.').to_ascii_lowercase();
        let e = e.rsplit_once(':').filter(|(_, p)| p.bytes().all(|b| b.is_ascii_digit())).map_or(e.as_str(), |(h, _)| h).to_string();
        let host = host.to_ascii_lowercase();
        host == e || host.ends_with(&format!(".{e}"))
    })
}

/// The proxy URL a request to `url` goes through, if any.
pub fn proxy_for(env: &Env, url: &str) -> Option<String> {
    let (scheme, host, _) = host_port(url)?;
    if bypass(env, &host) {
        return None;
    }
    match scheme.as_str() {
        "wss" | "https" => env("HTTPS_PROXY").or_else(|| env("https_proxy")),
        _ => env("HTTP_PROXY").or_else(|| env("http_proxy")),
    }
}

/// A TCP stream to `host:port` through the proxy's `CONNECT`.
pub async fn tunnel(proxy: &str, host: &str, port: u16) -> Result<TcpStream> {
    let (_, phost, pport) = host_port(proxy).ok_or_else(|| format!("bad proxy url {proxy}"))?;
    let mut s = TcpStream::connect((phost.as_str(), pport)).await?;
    let target = if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") };
    let mut req = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n");
    let creds = proxy.split_once("://").and_then(|(_, r)| r.split('/').next()).and_then(|a| a.rsplit_once('@')).map(|(c, _)| c);
    if let Some(c) = creds {
        req.push_str(&format!("Proxy-Authorization: Basic {}\r\n", base64::engine::general_purpose::STANDARD.encode(c)));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await?;
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if s.read(&mut byte).await? == 0 || head.len() > 16 << 10 {
            return Err("proxy closed during CONNECT".into());
        }
        head.push(byte[0]);
    }
    let status = String::from_utf8_lossy(&head).split_whitespace().nth(1).unwrap_or("").to_string();
    if status != "200" {
        return Err(format!("proxy refused CONNECT {target}: {status}").into());
    }
    Ok(s)
}

pub type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Opens the node link's WebSocket, through the proxy the environment names for it.
pub async fn dial(url: &str, bearer: &str, env: &Env) -> std::result::Result<Ws, tokio_tungstenite::tungstenite::Error> {
    let mut req = url.into_client_request()?;
    req.headers_mut().insert("authorization", format!("Bearer {bearer}").parse().map_err(|_| tokio_tungstenite::tungstenite::Error::Url(tokio_tungstenite::tungstenite::error::UrlError::NoHostName))?);
    match proxy_for(env, url) {
        None => tokio_tungstenite::connect_async(req).await.map(|(ws, _)| ws),
        Some(proxy) => {
            let (_, host, port) = host_port(url).ok_or(tokio_tungstenite::tungstenite::Error::Url(tokio_tungstenite::tungstenite::error::UrlError::NoHostName))?;
            let stream = tunnel(&proxy, &host, port).await.map_err(|e| tokio_tungstenite::tungstenite::Error::Io(std::io::Error::other(e.to_string())))?;
            tokio_tungstenite::client_async_tls(req, stream).await.map(|(ws, _)| ws)
        }
    }
}
