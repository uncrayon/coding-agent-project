//! The hub's outbound A2A client (M3 §8.7): fetch the agent's card, `SendMessage` over JSON-RPC
//! (A2A v1.0, as the 1.3.0 SDK speaks it), and poll `GetTask` to a terminal state. The bearer is
//! the node secret `a2a/<name>/token`, read only here.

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

async fn rpc(client: &reqwest::Client, url: &str, bearer: Option<&str>, method: &str, params: Value) -> Result<Value, A2aError> {
    let body = json!({ "jsonrpc": "2.0", "id": ulid::Ulid::generate().to_string(), "method": method, "params": params });
    let mut req = client.post(url).header("content-type", "application/json").header("A2A-Version", "1.0").json(&body);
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

/// Sends `text` to the agent behind `card_url` and returns its reply text and final task state.
pub async fn call(client: &reqwest::Client, card_url: &str, bearer: Option<&str>, text: &str, within: Duration) -> Result<(String, String), A2aError> {
    let fut = async {
        let mut req = client.get(card_url);
        if let Some(b) = bearer {
            req = req.bearer_auth(b);
        }
        let resp = req.send().await.map_err(|e| A2aError(format!("card: {e}")))?;
        if !resp.status().is_success() {
            return Err(A2aError(format!("card: HTTP {}", resp.status())));
        }
        let card: Value = resp.json().await.map_err(|e| A2aError(format!("card: {e}")))?;
        let url = card["supportedInterfaces"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|i| i["protocolBinding"] == "JSONRPC")
            .and_then(|i| i["url"].as_str())
            .or_else(|| card["url"].as_str())
            .ok_or_else(|| A2aError("card names no JSON-RPC interface".into()))?
            .to_string();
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
