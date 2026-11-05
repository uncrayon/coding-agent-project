//! Native tool calls from the hub to the control plane (M3 §1.6): one `coord` frame per call on
//! the node link, answered by `coord_reply` with the same call id. A pending call is resent
//! after every reconnect until its deadline; the control plane answers a repeated id from its
//! stored reply, so a resend never acts twice.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use alethio_protocol::{CoordReply, HubCallId, SessionId};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::tokens::lock_recover;

struct Pending {
    frame: String,
    reply: oneshot::Sender<CoordReply>,
}

#[derive(Default)]
pub struct CoordClient {
    link: Mutex<Option<mpsc::UnboundedSender<String>>>,
    pending: Mutex<HashMap<HubCallId, Pending>>,
}

#[derive(Debug, PartialEq)]
pub struct CoordUnavailable;

impl CoordClient {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// The connector hands over the welcomed socket's sender; every pending frame goes again.
    pub fn attach(&self, tx: mpsc::UnboundedSender<String>) {
        for p in lock_recover(&self.pending).values() {
            let _ = tx.send(p.frame.clone());
        }
        *lock_recover(&self.link) = Some(tx);
    }

    pub fn detach(&self) {
        *lock_recover(&self.link) = None;
    }

    pub async fn call(&self, session: &SessionId, call: &HubCallId, tool: &str, args: Value, within: Duration) -> Result<CoordReply, CoordUnavailable> {
        let frame = json!({ "t": "coord", "call": call, "session": session, "tool": tool, "args": args }).to_string();
        let (reply, rx) = oneshot::channel();
        lock_recover(&self.pending).insert(call.clone(), Pending { frame: frame.clone(), reply });
        if let Some(tx) = lock_recover(&self.link).as_ref() {
            let _ = tx.send(frame);
        }
        let out = tokio::time::timeout(within, rx).await;
        lock_recover(&self.pending).remove(call);
        match out {
            Ok(Ok(r)) => Ok(r),
            _ => Err(CoordUnavailable),
        }
    }

    /// Called by the connector per `coord_reply`. A reply for no pending call is dropped.
    pub fn on_reply(&self, call: HubCallId, reply: CoordReply) {
        match lock_recover(&self.pending).remove(&call) {
            Some(p) => {
                let _ = p.reply.send(reply);
            }
            None => eprintln!("coord: reply for unknown call {call} dropped"),
        }
    }
}
