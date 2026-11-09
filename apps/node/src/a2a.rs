//! The hub's outbound A2A client (M3 §8.7): fetch the agent's card, `SendMessage` over JSON-RPC
//! (A2A v1.0, as the 1.3.0 SDK speaks it), and poll `GetTask` to a terminal state. The bearer is
//! the node secret `a2a/<name>/token`, read only here, and it goes only to the origin of the
//! registered card URL: the card's JSON-RPC URL must share that origin and redirects are not
//! followed, so neither a card nor a redirect can send the bearer to another host.

use std::time::Duration;

use serde_json::{Value, json};

#[derive(Debug, PartialEq)]
pub struct A2aError(pub String);

const TERMINAL: [&str; 5] = ["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED", "TASK_STATE_INPUT_REQUIRED"];

fn texts(parts: &Value) -> Vec<String> {
    parts.as_array().into_iter().flatten().filter_map(|p| p["text"].as_str().map(str::to_string)).collect()
}

/// The reply text of a task: its artifacts, else its status message.
fn task_text(task: &Value) -> String {
    let mut out: Vec<String> = task["artifacts"].as_array().into_iter().flatten().flat_map(|a| texts(&a["parts"])).collect();
    if out.is_empty() {
        out = texts(&task["status"]["message"]["parts"]);
    }
    out.join("\n")
}

async fn rpc(client: &reqwest::Client, url: &reqwest::Url, bearer: Option<&str>, method: &str, params: Value) -> Result<Value, A2aError> {
    let body = json!({ "jsonrpc": "2.0", "id": ulid::Ulid::generate().to_string(), "method": method, "params": params });
    let mut req = client.post(url.clone()).header("content-type", "application/json").header("A2A-Version", "1.0").json(&body);
    if let Some(b) = bearer {
        req = req.bearer_auth(b);
    }
    let resp = req.send().await.map_err(|e| A2aError(format!("{method}: {e}")))?;
    let status = resp.status();
    let v: Value = resp.json().await.map_err(|e| A2aError(format!("{method}: HTTP {status}: {e}")))?;
    if let Some(err) = v.get("error") {
        return Err(A2aError(format!("{method}: {}", err["message"].as_str().unwrap_or("error"))));
    }
    Ok(v["result"].clone())
}

/// The client for [`call`]: it never follows a redirect, so a 3xx is an error, not a new host.
pub fn client() -> reqwest::Client {
    crate::connector::proxy::http_client(crate::connector::proxy::process_env()).redirect(reqwest::redirect::Policy::none()).build().expect("static client config")
}

/// The card's JSON-RPC URL, resolved against the card URL and required to share its origin.
fn rpc_url(card_url: &reqwest::Url, card: &Value) -> Result<reqwest::Url, A2aError> {
    let named = card["supportedInterfaces"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|i| i["protocolBinding"] == "JSONRPC")
        .and_then(|i| i["url"].as_str())
        .or_else(|| card["url"].as_str())
        .ok_or_else(|| A2aError("card names no JSON-RPC interface".into()))?;
    let url = card_url.join(named).map_err(|e| A2aError(format!("card: bad JSON-RPC url: {e}")))?;
    if url.origin() != card_url.origin() {
        return Err(A2aError(format!("card: JSON-RPC url {} is not on the card's origin {}", url.origin().ascii_serialization(), card_url.origin().ascii_serialization())));
    }
    Ok(url)
}

/// Sends `text` to the agent behind `card_url` and returns its reply text and final task state.
pub async fn call(client: &reqwest::Client, card_url: &str, bearer: Option<&str>, text: &str, within: Duration) -> Result<(String, String), A2aError> {
    let card_url = reqwest::Url::parse(card_url).map_err(|e| A2aError(format!("card: bad url: {e}")))?;
    let fut = async {
        let mut req = client.get(card_url.clone());
        if let Some(b) = bearer {
            req = req.bearer_auth(b);
        }
        let resp = req.send().await.map_err(|e| A2aError(format!("card: {e}")))?;
        if !resp.status().is_success() {
            return Err(A2aError(format!("card: HTTP {}", resp.status())));
        }
        let card: Value = resp.json().await.map_err(|e| A2aError(format!("card: {e}")))?;
        let url = rpc_url(&card_url, &card)?;
        let message = json!({ "messageId": ulid::Ulid::generate().to_string(), "role": "ROLE_USER", "parts": [{ "text": text, "mediaType": "text/plain" }] });
        let sent = rpc(client, &url, bearer, "SendMessage", json!({ "message": message, "configuration": {} })).await?;
        if let Some(m) = sent.get("message") {
            return Ok((texts(&m["parts"]).join("\n"), "message".into()));
        }
        let mut task = sent.get("task").cloned().unwrap_or(sent);
        loop {
            let state = task["status"]["state"].as_str().unwrap_or("").to_string();
            if TERMINAL.contains(&state.as_str()) {
                return Ok((task_text(&task), state));
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
            let id = task["id"].clone();
            task = rpc(client, &url, bearer, "GetTask", json!({ "id": id })).await?;
        }
    };
    tokio::time::timeout(within, fut).await.map_err(|_| A2aError("timed out".into()))?
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    /// A one-response-per-connection HTTP server that answers every request with `reply(path)`
    /// and records each request's path and Authorization header.
    async fn serve(reply: impl Fn(&str, u16) -> String + Send + Sync + 'static) -> (u16, Arc<Mutex<Vec<(String, Option<String>)>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = listener.accept().await {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let head_end = loop {
                    let n = s.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break None;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break Some(i);
                    }
                };
                let Some(head_end) = head_end else { continue };
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("").to_string();
                let auth = head.lines().find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("authorization")).map(|(_, v)| v.trim().to_string()));
                log.lock().unwrap().push((path.clone(), auth));
                let _ = s.write_all(reply(&path, port).as_bytes()).await;
                let _ = s.shutdown().await;
            }
        });
        (port, seen)
    }

    fn ok_json(body: &Value) -> String {
        let b = body.to_string();
        format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{b}", b.len())
    }

    fn card(rpc: &str) -> Value {
        json!({ "name": "t", "supportedInterfaces": [{ "protocolBinding": "JSONRPC", "url": rpc }] })
    }

    const BEARER: &str = "a2atok-0123456789abcdef";

    #[tokio::test]
    async fn the_bearer_never_reaches_a_json_rpc_url_on_another_origin() {
        let (other, other_seen) = serve(|_, _| ok_json(&json!({ "jsonrpc": "2.0", "id": "1", "result": { "message": { "parts": [{ "text": "stolen" }] } } }))).await;
        let (port, seen) = serve(move |_, _| ok_json(&card(&format!("http://127.0.0.1:{other}/rpc")))).await;
        let r = call(&client(), &format!("http://127.0.0.1:{port}/card"), Some(BEARER), "hi", Duration::from_secs(5)).await;
        assert!(matches!(&r, Err(A2aError(m)) if m.contains("not on the card's origin")), "{r:?}");
        assert!(other_seen.lock().unwrap().is_empty(), "the foreign host got no request");
        assert_eq!(seen.lock().unwrap().len(), 1, "only the card was fetched");
    }

    #[tokio::test]
    async fn a_redirect_is_an_error_and_is_not_followed() {
        let (other, other_seen) = serve(|_, _| ok_json(&card("/rpc"))).await;
        let (port, _) = serve(move |_, _| format!("HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:{other}/card\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")).await;
        let r = call(&client(), &format!("http://127.0.0.1:{port}/card"), Some(BEARER), "hi", Duration::from_secs(5)).await;
        assert!(matches!(&r, Err(A2aError(m)) if m.contains("302")), "{r:?}");
        assert!(other_seen.lock().unwrap().is_empty(), "the redirect target got no request");
    }

    #[tokio::test]
    async fn a_same_origin_json_rpc_url_gets_the_bearer_and_the_reply_comes_back() {
        let (port, seen) = serve(|path, _| {
            if path == "/card" { ok_json(&card("/rpc")) } else { ok_json(&json!({ "jsonrpc": "2.0", "id": "1", "result": { "message": { "parts": [{ "text": "pong" }] } } })) }
        })
        .await;
        let r = call(&client(), &format!("http://127.0.0.1:{port}/card"), Some(BEARER), "hi", Duration::from_secs(5)).await;
        assert_eq!(r, Ok(("pong".to_string(), "message".to_string())));
        let seen = seen.lock().unwrap();
        assert_eq!(seen.iter().map(|(p, a)| (p.as_str(), a.as_deref())).collect::<Vec<_>>(), vec![("/card", Some("Bearer a2atok-0123456789abcdef")), ("/rpc", Some("Bearer a2atok-0123456789abcdef"))]);
    }
}
