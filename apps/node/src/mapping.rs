//! ACP update to `EventBody` (§1.2). One table, [`route`], decides where each ACP kind lands;
//! consecutive chunks of one channel coalesce into one `message_chunk`, flushed after 75 ms,
//! at 8 KiB of text, on a channel change, or on any other update.

use std::time::{Duration, Instant};

use alethio_protocol::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub const FLUSH_AFTER: Duration = Duration::from_millis(75);
pub const FLUSH_AT_BYTES: usize = 8 << 10;
pub const TRUNCATE_OVER: usize = 64 << 10;

/// Where one ACP update kind lands.
#[derive(Debug, PartialEq)]
enum Route {
    Chunk(Channel),
    ToolCall,
    ToolCallUpdate,
    Usage,
    HarnessUpdate,
}

/// The mapping table. `update` decides only what the kind cannot (non-text chunks, a
/// missing tool call id); everything without a typed home is `harness_update`.
fn route(kind: &str, update: &Value) -> Route {
    let text_chunk = update["content"]["type"] == "text" && update["content"]["text"].is_string();
    let has_id = update["toolCallId"].as_str().is_some_and(|s| !s.is_empty());
    match kind {
        "agent_message_chunk" if text_chunk => Route::Chunk(Channel::Answer),
        "agent_thought_chunk" if text_chunk => Route::Chunk(Channel::Thought),
        "tool_call" if has_id => Route::ToolCall,
        "tool_call_update" if has_id => Route::ToolCallUpdate,
        "usage_update" if update["used"].is_u64() && update["size"].is_u64() => Route::Usage,
        _ => Route::HarnessUpdate,
    }
}

/// One inbound ACP message the supervisor saw: a `session/update` (its `update` object) or
/// another notification (its method and params).
#[derive(Clone, Debug)]
pub enum Inbound {
    Update(Value),
    Notification { method: String, params: Value },
}

impl Inbound {
    pub fn method(&self) -> &str {
        match self {
            Inbound::Update(_) => "session/update",
            Inbound::Notification { method, .. } => method,
        }
    }

    pub fn raw(&self) -> &Value {
        match self {
            Inbound::Update(u) => u,
            Inbound::Notification { params, .. } => params,
        }
    }
}

/// A body ready to log, with every inbound message it accounts for, in order.
#[derive(Debug)]
pub struct Mapped {
    pub body: EventBody,
    pub inbound: Vec<Inbound>,
}

struct Pending {
    channel: Channel,
    text: String,
    meta: Vec<Value>,
    inbound: Vec<Inbound>,
    since: Instant,
}

#[derive(Default)]
pub struct Mapper {
    pending: Option<Pending>,
    harness: String,
}

/// How each harness surfaces its own sub-agent over ACP (M3 P0): a field of the tool call and
/// the value it has. A harness with no row has none.
const NATIVE_SUBAGENT: &[(&str, &str, &str)] = &[("claude-code", "/_meta/claudeCode/toolName", "Agent"), ("codex", "/title", "spawnAgent"), ("dsh", "/title", "subagent"), ("opencode", "/title", "task")];

pub fn is_native_subagent(harness: &str, update: &Value) -> bool {
    NATIVE_SUBAGENT.iter().any(|(h, ptr, v)| *h == harness && update.pointer(ptr).and_then(Value::as_str) == Some(v))
}

impl Mapper {
    pub fn for_harness(harness: &str) -> Self {
        Self { pending: None, harness: harness.to_string() }
    }

    /// When the buffered chunks must be flushed, if any are buffered.
    pub fn deadline(&self) -> Option<Instant> {
        self.pending.as_ref().map(|p| p.since + FLUSH_AFTER)
    }

    pub fn flush(&mut self) -> Option<Mapped> {
        let p = self.pending.take()?;
        let parts = p.meta.len() as u64;
        Some(Mapped { body: EventBody::MessageChunk(MessageChunk { channel: p.channel, text: p.text, parts, meta: p.meta }), inbound: p.inbound })
    }

    /// Flushes whatever this message closes, then maps it. Returns events in log order.
    pub fn push(&mut self, msg: Inbound, now: Instant) -> Vec<Mapped> {
        let mut out = Vec::new();
        let (kind, update) = match &msg {
            Inbound::Update(u) => (u["sessionUpdate"].as_str().unwrap_or("").to_string(), u.clone()),
            Inbound::Notification { method, params } => (method.clone(), params.clone()),
        };
        let r = if matches!(msg, Inbound::Update(_)) { route(&kind, &update) } else { Route::HarnessUpdate };
        if let Route::Chunk(channel) = r {
            if self.pending.as_ref().is_some_and(|p| p.channel != channel) {
                out.extend(self.flush());
            }
            let p = self.pending.get_or_insert_with(|| Pending { channel, text: String::new(), meta: vec![], inbound: vec![], since: now });
            p.text.push_str(update["content"]["text"].as_str().unwrap_or_default());
            p.meta.push(update.get("_meta").cloned().unwrap_or(Value::Null));
            p.inbound.push(msg);
            if p.text.len() >= FLUSH_AT_BYTES {
                out.extend(self.flush());
            }
            return out;
        }
        out.extend(self.flush());
        let body = match r {
            Route::ToolCall => {
                let mut p = tool_patch(ToolOp::Create, &update);
                p.native_subagent = is_native_subagent(&self.harness, &update).then_some(true);
                EventBody::ToolCall(p)
            }
            Route::ToolCallUpdate => {
                let p = tool_patch(ToolOp::Patch, &update);
                match p.status {
                    Some(ToolStatus::Completed) => EventBody::ToolResult(tool_result(p, ToolResultStatus::Completed)),
                    Some(ToolStatus::Failed) => EventBody::ToolResult(tool_result(p, ToolResultStatus::Failed)),
                    _ => EventBody::ToolCall(p),
                }
            }
            Route::Usage => EventBody::Usage(Usage {
                used: update["used"].as_u64().unwrap_or(0),
                size: update["size"].as_u64().unwrap_or(0),
                served_model: update["_meta"]["_claude/model"].as_str().map(str::to_string),
                harness_cost: match (update["cost"]["amount"].as_f64(), update["cost"]["currency"].as_str()) {
                    (Some(amount), Some(currency)) => Some(HarnessCost { amount, currency: currency.into() }),
                    _ => None,
                },
                raw: truncate(update.clone()),
            }),
            Route::HarnessUpdate => EventBody::HarnessUpdate(HarnessUpdate { acp_kind: kind, raw: truncate(update.clone()) }),
            Route::Chunk(_) => unreachable!("handled above"),
        };
        out.push(Mapped { body, inbound: vec![msg] });
        out
    }
}

fn tool_patch(op: ToolOp, u: &Value) -> ToolCallPatch {
    ToolCallPatch {
        tool_call_id: ToolCallId::parse(u["toolCallId"].as_str().unwrap_or_default()).expect("routed only with an id"),
        op,
        title: u["title"].as_str().map(str::to_string),
        kind: u["kind"].as_str().map(str::to_string),
        status: u.get("status").and_then(|s| serde_json::from_value(s.clone()).ok()),
        raw_input: u.get("rawInput").cloned().map(truncate),
        content: u.get("content").cloned().map(truncate),
        raw: truncate(u.clone()),
        native_subagent: None,
    }
}

fn tool_result(p: ToolCallPatch, status: ToolResultStatus) -> ToolResult {
    ToolResult { tool_call_id: p.tool_call_id, op: p.op, title: p.title, kind: p.kind, status, raw_input: p.raw_input, content: p.content, raw: p.raw }
}

/// Replaces every string over 64 KiB with `{ "$truncated": bytes, "sha256": hex }`.
pub fn truncate(v: Value) -> Value {
    match v {
        Value::String(s) if s.len() > TRUNCATE_OVER => json!({ "$truncated": s.len(), "sha256": sha256_hex(s.as_bytes()) }),
        Value::Array(a) => Value::Array(a.into_iter().map(truncate).collect()),
        Value::Object(o) => Value::Object(o.into_iter().map(|(k, v)| (k, truncate(v))).collect()),
        other => other,
    }
}

pub fn sha256_hex(b: &[u8]) -> String {
    Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
}

/// Keeps an event under the 256 KiB cap: a body still too large after truncation becomes an
/// `error` that names its size and hash.
pub fn fit(body: EventBody) -> EventBody {
    let json = serde_json::to_vec(&body).expect("bodies serialize");
    if json.len() + 1024 <= MAX_EVENT_BYTES {
        return body;
    }
    EventBody::Error(ErrorPayload {
        location: "mapping".into(),
        message: format!("{} event of {} bytes exceeds the event cap", body.type_name(), json.len()),
        raw: Some(json!({ "$truncated": json.len(), "sha256": sha256_hex(&json) })),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk(kind: &str, text: &str, meta: Value) -> Inbound {
        let mut u = json!({"sessionUpdate": kind, "content": {"type": "text", "text": text}});
        if !meta.is_null() {
            u["_meta"] = meta;
        }
        Inbound::Update(u)
    }

    fn bodies(v: Vec<Mapped>) -> Vec<EventBody> {
        v.into_iter().map(|m| m.body).collect()
    }

    #[test]
    fn coalesced_chunks_keep_every_meta() {
        let mut m = Mapper::default();
        let t = Instant::now();
        assert!(m.push(chunk("agent_message_chunk", "Hel", json!({"a": 1})), t).is_empty());
        assert!(m.push(chunk("agent_message_chunk", "lo", Value::Null), t).is_empty());
        assert!(m.push(chunk("agent_message_chunk", "!", json!({"c": 3})), t).is_empty());
        let out = m.flush().unwrap();
        assert_eq!(out.inbound.len(), 3);
        let EventBody::MessageChunk(c) = out.body else { panic!("not a chunk") };
        assert_eq!((c.channel, c.text.as_str(), c.parts), (Channel::Answer, "Hello!", 3));
        assert_eq!(c.meta, vec![json!({"a": 1}), Value::Null, json!({"c": 3})]);
    }

    #[test]
    fn channel_change_and_other_updates_flush() {
        let mut m = Mapper::default();
        let t = Instant::now();
        m.push(chunk("agent_thought_chunk", "think", Value::Null), t);
        let out = m.push(chunk("agent_message_chunk", "say", Value::Null), t);
        assert!(matches!(&out[..], [Mapped { body: EventBody::MessageChunk(MessageChunk { channel: Channel::Thought, .. }), .. }]));
        let out = bodies(m.push(Inbound::Update(json!({"sessionUpdate": "available_commands_update", "availableCommands": []})), t));
        assert!(matches!(&out[..], [EventBody::MessageChunk(MessageChunk { channel: Channel::Answer, .. }), EventBody::HarnessUpdate(h)] if h.acp_kind == "available_commands_update"));
        assert!(m.deadline().is_none());
    }

    #[test]
    fn deadline_is_75ms_after_first_chunk_and_8k_flushes() {
        let mut m = Mapper::default();
        let t = Instant::now();
        m.push(chunk("agent_message_chunk", "a", Value::Null), t);
        m.push(chunk("agent_message_chunk", "b", Value::Null), t + Duration::from_millis(50));
        assert_eq!(m.deadline(), Some(t + FLUSH_AFTER));
        let big = "x".repeat(FLUSH_AT_BYTES);
        let out = bodies(m.push(chunk("agent_message_chunk", &big, Value::Null), t));
        assert!(matches!(&out[..], [EventBody::MessageChunk(c)] if c.parts == 3));
    }

    #[test]
    fn tool_call_create_patch_and_result() {
        let mut m = Mapper::default();
        let t = Instant::now();
        let create = json!({"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Write", "kind": "edit", "status": "pending", "rawInput": {"file_path": "/w/hello.txt"}, "_meta": {"claudeCode": {"toolName": "Write"}}});
        let out = bodies(m.push(Inbound::Update(create.clone()), t));
        let EventBody::ToolCall(p) = &out[0] else { panic!() };
        assert_eq!((p.op, p.status, p.title.as_deref()), (ToolOp::Create, Some(ToolStatus::Pending), Some("Write")));
        assert_eq!(p.raw, create, "raw keeps _meta");
        let patch = json!({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "_meta": {"claudeCode": {"toolResponse": {"ok": true}}}});
        let out = bodies(m.push(Inbound::Update(patch), t));
        assert!(matches!(&out[0], EventBody::ToolCall(p) if p.op == ToolOp::Patch && p.status.is_none()));
        let done = json!({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed"});
        let out = bodies(m.push(Inbound::Update(done), t));
        assert!(matches!(&out[0], EventBody::ToolResult(r) if r.status == ToolResultStatus::Completed));
    }

    #[test]
    fn usage_reads_served_model_and_untrusted_cost() {
        let mut m = Mapper::default();
        let u = json!({"sessionUpdate": "usage_update", "used": 11000, "size": 200000, "cost": {"amount": 0.081, "currency": "USD"}, "_meta": {"_claude/model": "deepseek-flash"}});
        let out = bodies(m.push(Inbound::Update(u), Instant::now()));
        let EventBody::Usage(u) = &out[0] else { panic!() };
        assert_eq!(u.served_model.as_deref(), Some("deepseek-flash"));
        assert_eq!(u.harness_cost, Some(HarnessCost { amount: 0.081, currency: "USD".into() }));
    }

    #[test]
    fn unknown_kinds_and_notifications_are_harness_updates() {
        let mut m = Mapper::default();
        let t = Instant::now();
        let out = bodies(m.push(Inbound::Update(json!({"sessionUpdate": "brand_new_kind", "x": 1})), t));
        assert!(matches!(&out[0], EventBody::HarnessUpdate(h) if h.acp_kind == "brand_new_kind"));
        let out = bodies(m.push(Inbound::Notification { method: "_auth/status_update".into(), params: json!({"ok": true}) }, t));
        assert!(matches!(&out[0], EventBody::HarnessUpdate(h) if h.acp_kind == "_auth/status_update"));
        let image = json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "image", "data": "..."}});
        assert!(matches!(&bodies(m.push(Inbound::Update(image), t))[0], EventBody::HarnessUpdate(_)));
    }

    #[test]
    fn large_strings_are_truncated_with_hash() {
        let big = "y".repeat(TRUNCATE_OVER + 1);
        let v = truncate(json!({"a": [big.clone()]}));
        assert_eq!(v["a"][0]["$truncated"], json!(big.len()));
        assert_eq!(v["a"][0]["sha256"], json!(sha256_hex(big.as_bytes())));
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    /// Every update in the M0-3 Claude wire log maps to exactly one event, and the
    /// coalesced chunks account for every chunk in order.
    #[test]
    fn m0_3_wire_log_maps_every_update() {
        let path = std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../packages/protocol/fixtures/acp/claude-code.wire.log"));
        let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        let mut m = Mapper::default();
        let t = Instant::now();
        let mut updates = 0;
        let mut accounted = 0;
        let mut events = Vec::new();
        for line in text.lines() {
            let Some(json) = line.strip_prefix("A->C ") else { continue };
            let msg: Value = serde_json::from_str(json).unwrap();
            let inbound = match msg["method"].as_str() {
                Some("session/update") => Inbound::Update(msg["params"]["update"].clone()),
                Some(method) if msg.get("id").is_none() => Inbound::Notification { method: method.into(), params: msg["params"].clone() },
                _ => continue,
            };
            updates += 1;
            for mapped in m.push(inbound, t) {
                accounted += mapped.inbound.len();
                events.push(mapped.body);
            }
        }
        if let Some(mapped) = m.flush() {
            accounted += mapped.inbound.len();
            events.push(mapped.body);
        }
        assert!(updates > 50, "fixture has {updates} updates");
        assert_eq!(accounted, updates);
        let parts: u64 = events.iter().filter_map(|e| if let EventBody::MessageChunk(c) = e { Some(c.parts) } else { None }).sum();
        assert!(parts > 0);
        assert!(events.iter().any(|e| matches!(e, EventBody::Usage(u) if u.served_model.as_deref() == Some("deepseek-flash"))));
        for e in events {
            assert_eq!(fit(e.clone()), e);
        }
    }
}

#[cfg(test)]
mod native_subagent {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_code_agent_tool_call_is_native_subagent_and_ordinary_is_not() {
        let mut m = Mapper::for_harness("claude-code");
        let task = json!({"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Task", "kind": "think", "_meta": {"claudeCode": {"toolName": "Agent"}}});
        let bash = json!({"sessionUpdate": "tool_call", "toolCallId": "t2", "title": "Bash", "_meta": {"claudeCode": {"toolName": "Bash"}}});
        let flags: Vec<Option<bool>> = [task, bash]
            .into_iter()
            .flat_map(|u| m.push(Inbound::Update(u), Instant::now()))
            .map(|x| match x.body {
                EventBody::ToolCall(p) => p.native_subagent,
                _ => panic!("not a tool call"),
            })
            .collect();
        assert_eq!(flags, vec![Some(true), None]);
        assert!(is_native_subagent("codex", &json!({"title": "spawnAgent"})));
        assert!(is_native_subagent("opencode", &json!({"title": "task"})));
        assert!(!is_native_subagent("pi", &json!({"title": "subagent"})));
    }
}
