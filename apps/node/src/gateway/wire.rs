//! `WIRES`: everything the gateway knows about one request format, in one table. Each row says
//! where the model, effort and tools sit in a request, where usage and the served model sit in
//! a JSON body or an SSE stream, and how usage maps to `TokenCounts` (M2 §1.2).

use alethio_protocol::{TokenCounts, UsageObject, Wire};
use serde_json::Value;

pub struct WireSpec {
    pub wire: Wire,
    /// Appended to the provider's base URL for this wire.
    pub upstream_path: &'static str,
    /// The request field the test-mode output cap lowers.
    pub max_tokens_field: &'static str,
    pub effort: fn(&Value) -> Option<String>,
    /// Usage objects in a JSON response body, with their paths.
    pub body_usage: fn(&Value) -> Vec<UsageObject>,
    /// The usage object an SSE event carries, if any, keyed by the event's type.
    pub sse_usage: fn(&str, &Value) -> Option<UsageObject>,
    pub served_body: fn(&Value) -> Option<String>,
    pub served_sse: fn(&str, &Value) -> Option<String>,
    pub map: fn(&[UsageObject]) -> TokenCounts,
}

fn at(v: &Value, path: &[&str]) -> Value {
    path.iter().fold(v, |v, k| &v[*k]).clone()
}

fn obj(at_: &str, usage: Value) -> Option<UsageObject> {
    usage.is_object().then(|| UsageObject { at: at_.into(), usage })
}

fn n(v: &Value, path: &[&str]) -> Option<u64> {
    path.iter().fold(v, |v, k| &v[*k]).as_u64()
}

fn anthropic_effort(req: &Value) -> Option<String> {
    req["output_config"]["effort"].as_str().map(str::to_string).or_else(|| n(req, &["thinking", "budget_tokens"]).map(|b| format!("budget_tokens:{b}")))
}

fn anthropic_map(objects: &[UsageObject]) -> TokenCounts {
    let last = |field: &str| objects.iter().rev().find_map(|o| o.usage[field].as_u64()).unwrap_or(0);
    let (miss, hit, write) = (last("input_tokens"), last("cache_read_input_tokens"), last("cache_creation_input_tokens"));
    TokenCounts { input_total: miss + hit + write, input_cache_hit: hit, input_cache_miss: miss, input_cache_write: write, output: last("output_tokens"), reasoning: None }
}

fn responses_map(objects: &[UsageObject]) -> TokenCounts {
    let u = objects.last().map(|o| o.usage.clone()).unwrap_or(Value::Null);
    let total = n(&u, &["input_tokens"]).unwrap_or(0);
    let hit = n(&u, &["input_tokens_details", "cached_tokens"]).unwrap_or(0);
    TokenCounts {
        input_total: total,
        input_cache_hit: hit,
        input_cache_miss: total.saturating_sub(hit),
        input_cache_write: 0,
        output: n(&u, &["output_tokens"]).unwrap_or(0),
        reasoning: n(&u, &["output_tokens_details", "reasoning_tokens"]),
    }
}

pub const WIRES: [WireSpec; 2] = [
    WireSpec {
        wire: Wire::AnthropicMessages,
        upstream_path: "/v1/messages",
        max_tokens_field: "max_tokens",
        effort: anthropic_effort,
        body_usage: |b| obj("usage", at(b, &["usage"])).into_iter().collect(),
        sse_usage: |ty, d| match ty {
            "message_start" => obj("message_start.message.usage", at(d, &["message", "usage"])),
            "message_delta" => obj("message_delta.usage", at(d, &["usage"])),
            _ => None,
        },
        served_body: |b| b["model"].as_str().map(str::to_string),
        served_sse: |ty, d| if ty == "message_start" { d["message"]["model"].as_str().map(str::to_string) } else { None },
        map: anthropic_map,
    },
    WireSpec {
        wire: Wire::OpenaiResponses,
        upstream_path: "/responses",
        max_tokens_field: "max_output_tokens",
        effort: |r| r["reasoning"]["effort"].as_str().map(str::to_string),
        body_usage: |b| obj("usage", at(b, &["usage"])).into_iter().collect(),
        sse_usage: |ty, d| if ty == "response.completed" || ty == "response.incomplete" { obj(&format!("{ty}.response.usage"), at(d, &["response", "usage"])) } else { None },
        served_body: |b| b["model"].as_str().map(str::to_string),
        served_sse: |ty, d| if ty.starts_with("response.") { d["response"]["model"].as_str().map(str::to_string) } else { None },
        map: responses_map,
    },
];

pub fn spec(wire: Wire) -> &'static WireSpec {
    WIRES.iter().find(|w| w.wire == wire).expect("every wire has a row")
}

/// Tool names a request offers, flattening Codex's `namespace` tools as `<ns>/<name>`. At most 256.
pub fn request_tools(req: &Value) -> Vec<String> {
    fn flat(tools: &Value, prefix: &str, out: &mut Vec<String>) {
        for t in tools.as_array().into_iter().flatten() {
            let name = t["name"].as_str().or_else(|| t["function"]["name"].as_str()).unwrap_or("");
            out.push(format!("{prefix}{name}"));
            if t["tools"].is_array() {
                flat(&t["tools"], &format!("{prefix}{name}/"), out);
            }
        }
    }
    let mut out = Vec::new();
    flat(&req["tools"], "", &mut out);
    out.truncate(256);
    out
}

/// `hit + miss + write == total`, else the error the call records instead of a cost.
pub fn invariant(t: &TokenCounts) -> Result<(), String> {
    let sum = t.input_cache_hit + t.input_cache_miss + t.input_cache_write;
    if sum == t.input_total {
        Ok(())
    } else {
        Err(format!("usage_invariant: hit {} + miss {} + write {} != total {}", t.input_cache_hit, t.input_cache_miss, t.input_cache_write, t.input_total))
    }
}

/// An incremental SSE reader: feed bytes, get complete events. An event's type is its data's
/// `type` field, else its `event:` line; data that is not JSON reads as null.
pub struct SseReader {
    buf: Vec<u8>,
    limit: usize,
    pub abandoned: bool,
}

pub struct SseEvent {
    /// The event as it came, its blank line included.
    pub raw: Vec<u8>,
    pub ty: String,
    pub data: Value,
}

pub const MAX_SSE_EVENT: usize = 1 << 20;

impl Default for SseReader {
    fn default() -> Self {
        Self::new(MAX_SSE_EVENT)
    }
}

impl SseReader {
    /// A reader that gives up on an event longer than `limit`.
    pub fn new(limit: usize) -> Self {
        Self { buf: Vec::new(), limit, abandoned: false }
    }

    pub fn push(&mut self, bytes: &[u8]) -> Vec<SseEvent> {
        if self.abandoned {
            return vec![];
        }
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        loop {
            let end = self.buf.windows(2).position(|w| w == b"\n\n").map(|i| (i, 2)).or_else(|| self.buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| (i, 4)));
            let Some((i, sep)) = end else { break };
            let raw: Vec<u8> = self.buf.drain(..i + sep).collect();
            let text = String::from_utf8_lossy(&raw[..i]);
            let mut event = None;
            let mut data = String::new();
            for line in text.lines() {
                if let Some(v) = line.strip_prefix("event:") {
                    event = Some(v.trim().to_string());
                } else if let Some(v) = line.strip_prefix("data:") {
                    data.push_str(v.strip_prefix(' ').unwrap_or(v));
                }
            }
            let data = serde_json::from_str::<Value>(&data).unwrap_or(Value::Null);
            let ty = data["type"].as_str().map(str::to_string).or(event).unwrap_or_default();
            out.push(SseEvent { raw, ty, data });
        }
        if self.buf.len() > self.limit {
            self.abandoned = true;
            self.buf.clear();
        }
        out
    }

    /// The bytes of an event the stream never finished.
    pub fn rest(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.buf)
    }
}
