//! A fake control plane for node tests. It plays the NodeDO + SessionDO side of §1.4:
//! token check, hello/welcome, eid dedupe, the node_seq gap check, ack after "commit", and
//! job delivery with job_ack. Its log lives in memory shared across restarts, standing in for
//! the SessionDO's disk; `kill` drops the listener and every socket at once.
#![allow(dead_code, clippy::result_large_err)]

pub mod fake_oauth;
pub mod logins;
pub mod sandboxed;
pub mod seams;
pub mod upstream;

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::{JoinHandle, JoinSet};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};

#[derive(Default)]
pub struct CpLog {
    /// Per session, the log in seq order.
    pub events: HashMap<String, Vec<Value>>,
    pub seq_by_eid: HashMap<String, u64>,
    pub deduped: usize,
    pub gaps_rejected: usize,
    pub hellos: usize,
    /// The newest `hello` frame, as sent.
    pub last_hello: Option<Value>,
    /// Every `capabilities` frame, as sent (M5).
    pub capabilities: Vec<Value>,
    /// Jobs to deliver, per session, in order: (seq, eid, body).
    pub jobs: HashMap<String, VecDeque<(u64, String, Value)>>,
    pub job_acks: Vec<Value>,
    pub claims: Vec<Value>,
    /// Git requests, every one refused with 401 as for a removed machine.
    pub git_refused: usize,
    /// Node-level frames to send once welcomed (M5.2 `set_login`, `logins_off`), in order.
    pub to_node: VecDeque<Value>,
    /// Every `set_login_result` frame, as sent.
    pub login_results: Vec<Value>,
    /// Wakes every connection to deliver newly pushed jobs, as the SessionDO's kick does.
    pub kick: Arc<tokio::sync::Notify>,
    /// Upgrades accepted, whatever happened after.
    pub connects: usize,
    pub script: Script,
}

/// How a fake deployment answers a node (M4 §1.10). `script` is per `FakeCp`, so two of them
/// sharing one log (a replicated log) still act as different deployments.
#[derive(Clone, Debug, Default)]
pub struct Script {
    /// Sent in `welcome` with `endpoints`, as an M4 control plane does.
    pub cp: Option<String>,
    pub endpoints: Vec<Value>,
    pub on_connect: OnConnect,
    /// Answer a hello naming feature `capabilities` with `capability_updates: true`, as an M5
    /// control plane does.
    pub capability_updates: bool,
    /// Refuse a batch holding an event another node minted, as `nodeBatchViolation` does. Off for
    /// the tests whose outbox does not use the id `claim` hands out.
    pub own_events_only: bool,
}

#[derive(Clone, Debug, Default)]
pub enum OnConnect {
    #[default]
    Accept,
    /// A deployment that lost the role: `moved` then close 4409.
    Moved { to: String, reason: String },
    /// `moved` naming the target's URL, for a node no welcome told about it.
    MovedWithUrl { to: String, reason: String, url: String },
    /// Close at once with this code (4503 not_yet, or 4409 from an M3-era replica).
    Close(u16),
}

pub struct FakeCp {
    pub addr: SocketAddr,
    pub token: String,
    /// What `POST /api/pair/claim` hands out.
    pub node: String,
    pub log: Arc<Mutex<CpLog>>,
    pub script: Arc<Mutex<Script>>,
    pub connects: Arc<std::sync::atomic::AtomicUsize>,
    task: Option<JoinHandle<()>>,
}

impl FakeCp {
    pub async fn start(token: &str) -> FakeCp {
        let node = format!("node:{}", ulid::Ulid::generate());
        Self::start_with_log(token, node, Arc::default()).await
    }

    /// Another deployment holding the same log, as a replica that has applied every entry.
    pub async fn start_with_log(token: &str, node: String, log: Arc<Mutex<CpLog>>) -> FakeCp {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut cp = FakeCp { addr, token: token.into(), node, log, script: Arc::default(), connects: Arc::default(), task: None };
        cp.task = Some(tokio::spawn(serve(listener, cp.token.clone(), cp.node.clone(), cp.log.clone(), cp.script.clone(), cp.connects.clone())));
        cp
    }

    pub fn set_script(&self, script: Script) {
        *self.script.lock().unwrap() = script;
    }

    pub fn connect_count(&self) -> usize {
        self.connects.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn kill(&mut self) {
        if let Some(t) = self.task.take() {
            t.abort();
        }
    }

    pub async fn restart(&mut self) {
        self.kill();
        let mut tries = 0;
        let listener = loop {
            match TcpListener::bind(self.addr).await {
                Ok(l) => break l,
                Err(e) if tries < 100 => {
                    tries += 1;
                    let _ = e;
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                Err(e) => panic!("rebind {}: {e}", self.addr),
            }
        };
        self.task = Some(tokio::spawn(serve(listener, self.token.clone(), self.node.clone(), self.log.clone(), self.script.clone(), self.connects.clone())));
    }

    /// Forgets the newest `n` events of `session`, as a log restored from an older snapshot would.
    pub fn lose_tail(&self, session: &str, n: usize) {
        let mut l = self.log.lock().unwrap();
        let events = l.events.get_mut(session).unwrap();
        let lost: Vec<Value> = events.split_off(events.len() - n);
        for e in lost {
            l.seq_by_eid.remove(e["eid"].as_str().unwrap());
        }
    }

    /// Sends `frame` to the connected node, as NodeDO sends `SetLogin` and `LoginsOff`.
    pub fn send_node(&self, frame: Value) {
        let mut l = self.log.lock().unwrap();
        l.to_node.push_back(frame);
        l.kick.notify_waiters();
    }

    pub fn push_job(&self, session: &str, seq: u64, eid: &str, body: Value) {
        let mut l = self.log.lock().unwrap();
        l.jobs.entry(session.into()).or_default().push_back((seq, eid.into(), body));
        l.kick.notify_waiters();
    }
}

impl Drop for FakeCp {
    fn drop(&mut self) {
        self.kill();
    }
}

async fn serve(listener: TcpListener, token: String, node: String, log: Arc<Mutex<CpLog>>, script: Arc<Mutex<Script>>, connects: Arc<std::sync::atomic::AtomicUsize>) {
    let mut conns = JoinSet::new();
    loop {
        let Ok((stream, _)) = listener.accept().await else { return };
        conns.spawn(connection(stream, token.clone(), node.clone(), log.clone(), script.clone(), connects.clone()));
    }
}

/// `POST /api/pair/claim` for a node code: any code works and gets the fixed node and token.
async fn claim(mut stream: tokio::net::TcpStream, token: String, node: String, log: Arc<Mutex<CpLog>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = stream.read(&mut chunk).await.unwrap();
        buf.extend_from_slice(&chunk[..n]);
        let text = String::from_utf8_lossy(&buf).to_string();
        if let Some(i) = text.find("\r\n\r\n") {
            let len: usize = text.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
            if buf.len() >= i + 4 + len || n == 0 {
                log.lock().unwrap().claims.push(serde_json::from_str(&text[i + 4..]).unwrap());
                break;
            }
        }
    }
    let body = json!({"node": node, "token": token}).to_string();
    let resp = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
    stream.write_all(resp.as_bytes()).await.unwrap();
}

async fn refuse_git(mut stream: tokio::net::TcpStream, log: Arc<Mutex<CpLog>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    // Read the whole request: closing on unread bytes would reset the connection instead.
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        match stream.read(&mut chunk).await {
            Ok(n) if n > 0 => buf.extend_from_slice(&chunk[..n]),
            _ => return,
        }
    }
    log.lock().unwrap().git_refused += 1;
    let _ = stream.write_all(b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").await;
}

async fn connection(stream: tokio::net::TcpStream, token: String, node: String, log: Arc<Mutex<CpLog>>, script: Arc<Mutex<Script>>, connects: Arc<std::sync::atomic::AtomicUsize>) {
    let mut head = [0u8; 32];
    let n = stream.peek(&mut head).await.unwrap_or(0);
    if head[..n].starts_with(b"POST /api/pair/claim") {
        return claim(stream, token, node, log).await;
    }
    if head[..n].starts_with(b"GET /git/") {
        return refuse_git(stream, log).await;
    }
    let want = format!("Bearer {token}");
    let check = move |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
        let ok = req.uri().path() == "/node/connect"
            && req.headers().get("authorization").and_then(|h| h.to_str().ok()) == Some(want.as_str());
        if ok {
            Ok(resp)
        } else {
            let mut e = ErrorResponse::new(Some("unauthorized".into()));
            *e.status_mut() = tokio_tungstenite::tungstenite::http::StatusCode::UNAUTHORIZED;
            Err(e)
        }
    };
    let Ok(mut ws) = tokio_tungstenite::accept_hdr_async(stream, check).await else { return };
    connects.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    log.lock().unwrap().connects += 1;
    let script = script.lock().unwrap().clone();
    let close = |code: u16| tokio_tungstenite::tungstenite::protocol::CloseFrame { code: code.into(), reason: "".into() };
    match &script.on_connect {
        OnConnect::Accept => {}
        OnConnect::Moved { to, reason } => {
            let _ = ws.send(Message::text(json!({"t": "moved", "to": to, "reason": reason}).to_string())).await;
            let _ = ws.close(Some(close(4409))).await;
            return;
        }
        OnConnect::MovedWithUrl { to, reason, url } => {
            let _ = ws.send(Message::text(json!({"t": "moved", "to": to, "reason": reason, "url": url}).to_string())).await;
            let _ = ws.close(Some(close(4409))).await;
            return;
        }
        OnConnect::Close(code) => {
            let _ = ws.close(Some(close(*code))).await;
            return;
        }
    }
    let mut in_flight_job: HashMap<String, u64> = HashMap::new();
    let kick = log.lock().unwrap().kick.clone();
    let mut welcomed = false;
    loop {
        let msg = tokio::select! {
            m = ws.next() => match m { Some(Ok(m)) => Some(m), _ => return },
            _ = kick.notified() => None,
        };
        let mut replies = Vec::new();
        let frame: Value = match msg {
            None => json!({"t": "kick"}),
            Some(Message::Text(text)) if text.as_str() == "ping" => {
                let _ = ws.send(Message::text("pong")).await;
                continue;
            }
            Some(Message::Text(text)) => serde_json::from_str(text.as_str()).unwrap(),
            Some(_) => continue,
        };
        match frame["t"].as_str().unwrap() {
            "kick" => {}
            "hello" => {
                welcomed = true;
                let mut l = log.lock().unwrap();
                l.hellos += 1;
                l.last_hello = Some(frame.clone());
                drop(l);
                let mut welcome = json!({"t": "welcome", "protocol": 1, "node": frame["node"], "server_time": "2026-11-05T00:00:00Z"});
                if let Some(cp) = &script.cp {
                    welcome["cp"] = json!(cp);
                    welcome["endpoints"] = json!(script.endpoints);
                }
                let named = frame["capabilities"]["features"].as_array().is_some_and(|f| f.iter().any(|x| x == "capabilities"));
                if script.capability_updates && named {
                    welcome["capability_updates"] = json!(true);
                }
                replies.push(welcome);
            }
            "capabilities" => log.lock().unwrap().capabilities.push(frame.clone()),
            "set_login_result" => log.lock().unwrap().login_results.push(frame.clone()),
            "events" => {
                let (session, events) = (frame["session"].as_str().unwrap(), frame["events"].as_array().unwrap());
                let own = !script.own_events_only || events.iter().all(|e| e["eid"].as_str().unwrap().split('/').next() == Some(node.as_str()));
                replies.push(if own { append(&log, session, events) } else { json!({"t": "reject", "session": session, "reason": "forbidden", "eid": null}) });
            }
            "job_ack" => {
                let s = frame["session"].as_str().unwrap().to_string();
                in_flight_job.remove(&s);
                let mut l = log.lock().unwrap();
                l.job_acks.push(frame.clone());
                if let Some(q) = l.jobs.get_mut(&s) {
                    q.pop_front();
                }
            }
            other => panic!("unexpected frame {other}"),
        }
        if welcomed {
            let mut l = log.lock().unwrap();
            replies.extend(l.to_node.drain(..));
            for (s, q) in &l.jobs {
                if let Some((seq, eid, body)) = q.front()
                    && !in_flight_job.contains_key(s)
                {
                    in_flight_job.insert(s.clone(), *seq);
                    replies.push(json!({"t": "job", "session": s, "seq": seq, "eid": eid, "body": body}));
                }
            }
        }
        for r in replies {
            if ws.send(Message::text(r.to_string())).await.is_err() {
                return;
            }
        }
    }
}

fn append(log: &Mutex<CpLog>, session: &str, events: &[Value]) -> Value {
    let mut l = log.lock().unwrap();
    let last = l.events.get(session).map(|v| v.len() as u64).unwrap_or(0);
    let mut acks = Vec::new();
    let mut next = last + 1;
    for e in events {
        let eid = e["eid"].as_str().unwrap().to_string();
        if let Some(seq) = l.seq_by_eid.get(&eid) {
            acks.push(json!({"eid": eid, "seq": seq}));
            l.deduped += 1;
            continue;
        }
        let ns = e["node_seq"].as_u64().unwrap();
        let expected = l.events.get(session).map(|v| v.len() as u64).unwrap_or(0) + 1;
        if ns != expected {
            l.gaps_rejected += 1;
            return json!({"t": "reject", "session": session, "reason": "gap", "expected_node_seq": expected});
        }
        l.seq_by_eid.insert(eid.clone(), next);
        let mut placed = e.clone();
        placed["seq"] = json!(next);
        l.events.entry(session.into()).or_default().push(placed);
        acks.push(json!({"eid": eid, "seq": next}));
        next += 1;
    }
    json!({"t": "ack", "session": session, "acks": acks})
}

/// A shell command that runs `script` as harnesses run an agent's shell: in a kernel session of
/// its own, started by a parent that waits for it. macOS has no `setsid` command.
pub fn detached(script: &str) -> String {
    let quoted = script.replace('\'', r"'\''");
    format!("perl -MPOSIX -e 'if (fork) {{ wait; exit($? >> 8) }} POSIX::setsid(); exec \"sh\", \"-c\", $ARGV[0]' -- '{quoted}'")
}

pub fn temp_dir(name: &str) -> PathBuf {
    let d = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("{name}-{}", ulid::Ulid::generate()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// A harness dir whose Claude adapter entry point is the scripted fake agent.
pub fn fake_harness_dir(dir: &std::path::Path) -> PathBuf {
    let adapter = dir.join("harness/claude-code/node_modules/@agentclientprotocol/claude-agent-acp");
    std::fs::create_dir_all(adapter.join("dist")).unwrap();
    std::fs::copy(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-agent.mjs"), adapter.join("dist/index.js")).unwrap();
    std::fs::write(adapter.join("package.json"), r#"{"version":"0.0.0-fake","type":"module"}"#).unwrap();
    dir.join("harness")
}

pub fn node_bin() -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|d| d.join("node")).find(|p| p.is_file()).expect("node on PATH")
}

/// The gateway, hub and loopback server for a test node, with no secrets set.
#[allow(dead_code)]
pub async fn local(dir: &std::path::Path, store: &Arc<alethio_node::outbox::Store>) -> alethio_node::supervisor::Local {
    use alethio_node::gateway::{Gateway, GatewayProfile, pricing::PriceTable};
    let db = dir.join("node.sqlite");
    let (providers, mcp) = alethio_node::secrets::open(&db).unwrap();
    let tokens = Arc::new(alethio_node::tokens::Tokens::default());
    let gateway = Gateway::new(store.clone(), GatewayProfile::bundled(), PriceTable::bundled(), providers, None, tokens.clone());
    let hub = alethio_node::hub::Hub::new(store.clone(), mcp, alethio_node::hub::trust::TrustTable::new(&db));
    let server = alethio_node::local_http::bind(0, tokens.clone(), gateway.clone(), hub.clone(), None).await.unwrap();
    alethio_node::supervisor::Local { tokens, gateway, hub, url: format!("http://{}", server.addr), proxy_env: alethio_node::launch::ProxyEnv::Keep }
}


/// A harness tree with all four harnesses, each running the probe agent in the given mode
/// (`tests/fixtures/probe-agent.mjs`); a harness left out is not installed.
pub fn probe_tree(dir: &std::path::Path, modes: &[(&str, &str)]) -> PathBuf {
    let root = dir.join("harness");
    let layout: [(&str, &str, &str, &[&str]); 5] = [
        ("claude-code", "@agentclientprotocol/claude-agent-acp", "dist/index.js", &[]),
        ("codex", "@agentclientprotocol/codex-acp", "dist/index.js", &["@openai/codex"]),
        ("dsh", "@deepseek-ai/dsh", "lib/bin.js", &[]),
        ("opencode", "", "", &[]),
        ("pi", "pi-acp", "dist/index.js", &["@earendil-works/pi-coding-agent"]),
    ];
    for (id, pkg, entry, versioned) in layout {
        let Some((_, mode)) = modes.iter().find(|(h, _)| *h == id) else { continue };
        if id == "opencode" {
            opencode_probe(&root, mode);
            continue;
        }
        let nm = root.join(id).join("node_modules");
        let p = nm.join(pkg);
        std::fs::create_dir_all(p.join(entry).parent().unwrap()).unwrap();
        std::fs::copy(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/probe-agent.mjs"), p.join(entry)).unwrap();
        std::fs::write(p.join("package.json"), r#"{"version":"0.0.0-probe","type":"module"}"#).unwrap();
        std::fs::write(p.join(entry).parent().unwrap().join("mode"), mode).unwrap();
        for v in versioned {
            std::fs::create_dir_all(nm.join(v)).unwrap();
            std::fs::write(nm.join(v).join("package.json"), r#"{"version":"0.0.0-probe"}"#).unwrap();
        }
    }
    root
}

/// OpenCode's platform package name on this machine, as the node's launch resolves it.
pub fn opencode_platform() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "opencode-darwin-arm64",
        ("macos", _) => "opencode-darwin-x64",
        ("linux", "aarch64") => "opencode-linux-arm64",
        _ => "opencode-linux-x64",
    }
}

/// OpenCode is a native binary, so its stand-in is a shell script beside the probe agent that logs
/// the spawn and runs the agent under node (on the launch's PATH).
fn opencode_probe(root: &std::path::Path, mode: &str) {
    use std::os::unix::fs::PermissionsExt as _;
    let bin = probe_entry_dir(root, "opencode");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::copy(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/probe-agent.mjs"), bin.join("probe-agent.mjs")).unwrap();
    std::fs::write(bin.join("package.json"), r#"{"type":"module"}"#).unwrap();
    std::fs::write(bin.join("mode"), mode).unwrap();
    let script = "#!/bin/sh\nd=$(dirname \"$0\")\necho \"$(date +%s)000\" >> \"$d/spawns.log\"\nexec node \"$d/probe-agent.mjs\" --spawn-logged \"$@\"\n";
    std::fs::write(bin.join("opencode"), script).unwrap();
    std::fs::set_permissions(bin.join("opencode"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let wrapper = root.join("opencode/node_modules/opencode-ai");
    std::fs::create_dir_all(&wrapper).unwrap();
    std::fs::write(wrapper.join("package.json"), r#"{"version":"0.0.0-probe"}"#).unwrap();
}

/// The entry's directory of harness `id` in a `probe_tree`, where `spawns.log` is written.
pub fn probe_entry_dir(root: &std::path::Path, id: &str) -> PathBuf {
    match id {
        "opencode" => root.join("opencode/node_modules").join(opencode_platform()).join("bin"),
        "claude-code" => root.join("claude-code/node_modules/@agentclientprotocol/claude-agent-acp/dist"),
        "codex" => root.join("codex/node_modules/@agentclientprotocol/codex-acp/dist"),
        "dsh" => root.join("dsh/node_modules/@deepseek-ai/dsh/lib"),
        "pi" => root.join("pi/node_modules/pi-acp/dist"),
        _ => panic!("no harness {id}"),
    }
}

/// A stand-in `claude` that prints `version` for `--version`.
pub fn fake_claude(dir: &std::path::Path, version: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt as _;
    let p = dir.join(format!("claude-{version}"));
    std::fs::write(&p, format!("#!/bin/sh\necho '{version} (Claude Code)'\n")).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    p
}
