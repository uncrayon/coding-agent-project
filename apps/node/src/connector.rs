//! The node link (§1.4): one WebSocket to the control plane, `hello`/`welcome`, resend of
//! every unacked outbox row in `node_seq` order with one batch in flight per session, job
//! dispatch deduped by `eid`, the `ping` text, and backoff from 250 ms doubling to 5 s.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use alethio_protocol::{
    CpToNode, EventId, Job, JobResult, MAX_BATCH_EVENTS, MAX_FRAME_BYTES, NodeCapabilities, PROTOCOL_VERSION, RejectReason,
    Seq, SessionId, parse_cp_to_node,
};
use futures::future::BoxFuture;
use futures::{SinkExt, StreamExt};
use serde_json::json;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

use crate::outbox::{Result, Store};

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
    let mut backoff = BACKOFF_START;
    loop {
        let outcome = connect_once(&store, &link, &jobs).await;
        if let Some(c) = &link.coord {
            c.detach();
        }
        match outcome {
            Ok(Outcome::Fatal(code)) => {
                eprintln!("connector: control plane closed with {code}; not retrying");
                return Stop::Fatal(code);
            }
            Ok(Outcome::Closed { welcomed }) => {
                if welcomed {
                    backoff = BACKOFF_START;
                }
            }
            Err(e) => eprintln!("connector: {e}"),
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(BACKOFF_MAX);
    }
}

async fn connect_once(store: &Store, link: &Link, jobs: &JobHandler) -> Result<Outcome> {
    let mut req = connect_url(&link.cp_url)?.into_client_request()?;
    req.headers_mut().insert("authorization", HeaderValue::from_str(&format!("Bearer {}", link.token))?);
    let mut ws = match tokio_tungstenite::connect_async(req).await {
        Ok((ws, _)) => ws,
        Err(tokio_tungstenite::tungstenite::Error::Http(resp)) if resp.status() == 401 => return Ok(Outcome::Fatal(4001)),
        Err(e) => return Err(e.into()),
    };

    let hello = json!({
        "t": "hello",
        "protocol": PROTOCOL_VERSION,
        "node": store.node(),
        "name": link.name,
        "version": link.version,
        "capabilities": link.capabilities,
        "pending_events": store.pending_count()?,
    });
    ws.send(Message::text(hello.to_string())).await?;

    let mut welcomed = false;
    let (coord_tx, mut coord_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let mut in_flight: HashSet<SessionId> = HashSet::new();
    let mut parked: HashSet<SessionId> = HashSet::new();
    let mut ping = tokio::time::interval(link.ping_every);
    ping.tick().await;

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
                        return Ok(if code == 4001 || code == 4002 { Outcome::Fatal(code) } else { Outcome::Closed { welcomed } });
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
                    CpToNode::Welcome { .. } => {
                        eprintln!("connector: welcomed");
                        welcomed = true;
                        in_flight.clear();
                        if let Some(c) = &link.coord {
                            c.attach(coord_tx.clone());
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
        }
        if welcomed {
            send_batches(store, &mut ws, &mut in_flight, &parked).await?;
        }
    }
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
    if store.job_seen(eid)? {
        return Ok(JobResult::Ok);
    }
    let result = jobs(session.clone(), seq, job).await;
    store.record_job(eid, session, seq)?;
    Ok(result)
}
