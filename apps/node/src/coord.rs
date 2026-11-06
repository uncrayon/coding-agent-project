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
    /// Tree budget leases ride the same link (M4 §1.13 (f)).
    leases: Mutex<Option<Arc<crate::gateway::leases::TreeLeases>>>,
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
        if let Some(l) = lock_recover(&self.leases).as_ref() {
            l.detach();
        }
    }

    pub fn set_leases(&self, leases: Arc<crate::gateway::leases::TreeLeases>) {
        *lock_recover(&self.leases) = Some(leases);
    }

    /// After `welcome`: lease asks may go out when the control plane named its deployment (M4).
    pub fn attach_leases(&self, tx: mpsc::UnboundedSender<String>, m4: bool) {
        if let Some(l) = lock_recover(&self.leases).as_ref() {
            l.attach(tx, m4);
        }
    }

    pub fn on_grant(&self, root: &SessionId, lease: &alethio_protocol::BudgetLease) {
        match lock_recover(&self.leases).as_ref() {
            Some(l) => l.on_grant(root, lease),
            None => eprintln!("coord: budget_grant for {root} dropped; this node has no leases"),
        }
    }

    pub async fn call(&self, session: &SessionId, call: &HubCallId, tool: &str, args: Value, within: Duration) -> Result<CoordReply, CoordUnavailable> {
        self.call_with(session, call, tool, args, None, within).await
    }

    /// [`Self::call`] with the node-set `fork` of a repo-backed spawner (M4 §1.6), outside the
    /// model's arguments.
    pub async fn call_with(&self, session: &SessionId, call: &HubCallId, tool: &str, args: Value, fork: Option<alethio_protocol::ForkRef>, within: Duration) -> Result<CoordReply, CoordUnavailable> {
        let mut frame = json!({ "t": "coord", "call": call, "session": session, "tool": tool, "args": args });
        if let Some(f) = fork {
            frame["fork"] = json!(f);
        }
        let frame = frame.to_string();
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
