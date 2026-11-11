//! The refresh (§1.7 Refresh): one at a time, its three outcome kinds, commit before use, the
//! backoff and the hourly cap, and the timers that retry an unknown outcome or a failed commit.
//! The state mutex is held only to read or change the state, never across a network call.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use reqwest::StatusCode;
use serde_json::Value;
use time::OffsetDateTime;
use tokio::sync::oneshot;
use tokio::time::Instant;
use zeroize::Zeroizing;

use super::pinned::Unpinned;
use super::{Access, BrokerState, Core, HostIdentity, Inner, IssuedClientId, Secret, StorageKind, TokenFamily, keys, store};
use crate::gateway::plan::{AfterSecondUnknown, PlanConfig};

/// `Running`: one refresh is out; the refresh task holds the sending end and fills it when the
/// state is no longer this `SignedIn` once its answer arrives. `Pending`: its outcome was
/// unknown, and one retry is due at `retry_at`. `Stopped`: a second unknown outcome under
/// `after_second_unknown: "stop"`, stored as `status` `refresh_stopped`; no automatic refresh
/// until `check`. `Unsaved`: answered, but the commit failed. The family already holds the new
/// refresh token and generation, so the old token is never sent again, and `access` waits for
/// a commit.
pub(super) enum Refreshing {
    No,
    Running { id: u64, result: oneshot::Receiver<RefreshResult> },
    Pending { retry_at: Instant },
    Stopped,
    Unsaved { access: Access, scopes: Vec<String> },
}

/// What a refresh that outlived its `SignedIn` hands to sign-out. `Terminal` is every answer
/// that issued no new refresh token, so the one sign-out holds is still the one to revoke.
pub(super) enum RefreshResult {
    Answered { refresh: Secret },
    Terminal,
    Unknown,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Trigger {
    /// A `send` that needs a new token now or soon.
    Expiry,
    /// A 401 on the token in hand: `earliest_refresh_at` does not hold it back.
    Unauthorized,
    /// The one retry after an unknown outcome.
    Retry,
    Check,
}

pub(super) enum Start {
    Started,
    /// The backoff or the hourly cap allows no attempt now.
    HeldBack,
    /// Not from this state.
    No,
}

/// One attempt's own copies, owned by its task.
struct Attempt {
    id: u64,
    trigger: Trigger,
    refresh: Secret,
    client_id: IssuedClientId,
    result: oneshot::Sender<RefreshResult>,
}

struct Tokens {
    access: Secret,
    refresh: Secret,
    expires_in: i64,
    earliest: Option<OffsetDateTime>,
    scopes: Option<Vec<String>>,
}

enum Outcome {
    Answered(Tokens),
    /// A code from `terminal_token_codes`: the tokens are dead.
    Terminal(String),
    /// `invalid_client`: the saved client id is refused.
    Reregister,
    /// Any other 4xx, or a body that does not parse. The grant is kept.
    Refused { status: u16, code: String },
    /// A connect or TLS error before any byte of the request was written.
    NotSent,
    /// Any other transport error, or a 5xx: OpenAI may have rotated the token.
    Unknown,
}

const HOUR: i64 = 3600;

fn now_unix() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

/// The backoff and `max_refresh_per_hour`, shared by `send`, `check` and the timers. The
/// attempt times are stored, so the cap holds across restarts; the backoff restarts with the
/// node.
pub(super) struct Limiter {
    attempts: Vec<i64>,
    gap: Duration,
    next_at: Option<Instant>,
}

impl Limiter {
    pub fn new(cfg: &PlanConfig, attempts: Vec<i64>) -> Self {
        Self { attempts, gap: Duration::from_secs(cfg.refresh_backoff.first_s), next_at: None }
    }

    /// How long until an attempt is allowed, or `None` when one is allowed now.
    fn wait(&self, cfg: &PlanConfig, now: Instant, unix: i64) -> Option<Duration> {
        let mut wait = self.next_at.map_or(Duration::ZERO, |t| t.saturating_duration_since(now));
        let recent: Vec<i64> = self.attempts.iter().copied().filter(|t| unix - t < HOUR).collect();
        if recent.len() >= cfg.max_refresh_per_hour as usize {
            let oldest = recent.iter().copied().min().unwrap_or(unix);
            wait = wait.max(Duration::from_secs((oldest + HOUR - unix).max(1) as u64));
        }
        (!wait.is_zero()).then_some(wait)
    }

    fn record(&mut self, cfg: &PlanConfig, now: Instant, unix: i64) {
        self.attempts.retain(|t| unix - t < HOUR);
        self.attempts.push(unix);
        self.next_at = Some(now + self.gap);
        self.gap = self.doubled(cfg);
    }

    fn doubled(&self, cfg: &PlanConfig) -> Duration {
        (self.gap * 2).min(Duration::from_secs(cfg.refresh_backoff.max_s))
    }

    /// The trouble is over: the next gap is the first again.
    pub fn reset(&mut self, cfg: &PlanConfig) {
        self.gap = Duration::from_secs(cfg.refresh_backoff.first_s);
    }

    /// The pause before a failed commit is tried again, doubling like an attempt's.
    fn pause(&mut self, cfg: &PlanConfig) -> Duration {
        let pause = self.gap.max(Duration::from_secs(1));
        self.gap = self.doubled(cfg);
        pause
    }
}

/// An answer's `earliest_refresh_at`, as unix seconds or RFC 3339.
pub(super) fn earliest(body: &Value) -> Option<OffsetDateTime> {
    let v = &body["earliest_refresh_at"];
    v.as_i64()
        .and_then(|t| OffsetDateTime::from_unix_timestamp(t).ok())
        .or_else(|| v.as_str().and_then(|s| OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339).ok()))
}

impl Inner {
    pub(super) fn retry_after(&self) -> Duration {
        Duration::from_secs(self.cfg.unknown_retry_after_s)
    }

    /// Runs `f` at `when` if the broker is still alive.
    fn at<F, Fut>(self: &Arc<Self>, when: Instant, f: F)
    where
        F: FnOnce(Arc<Inner>) -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send,
    {
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::time::sleep_until(when).await;
            if let Some(inner) = weak.upgrade() {
                f(inner).await;
            }
        });
    }

    /// The timer of a `Pending` retry, when the family has one.
    pub(super) fn schedule_pending(self: &Arc<Self>, core: &Core) {
        if let BrokerState::SignedIn { family, .. } = &core.state
            && let Refreshing::Pending { retry_at } = family.refreshing
        {
            self.at(retry_at, Inner::retry_pending);
        }
    }

    /// Publishes again at `at`, for a change only time causes: an access token that expires
    /// while the refresh is stopped.
    fn republish_at(self: &Arc<Self>, at: OffsetDateTime) {
        let wait = Duration::try_from(at - OffsetDateTime::now_utc()).unwrap_or_default();
        self.at(Instant::now() + wait + Duration::from_millis(5), |inner| async move {
            let core = inner.core.lock().await;
            inner.publish(&core);
        });
    }

    /// Under the state mutex: records the attempt and writes `refresh_in_flight` (fsync) before
    /// the request goes out, marks the family `Running`, and spawns the request.
    pub(super) fn start_refresh(self: &Arc<Self>, core: &mut Core, trigger: Trigger) -> Start {
        let cfg = self.cfg;
        let Core { state, limiter, refreshes, held_back, .. } = core;
        let BrokerState::SignedIn { registration, family } = state else { return Start::No };
        match (&family.refreshing, trigger) {
            (Refreshing::No, Trigger::Expiry | Trigger::Unauthorized | Trigger::Check) | (Refreshing::Pending { .. }, Trigger::Retry) | (Refreshing::Stopped, Trigger::Check) => {}
            _ => return Start::No,
        }
        let (now, unix) = (Instant::now(), now_unix());
        if limiter.wait(cfg, now, unix).is_some() {
            return Start::HeldBack;
        }
        limiter.record(cfg, now, unix);
        if self.store(|db| store::begin_refresh(db, family.generation, unix, &limiter.attempts)).is_err() {
            eprintln!("chatgpt: the login row could not record a refresh, so none is sent");
            return Start::No;
        }
        *refreshes += 1;
        *held_back = false;
        let (tx, rx) = oneshot::channel();
        family.refreshing = Refreshing::Running { id: *refreshes, result: rx };
        let attempt = Attempt { id: *refreshes, trigger, refresh: family.refresh.duplicate(), client_id: registration.client_id.clone(), result: tx };
        self.publish(core);
        tokio::spawn(self.clone().run_refresh(attempt));
        Start::Started
    }

    async fn retry_pending(self: Arc<Self>) {
        let mut core = self.core.lock().await;
        let due = matches!(&core.state, BrokerState::SignedIn { family, .. } if matches!(family.refreshing, Refreshing::Pending { retry_at } if retry_at <= Instant::now()));
        if !due {
            return;
        }
        if !matches!(self.start_refresh(&mut core, Trigger::Retry), Start::Started) {
            let wait = core.limiter.wait(self.cfg, Instant::now(), now_unix()).unwrap_or_else(|| self.retry_after());
            if let BrokerState::SignedIn { family, .. } = &mut core.state {
                family.refreshing = Refreshing::Pending { retry_at: Instant::now() + wait };
            }
            self.schedule_pending(&core);
        }
    }

    /// The task of one attempt: the request and, for an answer the build wraps, the key, both
    /// outside the mutex; then the outcome under it.
    async fn run_refresh(self: Arc<Self>, a: Attempt) {
        let outcome = self.request(&a).await;
        let key = match (&outcome, self.cfg.refresh_token_storage) {
            (Outcome::Answered(_), StorageKind::Wrapped) => keys::read(&self.keys, true).await.ok(),
            _ => None,
        };
        self.settle(a, outcome, key).await;
        self.settled.notify_waiters();
    }

    async fn request(&self, a: &Attempt) -> Outcome {
        let Ok(endpoints) = self.pinned.endpoints().await else { return Outcome::NotSent };
        let form = [
            ("grant_type", "refresh_token"),
            ("client_id", a.client_id.0.as_str()),
            ("refresh_token", a.refresh.expose()),
            ("resource", self.cfg.resource.as_str()),
        ];
        match self.pinned.post_form(&endpoints.token, &form).await {
            Ok((status, body)) => self.classify(status, &body),
            Err(Unpinned::Unknown) => Outcome::Unknown,
            Err(Unpinned::NotSent | Unpinned::Refused) => Outcome::NotSent,
        }
    }

    /// Every token an answer carries goes to the redactor before anything else touches it.
    fn classify(&self, status: StatusCode, body: &Value) -> Outcome {
        if status.is_server_error() {
            return Outcome::Unknown;
        }
        let text = |k: &str| body[k].as_str().filter(|s| !s.is_empty());
        if status.is_success() {
            for t in ["access_token", "refresh_token", "id_token"].into_iter().filter_map(text) {
                self.redactor.add(t);
            }
            return match (text("access_token"), text("refresh_token")) {
                (Some(access), Some(refresh)) => Outcome::Answered(Tokens {
                    access: Secret::new(access.into()),
                    refresh: Secret::new(refresh.into()),
                    expires_in: body["expires_in"].as_i64().unwrap_or(0),
                    earliest: earliest(body),
                    scopes: body["scope"].as_str().map(|s| s.split_whitespace().map(String::from).collect()),
                }),
                _ => Outcome::Refused { status: status.as_u16(), code: "other".into() },
            };
        }
        let code = body["error"].as_str().or_else(|| body["error"]["code"].as_str());
        match code {
            Some(c) if self.cfg.terminal_token_codes.iter().any(|t| t == c) => Outcome::Terminal(c.to_string()),
            Some("invalid_client") => Outcome::Reregister,
            c => Outcome::Refused { status: status.as_u16(), code: self.exchange_code(c) },
        }
    }

    /// Under the mutex. An attempt whose family is gone hands its result to sign-out.
    async fn settle(self: &Arc<Self>, a: Attempt, outcome: Outcome, key: Option<Zeroizing<[u8; 32]>>) {
        let mut core = self.core.lock().await;
        let ours = matches!(&core.state, BrokerState::SignedIn { family, .. } if matches!(family.refreshing, Refreshing::Running { id, .. } if id == a.id));
        if !ours {
            drop(core);
            return self.hand_over(a, outcome).await;
        }
        let cfg = self.cfg;
        match outcome {
            Outcome::Answered(t) => self.answered(&mut core, t, key.as_deref()),
            Outcome::Terminal(code) => {
                eprintln!("chatgpt: refresh ended {code}");
                self.expire(&mut core, false);
            }
            Outcome::Reregister => {
                eprintln!("chatgpt: refresh ended invalid_client");
                self.expire(&mut core, true);
                self.renew_host_id(&mut core);
            }
            Outcome::Refused { status, code } => {
                eprintln!("chatgpt: refresh refused {status} {code}");
                self.keep(&mut core, Refreshing::No, None);
            }
            Outcome::NotSent => {
                eprintln!("chatgpt: refresh not sent");
                self.keep(&mut core, Refreshing::No, None);
            }
            Outcome::Unknown if a.trigger != Trigger::Retry => {
                eprintln!("chatgpt: refresh outcome unknown");
                let wait = core.limiter.wait(cfg, Instant::now(), now_unix()).unwrap_or_default().max(self.retry_after());
                if let BrokerState::SignedIn { family, .. } = &mut core.state {
                    family.refreshing = Refreshing::Pending { retry_at: Instant::now() + wait };
                }
                self.schedule_pending(&core);
            }
            Outcome::Unknown => match cfg.after_second_unknown {
                AfterSecondUnknown::Stop => {
                    eprintln!("chatgpt: refresh stopped after a second unknown outcome");
                    self.keep(&mut core, Refreshing::Stopped, Some(store::Status::RefreshStopped));
                    if let BrokerState::SignedIn { family, .. } = &core.state
                        && let Some(access) = family.access(OffsetDateTime::now_utc())
                    {
                        self.republish_at(access.expires_at);
                    }
                }
                AfterSecondUnknown::Retry => {
                    eprintln!("chatgpt: refresh outcome unknown again");
                    self.keep(&mut core, Refreshing::No, None);
                }
            },
        }
        self.publish(&core);
    }

    /// The grant stays; `refresh_in_flight` is cleared in the transaction that records it.
    fn keep(&self, core: &mut Core, refreshing: Refreshing, status: Option<store::Status>) {
        if self.store(|db| store::settle(db, status)).is_err() {
            eprintln!("chatgpt: the login row could not record a refresh outcome");
        }
        if let BrokerState::SignedIn { family, .. } = &mut core.state {
            family.refreshing = refreshing;
        }
    }

    /// The tokens are dead: `Expired`, with the registration kept.
    fn expire(&self, core: &mut Core, reregister: bool) {
        let status = if reregister { store::Status::Reregister } else { store::Status::Expired };
        if self.store(|db| store::expire(db, status)).is_err() {
            eprintln!("chatgpt: the login row could not record the expiry");
        }
        let registration = std::mem::replace(&mut core.state, BrokerState::Loading).registration().expect("a signed-in state holds a registration");
        core.state = BrokerState::Expired { registration, reregister };
    }

    /// New tokens: committed (fsync) before the old refresh token is dropped and before the new
    /// access token is used. A failed commit keeps them in memory only, unused, and retries. The
    /// backoff stays where it is: only a plan call the API accepts resets it.
    fn answered(self: &Arc<Self>, core: &mut Core, t: Tokens, key: Option<&[u8; 32]>) {
        let cfg = self.cfg;
        let Core { state, limiter, generation, storage, identity, .. } = core;
        let BrokerState::SignedIn { family, .. } = state else { return };
        let identity = identity.as_ref().expect("a signed-in broker has a host identity");
        family.refresh = t.refresh;
        family.generation += 1;
        *generation = family.generation;
        let access = Access { token: t.access, expires_at: OffsetDateTime::now_utc() + time::Duration::seconds(t.expires_in), earliest_refresh_at: t.earliest };
        let scopes = t.scopes.unwrap_or_else(|| family.scopes.clone());
        if self.commit(identity, family, &scopes, key) {
            *storage = cfg.refresh_token_storage;
            family.access = Some(access);
            family.scopes = scopes;
            family.refreshing = Refreshing::No;
            return;
        }
        eprintln!("chatgpt: refresh commit failed");
        family.access = None;
        family.refreshing = Refreshing::Unsaved { access, scopes };
        let pause = limiter.pause(cfg);
        self.schedule_commit(Instant::now() + pause);
    }

    /// The compare-and-swap write of `family`'s new refresh token over the generation before it.
    fn commit(&self, identity: &HostIdentity, family: &TokenFamily, scopes: &[String], key: Option<&[u8; 32]>) -> bool {
        let kind = self.cfg.refresh_token_storage;
        let sealed = match (kind, key) {
            (StorageKind::Plain, _) => Zeroizing::new(family.refresh.expose().as_bytes().to_vec()),
            (StorageKind::Wrapped, Some(key)) => Zeroizing::new(keys::seal(key, &identity.host_id.0, family.generation, &family.refresh)),
            (StorageKind::Wrapped, None) => return false,
        };
        self.store(|db| store::commit_refresh(db, family.generation - 1, family.generation, &sealed, kind, scopes)).is_ok()
    }

    fn schedule_commit(self: &Arc<Self>, at: Instant) {
        self.at(at, Inner::retry_commit);
    }

    async fn retry_commit(self: Arc<Self>) {
        let key = match self.cfg.refresh_token_storage {
            StorageKind::Wrapped => keys::read(&self.keys, true).await.ok(),
            StorageKind::Plain => None,
        };
        let mut core = self.core.lock().await;
        let Core { state, limiter, storage, identity, .. } = &mut *core;
        let BrokerState::SignedIn { family, .. } = state else { return };
        let Refreshing::Unsaved { access, scopes } = std::mem::replace(&mut family.refreshing, Refreshing::No) else { return };
        let identity = identity.as_ref().expect("a signed-in broker has a host identity");
        if self.commit(identity, family, &scopes, key.as_deref()) {
            *storage = self.cfg.refresh_token_storage;
            family.access = Some(access);
            family.scopes = scopes;
        } else {
            eprintln!("chatgpt: refresh commit failed again");
            family.refreshing = Refreshing::Unsaved { access, scopes };
            let pause = limiter.pause(self.cfg);
            self.schedule_commit(Instant::now() + pause);
        }
        self.publish(&core);
        drop(core);
        self.settled.notify_waiters();
    }

    /// The family is gone (a sign-out started): the result goes to sign-out through the
    /// `Running` channel it took. An answer nobody waits for any more is revoked here, best
    /// effort, and stored nowhere.
    async fn hand_over(&self, a: Attempt, outcome: Outcome) {
        let result = match outcome {
            Outcome::Answered(t) => RefreshResult::Answered { refresh: t.refresh },
            Outcome::Unknown => RefreshResult::Unknown,
            Outcome::Refused { status, .. } if (200..300).contains(&status) => RefreshResult::Unknown,
            _ => RefreshResult::Terminal,
        };
        if let Err(RefreshResult::Answered { refresh }) = a.result.send(result) {
            eprintln!("chatgpt: a refresh answered after sign-out stopped waiting; its token is revoked");
            if !self.revoke_held(&a.client_id, &refresh).await {
                eprintln!("chatgpt: grant_revoke_unproven");
            }
        }
    }

    /// Check's refresh: one attempt when no access token is held or the refresh is `Stopped`,
    /// unless the backoff or the cap holds it back. It waits for the outcome.
    pub(super) async fn check_refresh(self: &Arc<Self>) {
        {
            let mut core = self.core.lock().await;
            let BrokerState::SignedIn { family, .. } = &core.state else { return };
            let wanted = match family.refreshing {
                Refreshing::Stopped => true,
                Refreshing::No => family.access(OffsetDateTime::now_utc()).is_none(),
                _ => false,
            };
            if wanted && let Start::HeldBack = self.start_refresh(&mut core, Trigger::Check) {
                core.held_back = true;
                self.publish(&core);
            }
        }
        self.until_settled(Instant::now() + 2 * super::pinned::TOKEN_TIMEOUT).await;
    }

    /// Waits until no refresh is `Running`, or the deadline.
    pub(super) async fn until_settled(&self, deadline: Instant) {
        loop {
            let notified = self.settled.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let running = matches!(&self.core.lock().await.state, BrokerState::SignedIn { family, .. } if matches!(family.refreshing, Refreshing::Running { .. }));
            if !running || tokio::time::timeout_at(deadline, notified).await.is_err() {
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::rig::*;
    use rusqlite::types::Value::{Blob, Integer};
    use std::sync::Arc;
    use tokio::sync::Semaphore;

    #[tokio::test]
    async fn a_stale_generation_cannot_overwrite_a_newer_grant() {
        let r = signed_in(config(|_| {})).await;
        r.drop_access(None).await;
        let gate = Arc::new(Semaphore::new(0));
        r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Hold(gate.clone())));
        tokio::join!(r.broker.check(), async {
            r.until("the refresh request", |r| r.fake.refreshes().len() == 1).await;
            r.overwrite("eyJnewer.fake", 5);
            gate.add_permits(1);
        });
        assert_eq!(r.fake.refresh_tokens().len(), 2, "the refresh was answered");
        assert_eq!((r.column("refresh"), r.column("generation")), (Blob(b"eyJnewer.fake".to_vec()), Integer(5)), "the newer grant stays");
        assert_eq!(r.refreshing().await, "unsaved", "the answer is held in memory, unused");
    }

    #[tokio::test]
    async fn a_refresh_answer_that_arrives_after_sign_out_stopped_waiting_is_revoked_by_the_refresh_task_and_stored_nowhere() {
        let r = signed_in_with(config(|_| {}), |_| {}, std::time::Duration::from_millis(300)).await;
        let old = r.fake.refresh_tokens()[0].clone();
        r.drop_access(None).await;
        let gate = Arc::new(Semaphore::new(0));
        r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Late(gate.clone())));
        let revoked = |r: &Rig| r.fake.seen("/oauth/revoke").iter().map(|s| s.params["token"].clone()).collect::<Vec<_>>();
        let ((), signed_out) = tokio::join!(async { r.broker.check().await; }, async {
            r.until("the refresh request", |r| r.fake.refreshes().len() == 1).await;
            r.sign_out().await
        });
        assert_eq!(signed_out.err(), Some(crate::logins::SignOutError::RevokeFailed), "it stopped waiting: unproven");
        assert_eq!((revoked(&r), r.column("refresh")), (vec![old.clone()], rusqlite::types::Value::Null));
        gate.add_permits(1);
        r.until("the late answer's revocation", |r| r.fake.seen("/oauth/revoke").len() == 2).await;
        let new = r.fake.refresh_tokens()[1].clone();
        assert_eq!(revoked(&r), [old, new.clone()], "the refresh task revoked the late answer");
        let stored: Vec<std::path::PathBuf> = std::fs::read_dir(r.dir.path()).unwrap().flatten().map(|e| e.path()).collect();
        assert!(stored.iter().all(|f| !std::fs::read(f).unwrap_or_default().windows(new.len()).any(|w| w == new.as_bytes())), "stored nowhere");
        assert_eq!(r.broker.login_state(), alethio_protocol::LoginState::SignedOut);
    }
}
