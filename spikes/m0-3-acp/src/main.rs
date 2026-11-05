use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    CancelNotification, ContentBlock, InitializeRequest, NewSessionRequest, PermissionOptionKind,
    PromptRequest, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    SelectedPermissionOutcome, TextContent,
};
use agent_client_protocol::{AcpAgent, AcpAgentConfig, Agent, Client, LineDirection, UntypedMessage};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PROMPT_1: &str = "create hello.txt containing hi, then read it back";
const PROMPT_2: &str = "Write a 3000-word essay on the history of tea, in plain text, no tools.";
const MODEL: &str = "deepseek-flash";

#[derive(Serialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
#[serde(rename_all = "snake_case")]
enum EventType {
    Prompt,
    MessageChunk,
    ToolCall,
    ToolResult,
    ApprovalRequest,
    Approval,
    Status,
    Error,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Fidelity {
    Clean,
    Lossy(&'static str),
}

#[derive(Serialize)]
struct Event<'a> {
    seq: u64,
    ts: String,
    session: &'a str,
    actor: &'a str,
    #[serde(rename = "type")]
    ty: EventType,
    payload: Value,
}

/// The whole ACP-to-event mapping. Key is the ACP update kind (tool_call_update
/// is split by status because the two halves land on different event types).
fn map_update(kind: &str) -> (EventType, Fidelity) {
    use EventType::*;
    use Fidelity::*;
    match kind {
        "agent_message_chunk" => (MessageChunk, Clean),
        "agent_thought_chunk" => (MessageChunk, Lossy("thought vs answer survives only in payload")),
        "user_message_chunk" => (Prompt, Lossy("harness echo of a prompt we already logged")),
        "tool_call" => (ToolCall, Clean),
        "tool_call_update:completed" | "tool_call_update:failed" => (ToolResult, Clean),
        k if k.starts_with("tool_call_update") => (ToolCall, Lossy("patch to an earlier tool_call, not a new call")),
        "plan" => (Status, Lossy("no plan event type")),
        "usage_update" => (Status, Lossy("no usage/cost event type")),
        "available_commands_update" | "current_mode_update" | "config_option_update"
        | "session_info_update" => (Status, Lossy("session metadata, no typed event")),
        "notice" => (Status, Lossy("notice level not typed")),
        "compaction_update" | "compaction_summary_chunk" => (Status, Lossy("context compaction")),
        _ => (Status, Lossy("unknown to schema 1.15.1")),
    }
}

struct KindStat {
    count: u64,
    with_meta: u64,
    ty: EventType,
    fidelity: Fidelity,
}

struct Log {
    harness: &'static str,
    seq: u64,
    file: File,
    kinds: BTreeMap<String, KindStat>,
}

impl Log {
    fn emit(&mut self, session: &str, actor: &str, ty: EventType, payload: Value) {
        self.seq += 1;
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap();
        let ev = Event { seq: self.seq, ts, session, actor, ty, payload };
        let line = serde_json::to_string(&ev).unwrap();
        writeln!(self.file, "{line}").unwrap();
        if ty != EventType::MessageChunk {
            let short: String = line.chars().take(260).collect();
            println!("EVENT {short}");
        }
    }

    fn tally(&mut self, kind: &str, has_meta: bool) -> (EventType, Fidelity) {
        let (ty, fidelity) = map_update(kind);
        let s = self.kinds.entry(kind.to_string()).or_insert(KindStat { count: 0, with_meta: 0, ty, fidelity });
        s.count += 1;
        s.with_meta += has_meta as u64;
        (ty, fidelity)
    }
}

struct Shared {
    log: Mutex<Log>,
    updates: AtomicU64,
    approvals: AtomicU64,
    cancelling: AtomicBool,
    session: Mutex<String>,
}

impl Shared {
    fn emit(&self, actor: &str, ty: EventType, payload: Value) {
        let session = self.session.lock().unwrap().clone();
        self.log.lock().unwrap().emit(&session, actor, ty, payload);
    }
}

struct Harness {
    name: &'static str,
    command: &'static str,
    args: Vec<String>,
    env: Vec<(&'static str, String)>,
}

fn harness(name: &str, spike: &Path, work: &Path) -> Harness {
    let nm = spike.join("node_modules");
    let home = work.join("home");
    let h = |p: &str| home.join(p).display().to_string();
    match name {
        "claude" => Harness {
            name: "claude",
            command: "node",
            args: vec![nm.join("@agentclientprotocol/claude-agent-acp/dist/index.js").display().to_string()],
            env: vec![
                ("HOME", home.display().to_string()),
                ("CLAUDE_CONFIG_DIR", h(".claude")),
                ("CLAUDE_CODE_EXECUTABLE", "/opt/node22/bin/claude".into()),
                ("ANTHROPIC_BASE_URL", "https://api.deepseek.com/anthropic".into()),
                ("ANTHROPIC_AUTH_TOKEN", "proxy-injected".into()),
                ("ANTHROPIC_MODEL", MODEL.into()),
                ("ANTHROPIC_DEFAULT_OPUS_MODEL", MODEL.into()),
                ("ANTHROPIC_DEFAULT_SONNET_MODEL", MODEL.into()),
                ("ANTHROPIC_DEFAULT_HAIKU_MODEL", MODEL.into()),
                ("ANTHROPIC_SMALL_FAST_MODEL", MODEL.into()),
                ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1".into()),
                ("DISABLE_AUTOUPDATER", "1".into()),
                ("CLAUDE_AGENT_LOGS", h("adapter-logs")),
            ],
        },
        "dsh" => Harness {
            name: "dsh",
            command: "node",
            args: vec![nm.join("@deepseek-ai/dsh/lib/bin.js").display().to_string(), "--profile".into(), "acp".into()],
            env: vec![
                ("HOME", home.display().to_string()),
                ("DSH_HOME", h(".dsh")),
                ("DSH_AGENTS_HOME", h(".agents")),
                ("DEEPSEEK_API_KEY", "proxy-injected".into()),
                ("NODE_USE_ENV_PROXY", "1".into()),
                ("DSH_PERMISSION_MODE", "read-only".into()),
            ],
        },
        other => panic!("unknown harness {other}; use claude|dsh"),
    }
}

fn text(s: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text(TextContent::new(s.to_string()))]
}

/// Find the `value` of a select option under the `model` config option whose
/// value mentions `want`, if it is not already current.
fn model_choice(new_session: &Value, want: &str) -> Option<(String, String)> {
    let opts = new_session.get("configOptions")?.as_array()?;
    let model = opts.iter().find(|o| o["id"] == "model" || o["category"] == "model")?;
    let current = model["currentValue"].as_str().unwrap_or_default();
    let mut found = None;
    fn walk(v: &Value, want: &str, found: &mut Option<String>) {
        match v {
            Value::Object(m) => {
                if let Some(Value::String(val)) = m.get("value") {
                    if found.is_none() && val.contains(want) {
                        *found = Some(val.clone());
                    }
                }
                m.values().for_each(|c| walk(c, want, found));
            }
            Value::Array(a) => a.iter().for_each(|c| walk(c, want, found)),
            _ => {}
        }
    }
    walk(&model["options"], want, &mut found);
    let found = found?;
    (found != current).then(|| (model["id"].as_str().unwrap_or("model").to_string(), found))
}

fn observe(name: &str, v: impl std::fmt::Display) {
    println!("OBSERVE {name}: {v}");
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let which = std::env::args().nth(1).expect("usage: m0-3-acp <claude|dsh>");
    let spike = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let work = spike.join("work").join(&which);
    let _ = std::fs::remove_dir_all(&work);
    let ws = work.join("ws");
    std::fs::create_dir_all(&ws)?;
    std::fs::create_dir_all(work.join("home"))?;
    std::process::Command::new("git").args(["init", "-q"]).current_dir(&ws).status()?;
    let h = harness(&which, &spike, &work);
    let hn = h.name;

    let shared = Arc::new(Shared {
        log: Mutex::new(Log {
            harness: hn,
            seq: 0,
            file: File::create(work.join("events.jsonl"))?,
            kinds: BTreeMap::new(),
        }),
        updates: AtomicU64::new(0),
        approvals: AtomicU64::new(0),
        cancelling: AtomicBool::new(false),
        session: Mutex::new(format!("{hn}:-")),
    });

    let wire = Arc::new(Mutex::new(File::create(work.join("wire.log"))?));
    let mut cfg = AcpAgentConfig::new(h.command).args(h.args.clone());
    for (k, v) in &h.env {
        cfg = cfg.env(*k, v.clone());
    }
    let wire_cb = wire.clone();
    let agent = AcpAgent::new(cfg).with_debug(move |line, dir| {
        let tag = match dir {
            LineDirection::Stdin => "C->A",
            LineDirection::Stdout => "A->C",
            LineDirection::Stderr => "ERR ",
        };
        let _ = writeln!(wire_cb.lock().unwrap(), "{tag} {line}");
    });
    std::env::set_current_dir(&ws)?;
    let actor_agent = format!("agent:{hn}");

    let s_notif = shared.clone();
    let s_perm = shared.clone();
    let s_other = shared.clone();
    let aa_notif = actor_agent.clone();
    let aa_perm = actor_agent.clone();
    let s_main = shared.clone();
    let ws_main = ws.clone();

    let started = Instant::now();
    let result = Client
        .v1()
        .on_receive_request(
            async move |req: RequestPermissionRequest, responder, _cx| {
                let raw = serde_json::to_value(&req).unwrap();
                s_perm.emit(&aa_perm, EventType::ApprovalRequest, raw);
                let pick = [PermissionOptionKind::AllowOnce, PermissionOptionKind::AllowAlways]
                    .iter()
                    .find_map(|k| req.options.iter().find(|o| o.kind == *k));
                let outcome = match pick {
                    Some(o) if !s_perm.cancelling.load(Ordering::SeqCst) => {
                        s_perm.approvals.fetch_add(1, Ordering::SeqCst);
                        s_perm.emit(
                            "supervisor:auto-policy",
                            EventType::Approval,
                            json!({"toolCallId": req.tool_call.tool_call_id, "decision": "allow", "optionId": o.option_id, "optionKind": o.kind}),
                        );
                        RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(o.option_id.clone()))
                    }
                    _ => {
                        s_perm.emit(
                            "supervisor:auto-policy",
                            EventType::Approval,
                            json!({"toolCallId": req.tool_call.tool_call_id, "decision": "cancelled"}),
                        );
                        RequestPermissionOutcome::Cancelled
                    }
                };
                responder.respond(RequestPermissionResponse::new(outcome))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: UntypedMessage, responder, _cx| {
                s_other.emit("supervisor", EventType::Error, json!({"unhandledAgentRequest": req.method, "params": req.params}));
                responder.respond_with_error(agent_client_protocol::Error::method_not_found())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            async move |n: UntypedMessage, _cx| {
                s_notif.updates.fetch_add(1, Ordering::SeqCst);
                let (kind, payload) = if n.method == "session/update" {
                    let u = n.params["update"].clone();
                    let mut k = u["sessionUpdate"].as_str().unwrap_or("?").to_string();
                    if k == "tool_call_update" {
                        k = format!("tool_call_update:{}", u["status"].as_str().unwrap_or("none"));
                    }
                    (k, u)
                } else {
                    (format!("notification:{}", n.method), n.params.clone())
                };
                let has_meta = payload.get("_meta").is_some_and(|m| !m.is_null());
                let (ty, fid) = s_notif.log.lock().unwrap().tally(&kind, has_meta);
                let mut p = json!({"acp": kind, "update": payload});
                if let Fidelity::Lossy(why) = fid {
                    p["lossy"] = json!(why);
                }
                s_notif.emit(&aa_notif, ty, p);
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_with(agent, async move |cx: ConnectionTo<Agent>| {
            let s = s_main;
            let mut steps: Vec<(&str, bool, String)> = Vec::new();

            let t = Instant::now();
            let init = cx.send_request(InitializeRequest::new(ProtocolVersion::V1)).block_task().await?;
            let init_v = serde_json::to_value(&init).unwrap();
            s.emit("supervisor", EventType::Status, json!({"step": "initialize", "result": init_v}));
            observe(&format!("{hn}.initialize_ms"), t.elapsed().as_millis());
            observe(&format!("{hn}.agent_info"), init_v["agentInfo"].to_string());
            observe(&format!("{hn}.agent_capabilities"), init_v["agentCapabilities"].to_string());
            steps.push(("initialize", true, format!("protocolVersion={}", init_v["protocolVersion"])));

            let t = Instant::now();
            let ns = cx.send_request(NewSessionRequest::new(ws_main.clone())).block_task().await?;
            let sid = ns.session_id.clone();
            *s.session.lock().unwrap() = format!("{hn}:{}", sid.0);
            let ns_v = serde_json::to_value(&ns).unwrap();
            s.emit("supervisor", EventType::Status, json!({"step": "session/new", "result": ns_v}));
            observe(&format!("{hn}.new_session_ms"), t.elapsed().as_millis());
            let cfg_ids: Vec<String> = ns_v["configOptions"].as_array().map(|a| a.iter().map(|o| format!("{}={}", o["id"].as_str().unwrap_or("?"), o["currentValue"])).collect()).unwrap_or_default();
            observe(&format!("{hn}.config_options"), cfg_ids.join(" "));
            observe(&format!("{hn}.has_modes"), ns_v["modes"].is_object());
            observe(&format!("{hn}.has_models_field"), ns_v["models"].is_object());
            steps.push(("session/new", true, format!("{} config options", cfg_ids.len())));

            if let Some((cid, val)) = model_choice(&ns_v, MODEL) {
                let r = cx
                    .send_request(UntypedMessage::new("session/set_config_option", json!({"sessionId": sid.0, "configId": cid, "value": val}))?)
                    .block_task()
                    .await;
                let ok = r.is_ok();
                s.emit("supervisor", EventType::Status, json!({"step": "session/set_config_option", "configId": cid, "value": val, "ok": ok, "error": r.err().map(|e| e.to_string())}));
                observe(&format!("{hn}.set_model"), format!("{val} ok={ok}"));
            } else {
                observe(&format!("{hn}.set_model"), "not needed or not offered");
            }

            // Turn 1: write + read with a permission round trip.
            s.emit("user", EventType::Prompt, json!({"text": PROMPT_1}));
            let before_updates = s.updates.load(Ordering::SeqCst);
            let t = Instant::now();
            let r1 = tokio::time::timeout(Duration::from_secs(240), cx.send_request(PromptRequest::new(sid.clone(), text(PROMPT_1))).block_task()).await;
            let (stop1, ok1) = match r1 {
                Ok(Ok(r)) => (format!("{:?}", r.stop_reason), true),
                Ok(Err(e)) => (format!("error: {e}"), false),
                Err(_) => ("timeout 240s".into(), false),
            };
            s.emit("supervisor", if ok1 { EventType::Status } else { EventType::Error }, json!({"step": "prompt1", "stopReason": stop1}));
            observe(&format!("{hn}.prompt1_ms"), t.elapsed().as_millis());
            observe(&format!("{hn}.prompt1_stop"), &stop1);
            let file = std::fs::read_to_string(ws_main.join("hello.txt")).ok();
            observe(&format!("{hn}.hello_txt"), format!("{file:?}"));
            let n_updates = s.updates.load(Ordering::SeqCst) - before_updates;
            observe(&format!("{hn}.prompt1_updates"), n_updates);
            let approvals = s.approvals.load(Ordering::SeqCst);
            observe(&format!("{hn}.approvals_answered"), approvals);
            steps.push(("prompt (stream)", ok1 && n_updates > 0, format!("stop={stop1} updates={n_updates}")));
            steps.push(("file written", file.as_deref().map(str::trim) == Some("hi"), format!("hello.txt={file:?}")));
            steps.push(("permission answered", approvals > 0, format!("{approvals} approval(s)")));

            // Turn 2: cancel mid-turn, after the first update arrives.
            s.emit("user", EventType::Prompt, json!({"text": PROMPT_2}));
            let base = s.updates.load(Ordering::SeqCst);
            let prompt2 = cx.send_request(PromptRequest::new(sid.clone(), text(PROMPT_2))).block_task();
            let cancel = async {
                let t0 = Instant::now();
                while s.updates.load(Ordering::SeqCst) < base + 3 && t0.elapsed() < Duration::from_secs(6) {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                let first_updates_ms = t0.elapsed().as_millis();
                s.cancelling.store(true, Ordering::SeqCst);
                s.emit("user", EventType::Status, json!({"step": "session/cancel"}));
                cx.send_notification(CancelNotification::new(sid.clone())).unwrap();
                (first_updates_ms, Instant::now())
            };
            let (r2, (wait_ms, cancel_at)) = tokio::join!(tokio::time::timeout(Duration::from_secs(150), prompt2), cancel);
            let ack_ms = cancel_at.elapsed().as_millis();
            let (stop2, ok2) = match r2 {
                Ok(Ok(r)) => {
                    let s2 = format!("{:?}", r.stop_reason);
                    let ok = s2 == "Cancelled";
                    (s2, ok)
                }
                Ok(Err(e)) => (format!("error: {e}"), false),
                Err(_) => ("timeout".into(), false),
            };
            s.emit("supervisor", EventType::Status, json!({"step": "prompt2", "stopReason": stop2}));
            let late = Arc::new(AtomicU64::new(s.updates.load(Ordering::SeqCst)));
            tokio::time::sleep(Duration::from_secs(3)).await;
            let after_cancel_updates = s.updates.load(Ordering::SeqCst) - late.load(Ordering::SeqCst);
            observe(&format!("{hn}.cancel_sent_after_ms"), wait_ms);
            observe(&format!("{hn}.cancel_to_response_ms"), ack_ms);
            observe(&format!("{hn}.prompt2_stop"), &stop2);
            observe(&format!("{hn}.updates_after_cancel_response_3s"), after_cancel_updates);
            steps.push(("cancel mid-turn", ok2, format!("stop={stop2} in {ack_ms}ms")));
            Ok(steps)
        })
        .await;

    let total = started.elapsed().as_millis();
    let log = shared.log.lock().unwrap();
    println!("\n== {} ACP update kinds -> event types ==", log.harness);
    println!("{:<38} {:>5} {:>6}  {:<15} {}", "acp update kind", "count", "_meta", "event type", "mapping");
    for (k, st) in &log.kinds {
        let fid = match st.fidelity {
            Fidelity::Clean => "clean".to_string(),
            Fidelity::Lossy(w) => format!("lossy: {w}"),
        };
        let ty = serde_json::to_value(st.ty).unwrap();
        println!("{:<38} {:>5} {:>6}  {:<15} {}", k, st.count, st.with_meta, ty.as_str().unwrap(), fid);
    }
    observe(&format!("{hn}.events_logged"), log.seq);
    observe(&format!("{hn}.total_ms"), total);
    match result {
        Ok(steps) => {
            println!("\n== {hn} steps ==");
            for (name, ok, detail) in &steps {
                println!("STEP {hn} {:<20} {}  {}", name, if *ok { "PASS" } else { "FAIL" }, detail);
            }
            let all = steps.iter().all(|s| s.1);
            println!("RESULT {hn}: {}", if all { "PASS" } else { "FAIL" });
        }
        Err(e) => {
            println!("RESULT {hn}: FAIL connection error: {e}");
        }
    }
    Ok(())
}
