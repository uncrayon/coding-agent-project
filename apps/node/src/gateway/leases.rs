//! Tree budget leases on the node side (docs/M4-PLAN.md §1.13 (f)). `SwarmDO` owns a tree's cap
//! and grants each node a lease out of it; this node reserves a call for a tree only inside
//! the lease it holds for that tree's root. A root is leased from its first `budget_grant` on;
//! before that, and on a control plane without leases, only the session caps apply.
//! Explicit API helpers require a durable granted lease before their first upstream request.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use alethio_protocol::{BudgetLease, LeaseAmount, SessionId};
use serde_json::json;
use tokio::sync::{Notify, mpsc};
use tokio::time::Instant;

use crate::tokens::lock_recover;
use crate::outbox::Store;

/// How long a call waits for a refill before it is `rejected_budget`.
pub const REFILL_WAIT: Duration = Duration::from_secs(10);
/// How often a call that waits for running calls asks again: another node may have returned some.
const ASK_AGAIN: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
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

    /// What is granted and neither reserved nor spent.
    fn room(&self) -> (u64, u64) {
        (self.granted_tokens.saturating_sub(self.reserved_tokens + self.spent_tokens), self.granted_nanousd.saturating_sub(self.reserved_nanousd + self.spent_nanousd))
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
    /// When the newest ask went out.
    asked: Option<Instant>,
    /// The most the control plane could still grant, as far as the newest answer told: a grant
    /// under its ask is half of what was free, so no more than that is left. `None` unknown.
    free: Option<LeaseAmount>,
    /// What the control plane still had after the newest grant, as far as its answers told.
    left: Option<LeaseAmount>,
    /// This node's live sessions of the tree.
    sessions: u32,
    storage_failed: bool,
    seen_grants: HashSet<String>,
}

impl Tree {
    /// Asking on cannot make the lease hold the call: its room and all that is left to grant
    /// are still too little.
    fn out_of_reach(&self, tokens: u64, nanousd: u64) -> bool {
        let room = self.held.room();
        self.free.is_some_and(|f| room.0.saturating_add(f.tokens) < tokens || room.1.saturating_add(f.nanousd) < nanousd)
    }

    /// Asking for the whole call would be answered with half of what is left.
    fn short(&self, call: (u64, u64)) -> bool {
        self.left.is_some_and(|l| l.tokens / 2 < call.0 || l.nanousd / 2 < call.1)
    }

    fn ask_due(&self) -> bool {
        self.asked.is_none_or(|at| at.elapsed() >= ASK_AGAIN)
    }

    /// A call of this node is running and will give back what it does not spend.
    fn running(&self) -> bool {
        self.held.reserved_tokens > 0 || self.held.reserved_nanousd > 0
    }
}

/// Waits for a change, or a while so that a waiting call can ask again. `true` past `deadline`.
async fn wake(deadline: Instant, changed: impl Future<Output = ()>) -> bool {
    let _ = tokio::time::timeout_at(deadline.min(Instant::now() + ASK_AGAIN / 4), changed).await;
    Instant::now() >= deadline
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct Ledger {
    held: Held,
    seen_grants: HashSet<String>,
}

/// Why a reservation did not fit the tree's lease.
#[derive(Debug, PartialEq)]
pub enum LeaseCheck {
    Fits,
    /// Ask for more and wait.
    Refill,
    /// The control plane cannot grant enough, and no running call of the node will free any.
    Exhausted,
}

#[derive(Default)]
pub struct TreeLeases {
    trees: Mutex<HashMap<SessionId, Tree>>,
    link: Mutex<Option<mpsc::UnboundedSender<String>>>,
    /// The link's control plane takes `budget_lease` (its welcome named a deployment).
    enabled: Mutex<bool>,
    /// A grant arrived or a call settled: a waiting call may fit now.
    changed: Notify,
    /// How long a call waits for a refill; [`REFILL_WAIT`] unless a test shortens it.
    refill_wait: Mutex<Option<Duration>>,
    store: Option<Arc<Store>>,
}

impl TreeLeases {
    pub fn durable(store: Arc<Store>) -> Self {
        Self { store: Some(store), ..Self::default() }
    }

    fn restored(&self, root: &SessionId) -> Tree {
        let Some(store) = &self.store else { return Tree::default() };
        match store.load_gateway_lease(root) {
            Ok(Some(text)) => match serde_json::from_str::<Ledger>(&text) {
                Ok(Ledger { mut held, seen_grants }) => {
                    // An interrupted upstream request may have been billed before the node stopped.
                    held.spent_tokens = held.spent_tokens.saturating_add(held.reserved_tokens);
                    held.spent_nanousd = held.spent_nanousd.saturating_add(held.reserved_nanousd);
                    held.reserved_tokens = 0;
                    held.reserved_nanousd = 0;
                    Tree { held, seen_grants, ..Tree::default() }
                }
                Err(_) => Tree { storage_failed: true, ..Tree::default() },
            },
            Ok(None) => Tree::default(),
            Err(_) => Tree { storage_failed: true, ..Tree::default() },
        }
    }

    fn persist(&self, root: &SessionId, tree: &mut Tree) -> bool {
        if tree.storage_failed { return false; }
        if let Some(store) = &self.store {
            let text = serde_json::to_string(&Ledger { held: tree.held, seen_grants: tree.seen_grants.clone() }).expect("lease state serializes");
            if store.save_gateway_lease(root, &text).is_err() {
                tree.storage_failed = true;
                return false;
            }
        }
        true
    }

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
        let t = trees.entry(root.clone()).or_insert_with(|| self.restored(root));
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
            // A crash must never restore credit already released to another node.
            if !self.persist(root, t) { return; }
            self.send(root, LeaseAmount::default(), t);
        }
        self.persist(root, t);
        trees.remove(root);
    }

    pub fn on_grant(&self, root: &SessionId, lease: &BudgetLease) {
        let mut trees = lock_recover(&self.trees);
        let t = trees.entry(root.clone()).or_insert_with(|| self.restored(root));
        if !t.seen_grants.insert(lease.lease_id.clone()) { return; }
        t.leased = true;
        if let Some(want) = t.asking.take() {
            let free = |granted: u64, wanted: u64| if granted < wanted { granted } else { u64::MAX };
            // A full grant of more than half of what was known shows that a machine gave some back.
            let left = |granted: u64, wanted: u64, known: u64| if granted < wanted { granted } else if wanted > known / 2 { u64::MAX } else { known.saturating_sub(granted) };
            let known = t.left.unwrap_or(LeaseAmount { tokens: u64::MAX, nanousd: u64::MAX });
            t.left = Some(LeaseAmount { tokens: left(lease.grant.tokens, want.tokens, known.tokens), nanousd: left(lease.grant.nanousd, want.nanousd, known.nanousd) });
            t.free = Some(LeaseAmount { tokens: free(lease.grant.tokens, want.tokens), nanousd: free(lease.grant.nanousd, want.nanousd) });
        }
        t.held.granted_tokens = t.held.granted_tokens.max(lease.total_granted.tokens);
        t.held.granted_nanousd = t.held.granted_nanousd.max(lease.total_granted.nanousd);
        self.persist(root, t);
        drop(trees);
        self.changed.notify_waiters();
    }

    /// Sizes a call that may be lowered and reserves it in one step, so two calls never count on
    /// the same room. `size` gives the call's `(tokens, nanousd)`, whole for `None` or lowered
    /// into the room the lease has left; it gives `None` once the call's session has no room for
    /// it, and then nothing is asked or reserved. It waits for the tree's first grant and asks
    /// once for the whole call; a tree that grants less is short, and its calls are lowered to
    /// what is held, to half the room if that still holds them, so overlapping calls share it. A
    /// call the tree cannot hold yet waits for this node's running calls to settle, asking again
    /// now and then. `Fits` comes with what was reserved.
    pub async fn reserve_lowered(&self, root: &SessionId, within: Duration, size: impl Fn(Option<(u64, u64)>) -> Option<(u64, u64)>) -> (LeaseCheck, Option<(u64, u64)>) {
        let deadline = Instant::now() + within;
        let (mut first, mut late) = (true, false);
        loop {
            let notified = self.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut trees = lock_recover(&self.trees);
                let Some(t) = trees.get_mut(root).filter(|t| t.leased || t.asking.is_some()) else { return (LeaseCheck::Fits, size(None)) };
                if t.leased {
                    let Some(mut call) = size(None) else { return (LeaseCheck::Fits, None) };
                    // Once lowered, a call stays so: the mark may clear for the calls after it.
                    let lower = !t.held.fits(call.0, call.1) && (t.short(call) || late || !first);
                    if lower {
                        // Half the room, and all of it in a dimension where half is too little.
                        let room = t.held.room();
                        let half = (room.0 / 2, room.1 / 2);
                        let Some(mut lowered) = size(Some(half)) else { return (LeaseCheck::Fits, None) };
                        if lowered.0 > half.0 || lowered.1 > half.1 {
                            let widened = (if lowered.0 > half.0 { room.0 } else { half.0 }, if lowered.1 > half.1 { room.1 } else { half.1 });
                            let Some(again) = size(Some(widened)) else { return (LeaseCheck::Fits, None) };
                            lowered = again;
                        }
                        call = lowered;
                    }
                    if t.held.fits(call.0, call.1) {
                        t.held.reserved_tokens += call.0;
                        t.held.reserved_nanousd += call.1;
                        self.persist(root, t);
                        return (LeaseCheck::Fits, Some(call));
                    }
                    let waits = lower && !first && t.out_of_reach(call.0, call.1);
                    if waits && t.asking.is_none() && !t.running() {
                        return (LeaseCheck::Exhausted, None);
                    }
                    if t.asking.is_none() && (!waits || t.ask_due()) {
                        self.ask(root, t, LeaseAmount { tokens: call.0, nanousd: call.1 });
                    }
                    first &= !lower;
                }
            }
            if late {
                return (LeaseCheck::Refill, None);
            }
            late = wake(deadline, notified).await;
        }
    }

    fn ask(&self, root: &SessionId, t: &mut Tree, want: LeaseAmount) {
        t.asking = Some(want);
        t.asked = Some(Instant::now());
        t.free = None;
        self.send(root, want, t);
    }

    /// One attempt to reserve inside `root`'s lease. `first` is the call's first attempt: it may
    /// ask for a refill even after an empty grant, since another node may have returned some.
    fn try_reserve(&self, root: &SessionId, tokens: u64, nanousd: u64, first: bool, required: bool) -> LeaseCheck {
        if required && !*lock_recover(&self.enabled) { return LeaseCheck::Exhausted; }
        let mut trees = lock_recover(&self.trees);
        if required && !trees.contains_key(root) {
            trees.insert(root.clone(), self.restored(root));
        }
        let Some(t) = trees.get_mut(root) else { return LeaseCheck::Fits };
        if required && t.storage_failed { return LeaseCheck::Exhausted; }
        if !required && !t.leased && t.asking.is_none() {
            return LeaseCheck::Fits;
        }
        if t.leased && t.held.fits(tokens, nanousd) {
            t.held.reserved_tokens += tokens;
            t.held.reserved_nanousd += nanousd;
            if !self.persist(root, t) && required {
                t.held.reserved_tokens -= tokens;
                t.held.reserved_nanousd -= nanousd;
                return LeaseCheck::Exhausted;
            }
            return LeaseCheck::Fits;
        }
        let waits = !first && t.out_of_reach(tokens, nanousd);
        if waits && t.asking.is_none() && !t.running() {
            return LeaseCheck::Exhausted;
        }
        if t.asking.is_none() && (!waits || t.ask_due()) {
            self.ask(root, t, LeaseAmount { tokens, nanousd });
        }
        LeaseCheck::Refill
    }

    /// Reserves inside `root`'s lease, asking for a refill and waiting up to `within` for it.
    /// `Fits` once reserved; `Exhausted` when the control plane cannot grant enough; `Refill`
    /// when it did not fit in time (the link is down: the node spends only what it holds).
    pub async fn reserve(&self, root: &SessionId, tokens: u64, nanousd: u64, within: Duration) -> LeaseCheck {
        self.reserve_inner(root, tokens, nanousd, within, false).await
    }

    pub async fn reserve_required(&self, root: &SessionId, tokens: u64, nanousd: u64, within: Duration) -> LeaseCheck {
        self.reserve_inner(root, tokens, nanousd, within, true).await
    }

    async fn reserve_inner(&self, root: &SessionId, tokens: u64, nanousd: u64, within: Duration, required: bool) -> LeaseCheck {
        let deadline = Instant::now() + within;
        let mut first = true;
        loop {
            let notified = self.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            match self.try_reserve(root, tokens, nanousd, first, required) {
                LeaseCheck::Refill => {}
                done => return done,
            }
            first = false;
            if wake(deadline, notified).await {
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
            self.persist(root, t);
        }
        self.give_back_if_idle(&mut trees, root);
        drop(trees);
        self.changed.notify_waiters();
    }
}
