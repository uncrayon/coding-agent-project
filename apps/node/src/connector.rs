//! The node link (§1.4): one WebSocket to the control plane, `hello`/`welcome`, resend of
//! every unacked outbox row in `node_seq` order with one batch in flight per session, job
//! dispatch deduped by `eid`, the `ping` text, and backoff from 250 ms doubling to 5 s.

pub mod proxy;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alethio_protocol::{
    CpId, CpToNode, EventId, GatewayModel, HarnessInfo, Job, JobResult, LoginOffer, LoginProvider, LoginRefusal, MAX_BATCH_EVENTS, MAX_FRAME_BYTES, MovedReason, NodeCapabilities,
    NodeToCp, PROTOCOL_VERSION, RejectReason, Seq, SessionId, SetLoginOutcome, parse_cp_to_node,
};
use futures::future::BoxFuture;
use futures::{SinkExt, StreamExt};
use serde_json::json;
use tokio_tungstenite::tungstenite::Message;

use crate::cps::CpUrls;
use crate::outbox::{Result, Store};
use crate::tokens::lock_recover;

/// Runs one job and says whether the node accepted it. Called at most once per job `eid`.
pub type JobHandler = Arc<dyn Fn(SessionId, Seq, Job) -> BoxFuture<'static, JobResult> + Send + Sync>;

pub struct Link {
    /// Native tool calls ride this link (M3); absent in tests of the M2 link alone.
    pub coord: Option<Arc<crate::coord::CoordClient>>,
    pub cp_url: String,
    pub token: String,
    pub name: String,
    pub version: String,
    pub capabilities: NodeCapabilities,
    pub ping_every: Duration,
}

#[derive(Debug, PartialEq)]
pub enum Stop {
    /// 4001 (bad token) or 4002 (protocol); the node does not retry these.
    Fatal(u16),
}

const BACKOFF_START: Duration = Duration::from_millis(250);
const BACKOFF_MAX: Duration = Duration::from_secs(5);
/// Room for the `{"t":"events","session":...,"events":[...]}` wrapper.
const FRAME_OVERHEAD: usize = 256;

enum Outcome {
    Closed { welcomed: bool },
    Fatal(u16),
    /// `moved`: the deployment gave up the role; reconnect to `to` first.
    Moved { to: CpId },
    /// 4503 `not_yet`: the hand-off target is not primary yet.
    NotYet,
    /// 4409 without a `moved` frame: a replica of an M3-era control plane.
    Replica,
}

/// How the link finds a deployment across hand-offs and failures (M4 §1.10).
pub struct Opts {
    /// The per-deployment URL map; without it the link only ever dials `Link::cp_url`.
    pub cps: Option<Arc<CpUrls>>,
    /// `--cp-failover-ms`: how long the current deployment may refuse or drop every attempt
    /// before the node tries the others.
    pub failover: Duration,
    /// How long a 4503 `not_yet` target is retried before the reconnect order takes over.
    pub handoff_timeout: Duration,
    pub env: proxy::Env,
    /// Told of every `moved`, before the node reconnects (the repo provider re-pushes on `force`).
    pub on_moved: Option<Arc<dyn Fn(MovedReason) + Send + Sync>>,
    pub on_welcome: Option<Arc<dyn Fn() + Send + Sync>>,
    /// The URL of the deployment the link is on now, for jobs that call it.
    pub current: Arc<Mutex<String>>,
    /// The harnesses' current states (§1.4), replacing `Link::capabilities.harnesses` in each
    /// `hello`. A change after `welcome` closes the link (debounced 2 s) so the next `hello`
    /// carries it, since this control plane takes no `capabilities` frame.
    pub harnesses: Option<tokio::sync::watch::Receiver<Vec<HarnessInfo>>>,
    /// The gateway's models with whether a key is stored for each, replacing
    /// `Link::capabilities.gateway.models` the same way: a key set while the node runs makes
    /// its models available on every client.
    pub models: Option<tokio::sync::watch::Receiver<Vec<GatewayModel>>>,
    /// Answers `SetLogin` and takes `LoginsOff` (M5.2 §1.6), and puts its offers on the
    /// harnesses in `hello` and `capabilities` (§1.3). Without it a `SetLogin` is refused
    /// `unavailable` and no harness carries an offer.
    pub logins: Option<Arc<crate::logins::Logins>>,
}

/// How long harness changes are gathered before the link reconnects to report them.
const REPORT_DEBOUNCE: Duration = Duration::from_secs(2);

pub const FAILOVER_DEFAULT: Duration = Duration::from_secs(60);
pub const HANDOFF_TIMEOUT: Duration = Duration::from_secs(30);
const NOT_YET_RETRY: Duration = Duration::from_millis(250);

impl Opts {
    pub fn new(cps: Option<Arc<CpUrls>>) -> Self {
        Opts { cps, failover: FAILOVER_DEFAULT, handoff_timeout: HANDOFF_TIMEOUT, env: proxy::process_env(), on_moved: None, on_welcome: None, current: Arc::default(), harnesses: None, models: None, logins: None }
    }
}

/// Which deployment the link dials next. One target at a time; `failing` remembers, per URL,
/// since when every attempt failed, so a deployment that stays dead is skipped quickly.
struct Dialer {
    url: String,
    failing: HashMap<String, Instant>,
    not_yet_since: Option<Instant>,
    /// A `moved` came since the last link that was welcomed and then closed.
    moved: bool,
}

impl Dialer {
    /// The next URL after the current one in the reconnect order.
    fn advance(&mut self, cps: Option<&CpUrls>) {
        let Some(cps) = cps else { return };
        let order: Vec<String> = cps.order().into_iter().map(|(_, u)| u).collect();
        let i = order.iter().position(|u| u == &self.url);
        let next = match i {
            Some(i) => order.iter().cycle().skip(i + 1).take(order.len()).find(|u| *u != &self.url),
            None => order.first(),
        };
        if let Some(n) = next {
            eprintln!("connector: trying {n}");
            self.url = n.clone();
        }
        self.not_yet_since = None;
    }
}

pub fn connect_url(cp_url: &str) -> Result<String> {
    let rest = cp_url
        .strip_prefix("http://")
        .map(|r| format!("ws://{r}"))
        .or_else(|| cp_url.strip_prefix("https://").map(|r| format!("wss://{r}")))
        .ok_or_else(|| format!("control plane url must be http(s): {cp_url}"))?;
    Ok(format!("{}/node/connect", rest.trim_end_matches('/')))
}

/// Runs the link until a fatal close. Every other failure reconnects with backoff.
pub async fn run(store: Arc<Store>, link: Link, jobs: JobHandler) -> Stop {
    run_with(store, link, jobs, Opts::new(None)).await
}

/// [`run`] across the user's deployments: `moved` and the URL map pick the next one.
pub async fn run_with(store: Arc<Store>, link: Link, jobs: JobHandler, opts: Opts) -> Stop {
    let mut backoff = BACKOFF_START;
    let mut dialer = Dialer { url: link.cp_url.clone(), failing: HashMap::new(), not_yet_since: None, moved: false };
    loop {
        *lock_recover(&opts.current) = dialer.url.clone();
        crate::status::link(alethio_protocol::LinkState::Connecting, store.node());
        let outcome = connect_once(&store, &link, &jobs, &dialer.url, &opts).await;
        crate::status::link(alethio_protocol::LinkState::Closed, store.node());
        if let Some(c) = &link.coord {
            c.detach();
        }
        let now = Instant::now();
        let cps = opts.cps.as_deref();
        match outcome {
            Ok(Outcome::Fatal(code)) => {
                eprintln!("connector: control plane closed with {code}; not retrying");
                return Stop::Fatal(code);
            }
            Ok(Outcome::Moved { to }) => {
                dialer.not_yet_since = None;
                match cps.and_then(|c| c.url(&to)) {
                    Some(url) => {
                        eprintln!("connector: moved to {to} at {url}");
                        dialer.url = url;
                    }
                    None => {
                        eprintln!("connector: moved to {to}, whose URL this node does not know");
                        dialer.advance(cps);
                        tokio::time::sleep(backoff).await;
                        backoff = (backoff * 2).min(BACKOFF_MAX);
                        continue;
                    }
                }
                // Two deployments that each name the other (a replica answering a draining primary's
                // `moved`) must not spin: the first move is immediate, a repeat backs off.
                if dialer.moved {
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(BACKOFF_MAX);
                } else {
                    backoff = BACKOFF_START;
                }
                dialer.moved = true;
                continue;
            }
            Ok(Outcome::NotYet) => {
                let since = *dialer.not_yet_since.get_or_insert(now);
                if now.duration_since(since) < opts.handoff_timeout {
                    tokio::time::sleep(NOT_YET_RETRY).await;
                    continue;
                }
                eprintln!("connector: {} was not primary within the hand-off timeout", dialer.url);
                dialer.advance(cps);
                backoff = BACKOFF_START;
            }
            Ok(Outcome::Replica) => {
                eprintln!("connector: {} is a replica", dialer.url);
                dialer.advance(cps);
            }
            Ok(Outcome::Closed { welcomed: true }) => {
                dialer.moved = false;
                dialer.failing.remove(&dialer.url);
                dialer.not_yet_since = None;
                backoff = BACKOFF_START;
            }
            other => {
                if let Err(e) = other {
                    eprintln!("connector: {e}");
                }
                let since = *dialer.failing.entry(dialer.url.clone()).or_insert(now);
                if now.duration_since(since) >= opts.failover {
                    eprintln!("connector: {} failed every attempt for {} ms", dialer.url, opts.failover.as_millis());
                    dialer.advance(cps);
                }
            }
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(BACKOFF_MAX);
    }
}

async fn connect_once(store: &Store, link: &Link, jobs: &JobHandler, cp_url: &str, opts: &Opts) -> Result<Outcome> {
    let url = connect_url(cp_url)?;
    let mut ws = match proxy::dial(&url, &link.token, &opts.env).await {
        Ok(ws) => ws,
        Err(tokio_tungstenite::tungstenite::Error::Http(resp)) if resp.status() == 401 => return Ok(Outcome::Fatal(4001)),
        Err(e) => return Err(e.into()),
    };

    let mut harnesses = opts.harnesses.clone();
    let mut models = opts.models.clone();
    let mut offers = opts.logins.as_ref().map(|l| l.offer_changes());
    let mut capabilities = link.capabilities.clone();
    if let Some(rx) = harnesses.as_mut() {
        capabilities.harnesses = rx.borrow_and_update().clone();
    }
    if let Some(rx) = models.as_mut() {
        capabilities.gateway.models = rx.borrow_and_update().clone();
    }
    let mut held: Vec<LoginOffer> = offers.as_mut().map(|rx| rx.borrow_and_update().clone()).unwrap_or_default();
    let mut raw = capabilities.harnesses.clone();
    let offered = |raw: &[HarnessInfo], held: &[LoginOffer]| {
        let mut hs = raw.to_vec();
        if opts.logins.is_some() {
            crate::logins::put_offers(held, &mut hs);
        }
        hs
    };
    capabilities.harnesses = offered(&raw, &held);
    let hello = json!({
        "t": "hello",
        "protocol": PROTOCOL_VERSION,
        "node": store.node(),
        "name": link.name,
        "version": link.version,
        "capabilities": capabilities,
        "pending_events": store.pending_count()?,
    });
    ws.send(Message::text(hello.to_string())).await?;
    if let Some(l) = &opts.logins {
        let l = l.clone();
        tokio::spawn(async move { l.fetch_models(LoginProvider::Openai).await });
    }

    let mut welcomed = false;
    let (coord_tx, mut coord_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let mut in_flight: HashSet<SessionId> = HashSet::new();
    let mut parked: HashSet<SessionId> = HashSet::new();
    let mut ping = tokio::time::interval(link.ping_every);
    ping.tick().await;
    let mut report_at: Option<tokio::time::Instant> = None;
    let mut sent = (capabilities.harnesses.clone(), capabilities.gateway.models.clone());
    let mut updates = false;
    let mut latest = sent.clone();
    let due = |latest: &(Vec<HarnessInfo>, Vec<GatewayModel>), sent: &(Vec<HarnessInfo>, Vec<GatewayModel>), at: Option<tokio::time::Instant>| {
        if latest == sent { None } else { Some(at.unwrap_or_else(|| tokio::time::Instant::now() + REPORT_DEBOUNCE)) }
    };
    let report = async |at: Option<tokio::time::Instant>| match at {
        Some(t) => tokio::time::sleep_until(t).await,
        None => std::future::pending().await,
    };

    loop {
        tokio::select! {
            msg = ws.next() => {
                let msg = match msg {
                    None => return Ok(Outcome::Closed { welcomed }),
                    Some(Err(e)) => { eprintln!("connector: socket error: {e}"); return Ok(Outcome::Closed { welcomed }); }
                    Some(Ok(m)) => m,
                };
                let text = match msg {
                    Message::Text(t) => t,
                    Message::Close(frame) => {
                        let code = frame.map(|f| u16::from(f.code)).unwrap_or(1005);
                        return Ok(match code {
                            4001 | 4002 => Outcome::Fatal(code),
                            4503 => Outcome::NotYet,
                            4409 => Outcome::Replica,
                            _ => Outcome::Closed { welcomed },
                        });
                    }
                    _ => continue,
                };
                if text.as_str() == "pong" {
                    continue;
                }
                let frame = match parse_cp_to_node(text.as_str()) {
                    Ok(f) => f,
                    Err(e) => { eprintln!("connector: dropped frame: {e}"); continue; }
                };
                match frame {
                    CpToNode::Welcome { cp, endpoints, capability_updates, budget_leases, .. } => {
                        eprintln!("connector: welcomed");
                        updates = capability_updates == Some(true);
                        crate::status::link(alethio_protocol::LinkState::Connected, store.node());
                        if let (Some(cps), Some(cp)) = (&opts.cps, &cp) {
                            cps.on_welcome(cp_url, cp, endpoints.as_deref().unwrap_or_default());
                        }
                        welcomed = true;
                        in_flight.clear();
                        if let Some(c) = &link.coord {
                            c.attach(coord_tx.clone());
                            c.attach_leases(coord_tx.clone(), budget_leases.unwrap_or(cp.is_some()));
                        }
                        if let Some(f) = &opts.on_welcome {
                            f();
                        }
                    }
                    CpToNode::CoordReply { call, reply } => {
                        if let Some(c) = &link.coord {
                            c.on_reply(call, reply);
                        }
                    }
                    CpToNode::Ack { session, acks } => {
                        store.ack(&acks)?;
                        in_flight.remove(&session);
                    }
                    CpToNode::Reject { session, reason } => {
                        in_flight.remove(&session);
                        if let Some(why) = park_reason(store, &session, &reason)? {
                            eprintln!("connector: parking {session}: {why}");
                            parked.insert(session);
                        }
                    }
                    CpToNode::Job { session, seq, eid, body } => {
                        let result = dispatch(store, jobs, &session, seq, &eid, body).await?;
                        let ack = json!({ "t": "job_ack", "session": session, "seq": seq, "result": result });
                        ws.send(Message::text(ack.to_string())).await?;
                    }
                    CpToNode::BudgetGrant { root, lease } => {
                        if let Some(c) = &link.coord {
                            c.on_grant(&root, &lease);
                        }
                    }
                    CpToNode::SetLogin { call, provider, action } => {
                        let (logins, tx) = (opts.logins.clone(), coord_tx.clone());
                        tokio::spawn(async move {
                            let outcome = match logins {
                                Some(l) => l.set_login(provider, action).await,
                                None => SetLoginOutcome::Refused { why: LoginRefusal::Unavailable },
                            };
                            let frame = serde_json::to_string(&NodeToCp::SetLoginResult { call, outcome }).expect("a frame serializes");
                            let _ = tx.send(frame);
                        });
                    }
                    CpToNode::LoginsOff { providers } => {
                        if let Some(l) = &opts.logins {
                            l.set_off(providers);
                        }
                    }
                    CpToNode::Moved { to, reason, url } => {
                        if let (Some(c), Some(u)) = (opts.cps.as_deref(), url.as_deref()) {
                            c.on_moved(&to, u);
                        }
                        if let Some(f) = &opts.on_moved {
                            f(reason);
                        }
                        return Ok(Outcome::Moved { to });
                    }
                }
            }
            _ = store.appended.notified() => {}
            Some(frame) = coord_rx.recv() => {
                ws.send(Message::text(frame)).await?;
                continue;
            }
            _ = ping.tick() => {
                ws.send(Message::text("ping")).await?;
                continue;
            }
            now = changed(&mut harnesses) => {
                if let Some(now) = now {
                    raw = now;
                    latest.0 = offered(&raw, &held);
                    report_at = due(&latest, &sent, report_at);
                }
                continue;
            }
            now = changed(&mut offers) => {
                if let Some(now) = now {
                    held = now;
                    latest.0 = offered(&raw, &held);
                    report_at = due(&latest, &sent, report_at);
                }
                continue;
            }
            now = changed(&mut models) => {
                if let Some(now) = now {
                    latest.1 = now;
                    report_at = due(&latest, &sent, report_at);
                }
                continue;
            }
            _ = report(report_at), if welcomed => {
                report_at = None;
                if !updates {
                    eprintln!("connector: reconnecting to report harness state: control plane does not accept capabilities");
                    let _ = ws.close(None).await;
                    return Ok(Outcome::Closed { welcomed });
                }
                (capabilities.harnesses, capabilities.gateway.models) = latest.clone();
                ws.send(Message::text(json!({ "t": "capabilities", "capabilities": capabilities }).to_string())).await?;
                eprintln!("connector: reported harness state in a capabilities frame");
                sent = latest.clone();
                continue;
            }
        }
        if welcomed {
            send_batches(store, &mut ws, &mut in_flight, &parked).await?;
        }
    }
}

/// The next value of a watched capability, or never once its sender is gone and the last value was taken.
async fn changed<T: Clone>(h: &mut Option<tokio::sync::watch::Receiver<T>>) -> Option<T> {
    let Some(rx) = h else { return std::future::pending().await };
    let closed = rx.changed().await.is_err();
    let now = rx.borrow_and_update().clone();
    if closed {
        *h = None;
    }
    Some(now)
}

/// Decides whether a rejected session can be resent. On a gap the control plane lacks rows
/// this node counts as acked (a restored or promoted log), so they are marked unacked from the
/// expected `node_seq` and resent; the outbox keeps every row. Any other reject parks the
/// session, because sending the same events again would get the same answer.
fn park_reason(store: &Store, session: &SessionId, reason: &RejectReason) -> Result<Option<String>> {
    Ok(match reason {
        RejectReason::Gap { expected_node_seq } if store.unack_from(session, *expected_node_seq)? => None,
        RejectReason::Gap { expected_node_seq } => Some(format!("gap: control plane expects node_seq {}, not in the outbox", expected_node_seq.0)),
        other => Some(format!("{other:?}")),
    })
}

async fn send_batches<S>(store: &Store, ws: &mut S, in_flight: &mut HashSet<SessionId>, parked: &HashSet<SessionId>) -> Result<()>
where
    S: futures::Sink<Message> + Unpin,
    S::Error: std::error::Error + Send + Sync + 'static,
{
    for session in store.sessions_with_unacked()? {
        if in_flight.contains(&session) || parked.contains(&session) {
            continue;
        }
        let batch = store.unacked_batch(&session, MAX_BATCH_EVENTS, MAX_FRAME_BYTES - FRAME_OVERHEAD)?;
        if batch.is_empty() {
            continue;
        }
        let events: Vec<&str> = batch.iter().map(|(_, body)| body.as_str()).collect();
        let frame = format!(r#"{{"t":"events","session":{},"events":[{}]}}"#, json!(session), events.join(","));
        ws.send(Message::text(frame)).await?;
        in_flight.insert(session);
    }
    Ok(())
}

async fn dispatch(store: &Store, jobs: &JobHandler, session: &SessionId, seq: Seq, eid: &EventId, job: Job) -> Result<JobResult> {
    if let Some(result) = store.job_seen(eid)? {
        return Ok(result);
    }
    let result = jobs(session.clone(), seq, job).await;
    store.record_job(eid, session, seq, &result)?;
    Ok(result)
}
