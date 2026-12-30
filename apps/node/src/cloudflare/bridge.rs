//! The bridge (docs/CLOUDFLARE-COMPUTE.md §1, §5): a task inside `serve` on the user's node. While a
//! Cloudflare machine is on, it holds one outbound WebSocket to the relay Worker, carries the
//! cloud node's link and git requests to the local control plane, and is the only thing that
//! starts, renews and stops machines, under the cost guards. With no machine on it holds nothing.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures::{SinkExt, StreamExt};
use sha2::Digest;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use super::frames::{self, CHUNK, Frame};
use super::store::{CfStore, Limits, Live, Machine};
use crate::connector::proxy;

/// How often the bridge decides.
pub const TICK: Duration = Duration::from_secs(5);
/// How often a running machine is renewed; the relay's dead-man stop is 10 minutes.
pub const RENEW_EVERY: Duration = Duration::from_secs(120);
/// A start is retried this often, at most `START_TRIES` times, before the machine is turned off as
/// `start_failed`: right after a deploy the container application can take minutes to roll out.
pub const START_RETRY: Duration = Duration::from_secs(20);
pub const START_TRIES: u32 = 12;

/// What one decision asks for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    Start(u8),
    Renew(u8),
    Stop(u8),
    /// Record the machine as off with a reason (the user's switch flips back).
    TurnOff(u8, &'static str),
}

/// What the bridge knows of one machine at a tick.
#[derive(Clone, Debug, Default)]
pub struct Seen {
    pub running: bool,
    pub since_activity: Duration,
    pub since_renew: Duration,
}

/// The cost guards as one pure function (§5): the monthly budget, the machine count, idle stop,
/// and renewals. A machine that is not on and runs is stopped.
pub fn decide(machines: &[Machine], limits: &Limits, used_minutes: u64, seen: &HashMap<u8, Seen>) -> Vec<Action> {
    let over_budget = used_minutes >= u64::from(limits.monthly_hours) * 60;
    let idle = Duration::from_secs(u64::from(limits.idle_stop_min) * 60);
    let mut out = Vec::new();
    for m in machines {
        let s = seen.get(&m.n).cloned().unwrap_or_default();
        let reason = if !m.on {
            None
        } else if over_budget {
            Some("monthly_budget")
        } else if m.n > limits.max_machines {
            Some("over_limit")
        } else if s.running && s.since_activity >= idle {
            Some("idle")
        } else {
            None
        };
        if let Some(r) = reason {
            out.push(Action::TurnOff(m.n, r));
        }
        let want = m.on && reason.is_none();
        match (want, s.running) {
            (true, false) => out.push(Action::Start(m.n)),
            (true, true) if s.since_renew >= RENEW_EVERY => out.push(Action::Renew(m.n)),
            (false, true) => out.push(Action::Stop(m.n)),
            _ => {}
        }
    }
    out
}

/// Whether a link message counts as work: anything but the link's own keepalive.
pub fn is_activity(m: &Message) -> bool {
    match m {
        Message::Text(t) => !matches!(t.as_str(), "ping" | "pong"),
        Message::Binary(_) => true,
        _ => false,
    }
}

/// `https://` as `wss://`, `http://` as `ws://`.
pub fn ws_url(url: &str) -> String {
    if let Some(r) = url.strip_prefix("https://") { format!("wss://{r}") } else if let Some(r) = url.strip_prefix("http://") { format!("ws://{r}") } else { url.to_string() }
}

pub fn token_sha256(token: &str) -> String {
    sha2::Sha256::digest(token.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// The machine whose node token a socket carries (`Bearer <token>`).
fn machine_of(machines: &[Machine], authorization: Option<&str>) -> Option<u8> {
    let token = authorization?.strip_prefix("Bearer ")?;
    let digest = token_sha256(token);
    machines.iter().find(|m| !m.token_sha256.is_empty() && m.token_sha256 == digest).map(|m| m.n)
}

/// Runs for the life of `serve`. `cp_url` is the local control plane, as the node's own link
/// reaches it.
pub async fn run(store: Arc<CfStore>, cp_url: String, env: proxy::Env) {
    let mut backoff = Duration::from_secs(1);
    loop {
        let wanted = match store.status() {
            Ok(st) if st.relay.is_some() && st.machines.iter().any(|m| m.on) => st,
            _ => {
                tokio::time::sleep(TICK).await;
                continue;
            }
        };
        let relay = wanted.relay.clone().expect("checked");
        let secret = match tokio::task::spawn_blocking({
            let store = store.clone();
            move || store.relay_secret()
        })
        .await
        {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => {
                eprintln!("cloudflare bridge: {e}");
                tokio::time::sleep(Duration::from_secs(30)).await;
                continue;
            }
            Err(_) => continue,
        };
        let url = format!("{}/bridge", ws_url(&relay.url));
        match proxy::dial(&url, &secret, &env).await {
            Ok(ws) => {
                backoff = Duration::from_secs(1);
                eprintln!("cloudflare bridge: connected to {}", relay.worker);
                let why = Session::new(store.clone(), relay.url.clone(), secret.to_string(), cp_url.clone(), env.clone()).run(ws).await;
                eprintln!("cloudflare bridge: closed ({why})");
            }
            Err(e) => {
                eprintln!("cloudflare bridge: dial {}: {}", relay.worker, e.to_string().lines().next().unwrap_or_default());
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        }
    }
}

enum Stream {
    Ws(mpsc::UnboundedSender<Message>),
    Http { head: frames::Head, body: Vec<u8> },
}

struct Session {
    store: Arc<CfStore>,
    relay_url: String,
    secret: String,
    cp_url: String,
    env: proxy::Env,
    http: reqwest::Client,
    streams: HashMap<u32, Stream>,
    activity: Arc<Mutex<HashMap<u8, Instant>>>,
    running: BTreeSet<u8>,
    renewed: HashMap<u8, Instant>,
    /// Failed starts per machine and when the last one was tried.
    start_failures: HashMap<u8, (u32, Instant)>,
    counted: Instant,
    carry_secs: u64,
}

impl Session {
    fn new(store: Arc<CfStore>, relay_url: String, secret: String, cp_url: String, env: proxy::Env) -> Self {
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(60)).build().expect("a client");
        Session { store, relay_url, secret, cp_url, env, http, streams: HashMap::new(), activity: Arc::default(), running: BTreeSet::new(), renewed: HashMap::new(), start_failures: HashMap::new(), counted: Instant::now(), carry_secs: 0 }
    }

    async fn run(mut self, ws: proxy::Ws) -> String {
        let (mut sink, mut source) = ws.split();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let mut tick = tokio::time::interval(TICK);
        let why = loop {
            tokio::select! {
                m = source.next() => match m {
                    Some(Ok(Message::Binary(b))) => self.on_relay(&b, &out_tx).await,
                    Some(Ok(Message::Close(c))) => break format!("relay closed {:?}", c.map(|c| u16::from(c.code))),
                    Some(Ok(_)) => {}
                    Some(Err(e)) => break e.to_string(),
                    None => break "relay ended".into(),
                },
                Some(frame) = out_rx.recv() => if let Err(e) = sink.send(Message::binary(frame)).await { break e.to_string() },
                _ = tick.tick() => if !self.tick().await { break "no machine is on".into() },
            }
        };
        let _ = sink.send(Message::Close(None)).await;
        why
    }

    fn machines(&self) -> Vec<Machine> {
        self.store.status().map(|s| s.machines).unwrap_or_default()
    }

    async fn machine_call(&self, n: u8, action: &str) -> Option<serde_json::Value> {
        let r = match self.http.post(format!("{}/machine/{n}/{action}", self.relay_url)).bearer_auth(&self.secret).send().await {
            Ok(r) => r,
            Err(e) => {
                eprintln!("cloudflare bridge: machine {n} {action}: {}", e.to_string().lines().next().unwrap_or_default());
                return None;
            }
        };
        let status = r.status().as_u16();
        let text = r.text().await.unwrap_or_default();
        if status != 200 && status != 409 {
            // The relay's answer names the cause (`start_failed` and its detail); it carries no secret.
            eprintln!("cloudflare bridge: machine {n} {action} answered {status}: {}", text.chars().take(300).collect::<String>());
            return None;
        }
        serde_json::from_str(&text).ok()
    }

    /// One decision round; false once nothing is on or running, which ends the session.
    async fn tick(&mut self) -> bool {
        let Ok(st) = self.store.status() else { return true };
        let now = Instant::now();
        let elapsed = now.duration_since(self.counted).as_secs() * self.running.len() as u64 + self.carry_secs;
        self.counted = now;
        let (minutes, carry) = (elapsed / 60, elapsed % 60);
        self.carry_secs = carry;
        let used = if minutes > 0 { self.store.add_minutes(time::OffsetDateTime::now_utc(), minutes).map(|u| u.minutes).unwrap_or(st.usage.minutes) } else { st.usage.minutes };
        let activity = self.activity.lock().unwrap().clone();
        let seen: HashMap<u8, Seen> = st
            .machines
            .iter()
            .map(|m| {
                let running = self.running.contains(&m.n);
                let since = |t: Option<&Instant>| t.map_or(Duration::MAX, |t| now.duration_since(*t));
                (m.n, Seen { running, since_activity: since(activity.get(&m.n)), since_renew: since(self.renewed.get(&m.n)) })
            })
            .collect();
        for a in decide(&st.machines, &st.limits, used, &seen) {
            match a {
                Action::TurnOff(n, why) => {
                    eprintln!("cloudflare bridge: machine {n} off ({why})");
                    let _ = self.store.set_machine(n, false, Some(why));
                }
                Action::Start(n) => {
                    if self.start_failures.get(&n).is_some_and(|(_, at)| now.duration_since(*at) < START_RETRY) {
                        continue;
                    }
                    match self.machine_call(n, "start").await {
                        Some(v) if v["running"] == true => {
                            self.start_failures.remove(&n);
                            self.running.insert(n);
                            self.renewed.insert(n, now);
                            self.activity.lock().unwrap().insert(n, now);
                        }
                        _ => {
                            let tries = self.start_failures.get(&n).map_or(0, |(t, _)| *t) + 1;
                            eprintln!("cloudflare bridge: machine {n} did not start (try {tries} of {START_TRIES})");
                            if tries >= START_TRIES {
                                self.start_failures.remove(&n);
                                let _ = self.store.set_machine(n, false, Some("start_failed"));
                            } else {
                                self.start_failures.insert(n, (tries, now));
                            }
                        }
                    }
                }
                Action::Renew(n) => match self.machine_call(n, "renew").await {
                    Some(v) if v["running"] == true => {
                        self.renewed.insert(n, now);
                    }
                    Some(_) => {
                        self.running.remove(&n);
                    }
                    None => {}
                },
                Action::Stop(n) => {
                    let _ = self.machine_call(n, "stop").await;
                    self.running.remove(&n);
                }
            }
        }
        let _ = self.store.set_live(&Live { bridge: "connected".into(), at: crate::outbox::now_rfc3339(), running: self.running.iter().copied().collect() });
        st.machines.iter().any(|m| m.on) || !self.running.is_empty()
    }

    async fn on_relay(&mut self, bytes: &[u8], out: &mpsc::UnboundedSender<Vec<u8>>) {
        let Some(f) = frames::decode(bytes) else { return };
        match f.kind {
            frames::WS_OPEN => self.open(&f, out),
            frames::WS_TEXT | frames::WS_BINARY => {
                if let Some(Stream::Ws(tx)) = self.streams.get(&f.id) {
                    let m = if f.kind == frames::WS_TEXT { Message::text(String::from_utf8_lossy(f.payload).into_owned()) } else { Message::binary(f.payload.to_vec()) };
                    let _ = tx.send(m);
                }
            }
            frames::WS_CLOSE => {
                if let Some(Stream::Ws(tx)) = self.streams.remove(&f.id) {
                    let (code, reason) = frames::close_of(&f);
                    let _ = tx.send(Message::Close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.into() })));
                }
            }
            frames::HTTP_HEAD => match serde_json::from_slice::<frames::Head>(f.payload) {
                Ok(head) if frames::forwardable(&head.path, false) => {
                    self.streams.insert(f.id, Stream::Http { head, body: Vec::new() });
                }
                _ => {
                    let _ = out.send(frames::encode(frames::HTTP_ABORT, f.id, b"refused"));
                }
            },
            frames::HTTP_BODY => {
                if let Some(Stream::Http { body, .. }) = self.streams.get_mut(&f.id) {
                    body.extend_from_slice(f.payload);
                }
            }
            frames::HTTP_END => {
                if let Some(Stream::Http { head, body }) = self.streams.remove(&f.id) {
                    tokio::spawn(http(self.http.clone(), self.cp_url.clone(), f.id, head, body, out.clone()));
                }
            }
            frames::HTTP_ABORT => {
                self.streams.remove(&f.id);
            }
            _ => {}
        }
    }

    fn open(&mut self, f: &Frame<'_>, out: &mpsc::UnboundedSender<Vec<u8>>) {
        let id = f.id;
        let Ok(open) = serde_json::from_slice::<frames::Open>(f.payload) else {
            let _ = out.send(frames::close(id, 4002, "bad open"));
            return;
        };
        let machine = machine_of(&self.machines(), open.authorization.as_deref());
        let token = open.authorization.as_deref().and_then(|a| a.strip_prefix("Bearer ")).map(String::from);
        let (Some(machine), Some(token), true) = (machine, token, frames::forwardable(&open.path, true)) else {
            let _ = out.send(frames::close(id, 4001, "not a Cloudflare machine of this account"));
            return;
        };
        let (tx, rx) = mpsc::unbounded_channel();
        self.streams.insert(id, Stream::Ws(tx));
        let url = format!("{}{}", ws_url(self.cp_url.trim_end_matches('/')), open.path);
        tokio::spawn(pump(self.store.clone(), url, token, self.env.clone(), id, machine, rx, out.clone(), self.activity.clone()));
    }
}

/// The control plane refused the machine's token, so it was removed there. Left on, the bridge
/// would restart its container, and bill for it, for as long as `serve` runs.
fn removed(store: &CfStore, machine: u8) {
    eprintln!("cloudflare bridge: machine {machine} off (removed)");
    let _ = store.set_machine(machine, false, Some("removed"));
}

/// One container socket ↔ one local control plane socket.
#[allow(clippy::too_many_arguments)]
async fn pump(store: Arc<CfStore>, url: String, token: String, env: proxy::Env, id: u32, machine: u8, mut from_relay: mpsc::UnboundedReceiver<Message>, out: mpsc::UnboundedSender<Vec<u8>>, activity: Arc<Mutex<HashMap<u8, Instant>>>) {
    let ws = match proxy::dial(&url, &token, &env).await {
        Ok(ws) => ws,
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) if r.status() == 401 => {
            removed(&store, machine);
            let _ = out.send(frames::close(id, 4001, "unauthorized"));
            return;
        }
        Err(_) => {
            let _ = out.send(frames::close(id, 1011, "control plane unreachable"));
            return;
        }
    };
    let _ = out.send(frames::encode(frames::WS_OPENED, id, b""));
    let (mut sink, mut source) = ws.split();
    let touch = |m: &Message| {
        if is_activity(m) {
            activity.lock().unwrap().insert(machine, Instant::now());
        }
    };
    loop {
        tokio::select! {
            m = from_relay.recv() => match m {
                Some(Message::Close(c)) => { let _ = sink.send(Message::Close(c)).await; return; }
                Some(m) => { touch(&m); if sink.send(m).await.is_err() { break; } }
                None => { let _ = sink.send(Message::Close(None)).await; return; }
            },
            m = source.next() => match m {
                Some(Ok(m @ Message::Text(_))) => { touch(&m); let _ = out.send(frames::encode(frames::WS_TEXT, id, m.into_text().unwrap_or_default().as_bytes())); }
                Some(Ok(Message::Binary(b))) => { activity.lock().unwrap().insert(machine, Instant::now()); let _ = out.send(frames::encode(frames::WS_BINARY, id, &b)); }
                Some(Ok(Message::Close(c))) => { let (code, reason) = c.map_or((1000, String::new()), |c| (u16::from(c.code), c.reason.to_string())); if code == 4001 { removed(&store, machine); } let _ = out.send(frames::close(id, code, &reason)); return; }
                Some(Ok(_)) => {}
                Some(Err(_)) | None => break,
            },
        }
    }
    let _ = out.send(frames::close(id, 1011, "control plane socket ended"));
}

/// One git request to the local control plane, its answer streamed back in chunks.
async fn http(client: reqwest::Client, cp_url: String, id: u32, head: frames::Head, body: Vec<u8>, out: mpsc::UnboundedSender<Vec<u8>>) {
    let abort = |why: &str| {
        let _ = out.send(frames::encode(frames::HTTP_ABORT, id, why.as_bytes()));
    };
    let Ok(method) = reqwest::Method::from_bytes(head.method.as_bytes()) else { return abort("method") };
    if !matches!(method, reqwest::Method::GET | reqwest::Method::POST) {
        return abort("method");
    }
    let mut req = client.request(method, format!("{}{}", cp_url.trim_end_matches('/'), head.path)).body(body);
    for (k, v) in &head.headers {
        if matches!(k.as_str(), "authorization" | "content-type" | "accept" | "git-protocol" | "content-encoding" | "accept-encoding" | "user-agent") {
            req = req.header(k, v);
        }
    }
    let r = match req.send().await {
        Ok(r) => r,
        Err(_) => return abort("control plane unreachable"),
    };
    let headers = r.headers().iter().filter(|(k, _)| matches!(k.as_str(), "content-type" | "cache-control" | "content-encoding")).filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string()))).collect();
    let _ = out.send(frames::json(frames::HTTP_STATUS, id, &frames::Status { status: r.status().as_u16(), headers }));
    let mut stream = r.bytes_stream();
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(b) => b.chunks(CHUNK).for_each(|c| {
                let _ = out.send(frames::encode(frames::HTTP_BODY, id, c));
            }),
            Err(_) => return abort("body"),
        }
    }
    let _ = out.send(frames::encode(frames::HTTP_END, id, b""));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(n: u8, on: bool) -> Machine {
        Machine { n, node: format!("node{n}"), name: format!("Cloudflare {n}"), on, off_reason: None, token_sha256: token_sha256(&format!("t{n}")) }
    }

    fn seen(running: bool, activity_min: u64, renew_s: u64) -> Seen {
        Seen { running, since_activity: Duration::from_secs(activity_min * 60), since_renew: Duration::from_secs(renew_s) }
    }

    /// A control plane that answers the machine's dial with 401, or takes it and closes 4001.
    async fn refusing_cp(at_dial: bool) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/node/connect", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            if at_dial {
                use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
                let _ = stream.read(&mut [0; 4096]).await;
                let _ = stream.write_all(b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").await;
            } else {
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let _ = ws.close(Some(CloseFrame { code: CloseCode::from(4001), reason: "machine removed".into() })).await;
                while ws.next().await.is_some() {}
            }
        });
        url
    }

    #[tokio::test]
    async fn a_machine_the_control_plane_refuses_is_turned_off_as_removed_and_never_started_again() {
        for at_dial in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(CfStore::new(&dir.path().join("node.sqlite"), Arc::new(super::super::keychain::MemoryKeys::default())));
            store.connect(&super::super::store::Account { id: "0".repeat(32), name: "T".into(), connected_at: "2026-11-28T00:00:00Z".into() }, "token").unwrap();
            store.set_relay(&super::super::store::Relay { worker: "w".into(), url: "http://127.0.0.1:1".into(), image: "i".into() }, "secret", &[m(1, true)]).unwrap();
            let url = refusing_cp(at_dial).await;
            let (_tx, rx) = mpsc::unbounded_channel();
            let (out, mut sent) = mpsc::unbounded_channel();
            pump(store.clone(), url, "t1".into(), Arc::new(|_| None), 7, 1, rx, out, Arc::default()).await;

            let st = store.status().unwrap();
            assert_eq!((st.machines[0].on, st.machines[0].off_reason.as_deref()), (false, Some("removed")), "at_dial: {at_dial}");
            assert_eq!(decide(&st.machines, &st.limits, 0, &HashMap::new()), vec![], "at_dial: {at_dial}");
            let closes: Vec<u16> = std::iter::from_fn(|| sent.try_recv().ok()).filter_map(|b| frames::decode(&b).filter(|f| f.kind == frames::WS_CLOSE).map(|f| frames::close_of(&f).0)).collect();
            assert_eq!(closes, [4001], "the container's node is still told, at_dial: {at_dial}");
        }
    }

    #[test]
    fn an_on_machine_starts_and_an_off_one_that_runs_stops() {
        let l = Limits::default();
        assert_eq!(decide(&[m(1, true)], &l, 0, &HashMap::new()), vec![Action::Start(1)]);
        assert_eq!(decide(&[m(1, false)], &l, 0, &HashMap::from([(1, seen(true, 0, 0))])), vec![Action::Stop(1)]);
        assert_eq!(decide(&[m(1, false)], &l, 0, &HashMap::new()), vec![]);
    }

    #[test]
    fn a_running_machine_is_renewed_every_two_minutes_only() {
        let l = Limits::default();
        assert_eq!(decide(&[m(1, true)], &l, 0, &HashMap::from([(1, seen(true, 0, 30))])), vec![]);
        assert_eq!(decide(&[m(1, true)], &l, 0, &HashMap::from([(1, seen(true, 0, 120))])), vec![Action::Renew(1)]);
    }

    #[test]
    fn idle_past_the_limit_turns_off_and_stops() {
        let l = Limits { idle_stop_min: 10, ..Limits::default() };
        assert_eq!(decide(&[m(1, true)], &l, 0, &HashMap::from([(1, seen(true, 9, 0))])), vec![]);
        assert_eq!(decide(&[m(1, true)], &l, 0, &HashMap::from([(1, seen(true, 10, 0))])), vec![Action::TurnOff(1, "idle"), Action::Stop(1)]);
    }

    #[test]
    fn the_monthly_budget_stops_every_machine_and_refuses_starts() {
        let l = Limits { monthly_hours: 2, ..Limits::default() };
        let s = HashMap::from([(1, seen(true, 0, 0))]);
        assert_eq!(decide(&[m(1, true), m(2, true)], &Limits { max_machines: 2, ..l.clone() }, 120, &s), vec![Action::TurnOff(1, "monthly_budget"), Action::Stop(1), Action::TurnOff(2, "monthly_budget")]);
        assert_eq!(decide(&[m(1, true)], &l, 119, &HashMap::new()), vec![Action::Start(1)]);
    }

    #[test]
    fn a_machine_past_the_machine_count_never_starts() {
        assert_eq!(decide(&[m(1, true), m(2, true)], &Limits::default(), 0, &HashMap::new()), vec![Action::Start(1), Action::TurnOff(2, "over_limit")]);
    }

    #[test]
    fn a_socket_belongs_to_the_machine_whose_token_it_carries() {
        let ms = [m(1, true), m(2, true)];
        assert_eq!(machine_of(&ms, Some("Bearer t2")), Some(2));
        assert_eq!(machine_of(&ms, Some("Bearer t3")), None);
        assert_eq!(machine_of(&ms, Some("t1")), None);
        assert_eq!(machine_of(&ms, None), None);
        assert_eq!(machine_of(&[Machine { token_sha256: String::new(), ..m(1, true) }], Some("Bearer ")), None);
    }

    #[test]
    fn urls_become_websocket_urls() {
        assert_eq!(ws_url("https://alethio-compute.x.workers.dev"), "wss://alethio-compute.x.workers.dev");
        assert_eq!(ws_url("http://127.0.0.1:8787"), "ws://127.0.0.1:8787");
    }

    #[test]
    fn keepalives_are_not_work() {
        assert!(!is_activity(&Message::text("ping")));
        assert!(!is_activity(&Message::text("pong")));
        assert!(is_activity(&Message::text(r#"{"t":"events"}"#)));
        assert!(!is_activity(&Message::Ping(Vec::new().into())));
    }
}
