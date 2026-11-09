//! Parsers for untrusted text. `parse.ts` implements the same rules and the fixture corpus
//! holds the two to identical results. Rules both sides share:
//! - Numbers follow JavaScript: an integral float is an integer, and an integer outside
//!   +-(2^53 - 1) is a float (so it fails every integer field).
//! - Unknown object keys are dropped. A missing nullable or JSON-typed field reads as null.
//! - Node link frames over 1 MiB are `too_large`. In a node `events` frame, more than 256
//!   events, or one event over 256 KiB of compact JSON, is `too_large`, checked before shape.
//! - A node event outside the node allow-list is `forbidden`.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Number, Value};

use crate::event::Event;
use crate::frames::*;
use crate::ids::MAX_SAFE_INTEGER;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ParseErrorCode {
    Malformed,
    TooLarge,
    Forbidden,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParseError {
    pub code: ParseErrorCode,
    pub message: String,
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for ParseError {}

fn err(code: ParseErrorCode, message: impl Into<String>) -> ParseError {
    ParseError { code, message: message.into() }
}

fn malformed(e: impl std::fmt::Display) -> ParseError {
    err(ParseErrorCode::Malformed, e.to_string())
}

/// Rewrites numbers the way `JSON.parse` sees them.
pub fn normalize(v: Value) -> Value {
    match v {
        Value::Number(n) => Value::Number(js_number(n)),
        Value::Array(a) => Value::Array(a.into_iter().map(normalize).collect()),
        Value::Object(o) => Value::Object(o.into_iter().map(|(k, v)| (k, normalize(v))).collect()),
        other => other,
    }
}

fn js_number(n: Number) -> Number {
    let safe = MAX_SAFE_INTEGER as f64;
    if let Some(u) = n.as_u64() {
        return if u > MAX_SAFE_INTEGER { Number::from_f64(u as f64).unwrap() } else { n };
    }
    if let Some(i) = n.as_i64() {
        return if i < -(MAX_SAFE_INTEGER as i64) { Number::from_f64(i as f64).unwrap() } else { n };
    }
    match n.as_f64() {
        Some(f) if f.fract() == 0.0 && f.abs() <= safe => {
            if f >= 0.0 { Number::from(f as u64) } else { Number::from(f as i64) }
        }
        _ => n,
    }
}

fn json(text: &str) -> Result<Value, ParseError> {
    serde_json::from_str::<Value>(text).map(normalize).map_err(malformed)
}

fn typed<T: DeserializeOwned>(v: Value) -> Result<T, ParseError> {
    serde_json::from_value(v).map_err(malformed)
}

fn check_frame_size(text: &str) -> Result<(), ParseError> {
    if text.len() > MAX_FRAME_BYTES {
        return Err(err(ParseErrorCode::TooLarge, format!("frame is {} bytes", text.len())));
    }
    Ok(())
}

pub fn parse_json<T: DeserializeOwned>(text: &str) -> Result<T, ParseError> {
    typed(json(text)?)
}

/// A `SendMessageRequest`, with `too_large` for text past `MAX_MESSAGE_BYTES` after trimming.
pub fn parse_send_message(text: &str) -> Result<crate::api::SendMessageRequest, ParseError> {
    let r: crate::api::SendMessageRequest = parse_json(text)?;
    let n = crate::api::trim_js(&r.text).len();
    if n > crate::api::MAX_MESSAGE_BYTES {
        return Err(err(ParseErrorCode::TooLarge, format!("text is {n} bytes")));
    }
    Ok(r)
}

pub fn parse_event(text: &str) -> Result<Event, ParseError> {
    parse_json(text)
}

pub fn parse_cp_to_node(text: &str) -> Result<CpToNode, ParseError> {
    check_frame_size(text)?;
    parse_json(text)
}

pub fn parse_node_to_cp(text: &str) -> Result<NodeToCp, ParseError> {
    check_frame_size(text)?;
    let v = json(text)?;
    if v.get("t").and_then(Value::as_str) == Some("events")
        && let Some(events) = v.get("events").and_then(Value::as_array)
    {
        if events.len() > MAX_BATCH_EVENTS {
            return Err(err(ParseErrorCode::TooLarge, format!("{} events in one batch", events.len())));
        }
        for e in events {
            let bytes = serde_json::to_vec(e).map_err(malformed)?.len();
            if bytes > MAX_EVENT_BYTES {
                return Err(err(ParseErrorCode::TooLarge, format!("event is {bytes} bytes")));
            }
        }
    }
    let frame: NodeToCp = typed(v)?;
    if let NodeToCp::Events { events, .. } = &frame {
        for e in events {
            check_node_event(e).map_err(|m| err(ParseErrorCode::Forbidden, format!("{}: {m}", e.eid)))?;
        }
    }
    Ok(frame)
}
