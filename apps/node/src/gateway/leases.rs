//! Tree budget leases on the node side (docs/M4-PLAN.md §1.13 (f)). `SwarmDO` owns a tree's cap
//! and grants each node a lease out of it; this node reserves a call for a tree only inside
//! the lease it holds for that tree's root. A root is leased from its first `budget_grant` on;
//! before that, and on a control plane without leases, only the session caps apply.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use alethio_protocol::{BudgetLease, LeaseAmount, SessionId};
use serde_json::json;
use tokio::sync::{Notify, mpsc};

use crate::tokens::lock_recover;

/// How long a call waits for a refill before it is `rejected_budget`.
pub const REFILL_WAIT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Held {
    pub granted_tokens: u64,
    pub granted_nanousd: u64,
    pub reserved_tokens: u64,
    pub reserved_nanousd: u64,
    pub spent_tokens: u64,
    pub spent_nanousd: u64,
}

impl Held {
    fn fits(&self, tokens: u64, nanousd: u64) -> bool {
        self.reserved_tokens + self.spent_tokens + tokens <= self.granted_tokens && self.reserved_nanousd + self.spent_nanousd + nanousd <= self.granted_nanousd
    }

    fn held(&self) -> LeaseAmount {
        LeaseAmount { tokens: self.granted_tokens.saturating_sub(self.spent_tokens), nanousd: self.granted_nanousd.saturating_sub(self.spent_nanousd) }
    }

    fn spent(&self) -> LeaseAmount {
        LeaseAmount { tokens: self.spent_tokens, nanousd: self.spent_nanousd }
    }
}

#[derive(Default)]
struct Tree {
    held: Held,
    /// A grant arrived: from now on every call of this tree reserves inside the lease.
    leased: bool,
    /// A `budget_lease` is out and unanswered.
    asking: Option<LeaseAmount>,
    /// The newest grant added nothing: the tree's cap is spent.
    exhausted: bool,
    /// This node's live sessions of the tree.
    sessions: u32,
}

/// Why a reservation did not fit the tree's lease.
#[derive(Debug, PartialEq)]
pub enum LeaseCheck {
    Fits,
    /// Ask for more and wait.
    Refill,
    /// The control plane granted nothing more.
    Exhausted,
}

#[derive(Default)]
pub struct TreeLeases {
    trees: Mutex<HashMap<SessionId, Tree>>,
    link: Mutex<Option<mpsc::UnboundedSender<String>>>,
    /// The link's control plane takes `budget_lease` (its welcome named a deployment).
    enabled: Mutex<bool>,
    granted: Notify,
    /// How long a call waits for a refill; [`REFILL_WAIT`] unless a test shortens it.
    refill_wait: Mutex<Option<Duration>>,
}

impl TreeLeases {
    pub fn refill_wait(&self) -> Duration {
        lock_recover(&self.refill_wait).unwrap_or(REFILL_WAIT)
    }

    pub fn set_refill_wait(&self, d: Duration) {
        *lock_recover(&self.refill_wait) = Some(d);
    }

    pub fn held(&self, root: &SessionId) -> Option<Held> {
        lock_recover(&self.trees).get(root).filter(|t| t.leased).map(|t| t.held)
    }

    fn send(&self, root: &SessionId, want: LeaseAmount, tree: &Tree) {
        if !*lock_recover(&self.enabled) {
            return;
        }
        let frame = json!({ "t": "budget_lease", "root": root, "want": want, "held": tree.held.held(), "spent": tree.held.spent() }).to_string();
        if let Some(tx) = lock_recover(&self.link).as_ref() {
            let _ = tx.send(frame);
        }
    }

    /// The connector's welcomed socket. Every unanswered ask goes again.
    pub fn attach(&self, tx: mpsc::UnboundedSender<String>, enabled: bool) {
        *lock_recover(&self.enabled) = enabled;
        *lock_recover(&self.link) = Some(tx);
        let trees = lock_recover(&self.trees);
        for (root, t) in trees.iter() {
            if let Some(want) = t.asking {
                self.send(root, want, t);
            }
        }
    }

    pub fn detach(&self) {
        *lock_recover(&self.link) = None;
    }

    /// A session of `root`'s tree starts on this node; the first one asks for a lease.
    pub fn session_started(&self, root: &SessionId, want: LeaseAmount) {
        let mut trees = lock_recover(&self.trees);
        let t = trees.entry(root.clone()).or_default();
        t.sessions += 1;
        if t.sessions == 1 && !t.leased && t.asking.is_none() && *lock_recover(&self.enabled) {
            t.asking = Some(want);
            self.send(root, want, t);
        }
    }

    /// A session of `root`'s tree ended. Once the last one has and no call holds a reservation,
    /// the unused lease goes back: the node reports it holds nothing and what it spent.
    pub fn session_ended(&self, root: &SessionId) {
        let mut trees = lock_recover(&self.trees);
        if let Some(t) = trees.get_mut(root) {
            t.sessions = t.sessions.saturating_sub(1);
        }
        self.give_back_if_idle(&mut trees, root);
    }

    fn give_back_if_idle(&self, trees: &mut HashMap<SessionId, Tree>, root: &SessionId) {
        let Some(t) = trees.get_mut(root) else { return };
        if t.sessions > 0 || t.held.reserved_tokens > 0 || t.held.reserved_nanousd > 0 {
            return;
        }
        if t.leased {
            t.held.granted_tokens = t.held.spent_tokens;
            t.held.granted_nanousd = t.held.spent_nanousd;
            t.asking = None;
            self.send(root, LeaseAmount::default(), t);
        }
        trees.remove(root);
    }

    pub fn on_grant(&self, root: &SessionId, lease: &BudgetLease) {
        let mut trees = lock_recover(&self.trees);
        let t = trees.entry(root.clone()).or_default();
        t.leased = true;
        t.asking = None;
        t.held.granted_tokens = t.held.granted_tokens.max(lease.total_granted.tokens);
        t.held.granted_nanousd = t.held.granted_nanousd.max(lease.total_granted.nanousd);
        t.exhausted = lease.grant == LeaseAmount::default();
        drop(trees);
        self.granted.notify_waiters();
    }

    /// One attempt to reserve inside `root`'s lease. `first` is the call's first attempt: it may
    /// ask for a refill even after an empty grant, since another node may have returned some.
    fn try_reserve(&self, root: &SessionId, tokens: u64, nanousd: u64, first: bool) -> LeaseCheck {
        let mut trees = lock_recover(&self.trees);
        let Some(t) = trees.get_mut(root) else { return LeaseCheck::Fits };
        if !t.leased && t.asking.is_none() {
            return LeaseCheck::Fits;
        }
        if t.leased && t.held.fits(tokens, nanousd) {
            t.held.reserved_tokens += tokens;
            t.held.reserved_nanousd += nanousd;
            return LeaseCheck::Fits;
        }
        if t.exhausted && !first {
            return LeaseCheck::Exhausted;
        }
        if t.asking.is_none() {
            let want = LeaseAmount { tokens, nanousd };
            t.asking = Some(want);
            t.exhausted = false;
            self.send(root, want, t);
        }
        LeaseCheck::Refill
    }

    /// Reserves inside `root`'s lease, asking for a refill and waiting up to `within` for it.
    /// `Fits` once reserved; `Exhausted` when the control plane granted nothing more; `Refill`
    /// when no grant came in time (the link is down: the node spends only what it holds).
    pub async fn reserve(&self, root: &SessionId, tokens: u64, nanousd: u64, within: Duration) -> LeaseCheck {
        let deadline = tokio::time::Instant::now() + within;
        let mut first = true;
        loop {
            let notified = self.granted.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            match self.try_reserve(root, tokens, nanousd, first) {
                LeaseCheck::Refill => {}
                done => return done,
            }
            first = false;
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return LeaseCheck::Refill;
            }
        }
    }

    /// A reserved call ended: its reservation becomes its actual spend.
    pub fn settle(&self, root: &SessionId, reserved: (u64, u64), actual: (u64, u64)) {
        let mut trees = lock_recover(&self.trees);
        if let Some(t) = trees.get_mut(root) {
            t.held.reserved_tokens = t.held.reserved_tokens.saturating_sub(reserved.0);
            t.held.reserved_nanousd = t.held.reserved_nanousd.saturating_sub(reserved.1);
            t.held.spent_tokens += actual.0;
            t.held.spent_nanousd += actual.1;
        }
        self.give_back_if_idle(&mut trees, root);
    }
}
