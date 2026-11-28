//! Login state and commands (M5.2 §1.6), the one owner of login state on the node. The CLI,
//! the setup window and the phone all call the functions here.

pub mod chatgpt;
pub mod claude;

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use alethio_protocol::login_policy::login_policy;
use alethio_protocol::{HarnessInfo, HarnessState, LoginAction, LoginDetail, LoginFailure, LoginOffer, LoginProvider, LoginRefusal, LoginState, SetLoginOutcome};
use futures::Stream;
use futures::future::BoxFuture;
use serde::Serialize;
use tokio::sync::{Mutex, MutexGuard, OwnedMutexGuard, watch};

use crate::auth::EffectivePairs;
use crate::gateway::plan::PlanConfig;
use crate::process::sandbox::{Sandbox, SandboxHealth};
use chatgpt::{ChatgptBroker, GrantPresence, PlanModel, StorageKind};
use claude::ClaudeLogin;

/// The `settings` key of the `LoginsOff` list: a JSON array of providers.
pub const LOGINS_OFF: &str = "logins_off";

/// How often a waiting sign-in attempt rereads the off list and the self-test's result.
const CANCEL_POLL: Duration = Duration::from_millis(250);

pub struct Logins {
    chatgpt: Arc<ChatgptBroker>,
    claude: Arc<ClaudeLogin>,
    gate: Arc<Mutex<()>>,
    sandbox: Sandboxing,
    db: PathBuf,
    off: watch::Sender<OffList>,
    sessions: OnceLock<Weak<dyn LoginSessions>>,
    plan: &'static PlanConfig,
    offers: watch::Sender<Vec<LoginOffer>>,
}

/// What the node has for a sandbox (§1.9).
#[derive(Clone)]
pub enum Sandboxing {
    /// None on this OS (Linux in M5.2): every login offer reads `no_sandbox`.
    Absent,
    /// The node's sandbox, or why it could not be built, which reads as a failed self-test.
    Present(Result<Arc<Sandbox>, String>),
}

impl Sandboxing {
    fn failed(&self) -> bool {
        match self {
            Sandboxing::Absent => false,
            Sandboxing::Present(Ok(s)) => matches!(s.health(), SandboxHealth::Failed(_)),
            Sandboxing::Present(Err(_)) => true,
        }
    }
}

/// The `LoginsOff` list (§1.2). `Unreadable` fails closed: `any_on` is true and the offers read
/// `unavailable` until the control plane sends a list.
#[derive(Clone, Debug, PartialEq, Eq)]
enum OffList {
    Read(Vec<LoginProvider>),
    Unreadable,
}

/// What `Logins` needs of the supervisor. `Supervisor` implements it; tests pass a stub.
pub trait LoginSessions: Send + Sync {
    fn unsandboxed_live(&self) -> u32;
    fn stop_login_sessions(&self, p: LoginProvider, why: LoginFailure) -> BoxFuture<'_, u32>;
    /// Closes the live sessions launched without the profile, and answers how many.
    fn stop_unsandboxed(&self) -> BoxFuture<'_, u32>;
}

impl LoginSessions for crate::supervisor::Supervisor {
    fn unsandboxed_live(&self) -> u32 {
        crate::supervisor::Supervisor::unsandboxed_live(self)
    }

    fn stop_login_sessions(&self, p: LoginProvider, why: LoginFailure) -> BoxFuture<'_, u32> {
        Box::pin(crate::supervisor::Supervisor::stop_login_sessions(self, p, why))
    }

    fn stop_unsandboxed(&self) -> BoxFuture<'_, u32> {
        Box::pin(crate::supervisor::Supervisor::stop_unsandboxed(self))
    }
}

/// What the recheck timer does for an `unavailable` offer (§1.3). A `Locked` key or a stopped
/// refresh waits for a person's Check instead.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Recheck {
    /// The last models fetch failed or listed nothing: fetch again.
    Models,
    /// A Check the broker's backoff held back: run it again.
    Check,
}

fn recheck_for(state: LoginState, detail: Option<LoginDetail>) -> Option<Recheck> {
    match (state, detail) {
        (LoginState::Unavailable, None) => Some(Recheck::Models),
        (LoginState::Unavailable, Some(LoginDetail::Backoff)) => Some(Recheck::Check),
        _ => None,
    }
}

/// The plan-session stop that an edge into this broker state makes (§1.6).
fn stop_for(state: LoginState) -> Option<LoginFailure> {
    match state {
        LoginState::Expired => Some(LoginFailure::Expired),
        LoginState::NotEligible => Some(LoginFailure::NotEligible),
        _ => None,
    }
}

/// Puts each offer on every installed harness that `LOGIN_PAIRS ∩ policy` pairs with its
/// provider. A provider in the off list has no offer to put.
pub fn put_offers(offers: &[LoginOffer], harnesses: &mut [HarnessInfo]) {
    let pairs = EffectivePairs::new(&[]);
    for h in harnesses {
        h.logins = match h.state {
            HarnessState::NotInstalled => vec![],
            _ => offers.iter().filter(|o| pairs.allows(o.provider, &h.id)).cloned().collect(),
        };
    }
}

pub struct Consent {
    pub background_use: bool,
}

/// One JSON line of `logins chatgpt sign-in`. `revoke_failed`: a grant received but not
/// committed could not be revoked. Nothing is stored either way.
#[derive(Debug, Serialize)]
#[serde(tag = "step", rename_all = "snake_case")]
pub enum SignInStep {
    OpenBrowser { url: String },
    Done,
    Failed { why: SignInError, revoke_failed: bool },
}

/// The phone's `SetLogin` `sign_out` is `default()`. `without_revoking` is "Sign out anyway":
/// node-local, it acts only from `Locked { gone: false }` and is ignored in every other state.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(default)]
pub struct SignOutOpts {
    pub forget_registration: bool,
    pub without_revoking: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SignInError {
    Timeout,
    Cancelled,
    StateMismatch,
    Denied,
    IdTokenInvalid,
    OtherAccount,
    PortBusy,
    /// A refusal found at the commit, or one that cancelled the waiting attempt.
    Refused(LoginRefusal),
    Exchange { code: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignOutError {
    Busy,
    Locked,
    RevokeFailed,
}

/// What `SetLoginResult` and the admin sign-out route report: a failed revocation still
/// deleted the grant, so it is `ok`.
pub fn sign_out_outcome(r: Result<(), SignOutError>) -> SetLoginOutcome {
    match r {
        Ok(()) => SetLoginOutcome::Ok { revoke_failed: false },
        Err(SignOutError::RevokeFailed) => SetLoginOutcome::Ok { revoke_failed: true },
        Err(SignOutError::Locked) => SetLoginOutcome::Refused { why: LoginRefusal::Locked },
        Err(SignOutError::Busy) => SetLoginOutcome::Refused { why: LoginRefusal::Busy },
    }
}

/// Holds `launch_gate`. Lock order: this gate, then the broker's state mutex, then the store.
pub struct LaunchGuard<'a>(pub MutexGuard<'a, ()>);

/// What `SignInAdmission::admit` returns: it holds the gate until dropped.
pub struct AdmitGuard(pub OwnedMutexGuard<()>);

/// How the broker's sign-in reaches L's state without owning it. `Logins` implements it; B's
/// tests use the recording stub in `tests/common`.
pub trait SignInAdmission: Send + Sync {
    /// Takes `launch_gate` and runs the sign-in refusal list. The broker calls it before the URL
    /// goes out and again at the commit, and takes its own mutex only after it.
    fn admit(&self) -> BoxFuture<'_, Result<AdmitGuard, LoginRefusal>>;
    /// Resolves with the refusal when a `LoginsOff` naming `openai` or a failed self-test
    /// should end a waiting attempt.
    fn cancelled(&self) -> BoxFuture<'static, LoginRefusal>;
}

/// `logins status --json` (§1.6). `storage` is the grant's: `plain`, `wrapped`, `none`, or
/// `unreadable` when the login row cannot be read.
#[derive(Debug, Serialize)]
pub struct LoginsStatus {
    pub storage: &'static str,
    pub any_on: bool,
    pub logins: Vec<LoginStatus>,
}

#[derive(Debug, Serialize)]
pub struct LoginStatus {
    pub provider: LoginProvider,
    pub state: LoginState,
    /// In the `LoginsOff` list: no offer, while the grant and Sign out stay.
    pub off: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<LoginDetail>,
    pub sign_out_offered: bool,
    pub unsandboxed_live: u32,
}

fn read_off(db: &Path) -> OffList {
    let text = crate::outbox::open_db(db).and_then(|c| crate::outbox::read_setting(&c, LOGINS_OFF));
    match text {
        Ok(None) => OffList::Read(vec![]),
        Ok(Some(t)) => serde_json::from_str(&t).map(OffList::Read).unwrap_or(OffList::Unreadable),
        Err(_) => OffList::Unreadable,
    }
}

/// The refusals that stand while an attempt waits: the policy, the off list and the sandbox.
fn standing(sandbox: &Sandboxing, off: &OffList) -> Result<(), LoginRefusal> {
    standing_for(LoginProvider::Openai, sandbox, off)
}

fn standing_for(p: LoginProvider, sandbox: &Sandboxing, off: &OffList) -> Result<(), LoginRefusal> {
    if matches!(sandbox, Sandboxing::Absent) {
        return Err(LoginRefusal::NoSandbox);
    }
    if !login_policy().providers.contains_key(&p) {
        return Err(LoginRefusal::ForbiddenByPolicy);
    }
    match off {
        OffList::Read(l) if l.contains(&p) => return Err(LoginRefusal::ForbiddenByPolicy),
        OffList::Unreadable => return Err(LoginRefusal::Unavailable),
        OffList::Read(_) => {}
    }
    if sandbox.failed() {
        return Err(LoginRefusal::SandboxFailed);
    }
    Ok(())
}

pub fn refusal_name(why: LoginRefusal) -> String {
    name(why)
}

/// The wire name of a unit enum value: `signed_out`, `openai`.
fn name(v: impl Serialize) -> String {
    serde_json::to_value(v).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default()
}

impl Logins {
    /// Reads the off list from `node.sqlite` at `db`; an unreadable one fails closed.
    pub fn new(chatgpt: Arc<ChatgptBroker>, claude: Arc<ClaudeLogin>, sandbox: Sandboxing, db: &Path, plan: &'static PlanConfig) -> Arc<Self> {
        let off = read_off(db);
        if off == OffList::Unreadable {
            eprintln!("logins: the off list cannot be read; every launch takes the profile until the control plane sends one");
        }
        let logins = Self { chatgpt, claude, gate: Arc::default(), sandbox, db: db.to_path_buf(), off: watch::channel(off).0, sessions: OnceLock::new(), plan, offers: watch::channel(vec![]).0 };
        logins.publish();
        Arc::new(logins)
    }

    /// The supervisor, once it exists. Until then a sign-in is refused `unavailable`. Starts the
    /// task that follows the broker: the offers, the stops on an expiry and the recheck timer.
    pub fn attach(self: &Arc<Self>, sessions: Weak<dyn LoginSessions>) {
        if self.sessions.set(sessions).is_ok() {
            tokio::spawn(follow(Arc::downgrade(self), self.chatgpt.changes(), self.off.subscribe()));
            tokio::spawn(follow_claude(Arc::downgrade(self), self.claude.changes()));
            tokio::spawn(recheck_claude(Arc::downgrade(&self.claude)));
        }
    }

    fn sessions(&self) -> Option<Arc<dyn LoginSessions>> {
        self.sessions.get().and_then(Weak::upgrade)
    }

    /// §1.3's order: `no_sandbox`, then an off list that cannot be read, then `sandbox_failed`,
    /// then the broker. A provider in the off list has no offer (`offer`).
    pub fn state(&self, p: LoginProvider) -> LoginState {
        if matches!(self.sandbox, Sandboxing::Absent) {
            return LoginState::NoSandbox;
        }
        if *self.off.borrow() == OffList::Unreadable {
            return LoginState::Unavailable;
        }
        if self.sandbox.failed() {
            return LoginState::SandboxFailed;
        }
        match p {
            LoginProvider::Openai => self.chatgpt.login_state(),
            LoginProvider::Anthropic => self.claude.state(),
        }
    }

    /// The offer's state, or none while the provider is in the off list.
    pub fn offer(&self, p: LoginProvider) -> Option<LoginState> {
        (matches!(self.sandbox, Sandboxing::Absent) || !self.is_off(p)).then(|| self.state(p))
    }

    /// Each provider's offer (§1.3), none for one in the off list. A login signed in with no model
    /// is offered `unavailable`, so `models` is non-empty exactly when the state is `signed_in`.
    pub fn offers(&self) -> Vec<LoginOffer> {
        login_policy()
            .providers
            .keys()
            // A node with no `claude` has no Claude login to offer.
            .filter(|&&p| p != LoginProvider::Anthropic || self.claude.installed())
            .filter_map(|&p| {
                let state = self.offer(p)?;
                let models: Vec<String> = match state {
                    LoginState::SignedIn => self.models(p).into_iter().map(|m| m.slug).collect(),
                    _ => vec![],
                };
                let state = if models.is_empty() && state == LoginState::SignedIn { LoginState::Unavailable } else { state };
                Some(LoginOffer { provider: p, state, models })
            })
            .collect()
    }

    /// The offers, current now and again on every change, for `hello` and `capabilities`.
    pub fn offer_changes(&self) -> watch::Receiver<Vec<LoginOffer>> {
        self.publish();
        self.offers.subscribe()
    }

    fn publish(&self) {
        let now = self.offers();
        self.offers.send_if_modified(|o| {
            let changed = *o != now;
            if changed {
                *o = now;
            }
            changed
        });
    }

    /// The models fetch a `hello` makes once it is sent from the state already held (§1.3).
    pub async fn fetch_models(&self, p: LoginProvider) {
        match p {
            LoginProvider::Openai => {
                let _ = self.chatgpt.refresh_models().await;
            }
            LoginProvider::Anthropic => {
                self.claude.check().await;
            }
        }
        self.publish();
    }

    fn recheck(&self) -> Option<Recheck> {
        if *self.off.borrow() == OffList::Unreadable || self.is_off(LoginProvider::Openai) {
            return None;
        }
        recheck_for(self.state(LoginProvider::Openai), self.chatgpt.detail())
    }

    /// The broker's cached models for `p`; empty until its models fetch lands.
    pub fn models(&self, p: LoginProvider) -> Vec<PlanModel> {
        match p {
            LoginProvider::Openai => self.chatgpt.models(),
            LoginProvider::Anthropic => self.claude.models(),
        }
    }

    /// Whether `p` is in the off list, whatever the sandbox state.
    pub fn is_off(&self, p: LoginProvider) -> bool {
        matches!(&*self.off.borrow(), OffList::Read(l) if l.contains(&p))
    }

    /// Decides the profile for every launch. Fails closed: an off list that cannot be read, or a
    /// login row the broker cannot read or has not read yet, counts as on.
    pub fn any_on(&self) -> bool {
        self.chatgpt.on() || *self.off.borrow() == OffList::Unreadable
    }

    /// One lock for a launch's "read any_on, choose the profile, register as live", the start of
    /// a sign-in attempt, the grant's commit and sign-out's flip. Never held across a network
    /// call, a child process or a Keychain call.
    pub async fn launch_gate(&self) -> LaunchGuard<'_> {
        LaunchGuard(self.gate.lock().await)
    }

    /// The sign-in refusal list (§1.6), without the gate.
    fn refusal(&self) -> Result<(), LoginRefusal> {
        standing(&self.sandbox, &self.off.borrow())?;
        match self.sessions() {
            None => Err(LoginRefusal::Unavailable),
            Some(s) if s.unsandboxed_live() > 0 => Err(LoginRefusal::UnsandboxedSessionsLive),
            Some(_) => Ok(()),
        }
    }

    pub async fn chatgpt_sign_in(self: &Arc<Self>, c: Consent) -> Result<impl Stream<Item = SignInStep> + use<'_>, LoginRefusal> {
        let r = match self.refusal() {
            Ok(()) => self.chatgpt.sign_in(c, self.clone()).await,
            Err(why) => Err(why),
        };
        if let Err(why) = &r {
            eprintln!("logins: chatgpt sign-in refused {}", refusal_name(*why));
        }
        r
    }

    /// Opens Terminal on the user's own `claude auth login` (docs/CLAUDE-PLAN-LOGIN.md §7.3).
    /// Alethio receives nothing from it; the node rereads Claude Code's status until it reads
    /// signed in.
    pub async fn claude_sign_in(&self) -> Result<(), LoginRefusal> {
        let standing = standing_for(LoginProvider::Anthropic, &self.sandbox, &self.off.borrow());
        let r = match standing {
            Ok(()) => self.claude.sign_in().await,
            Err(why) => Err(why),
        };
        if let Err(why) = &r {
            eprintln!("logins: claude sign-in refused {}", refusal_name(*why));
        }
        self.publish();
        r
    }

    /// The user's own `claude auth logout`, then every live Claude-plan session stopped.
    pub async fn claude_sign_out(&self) -> SetLoginOutcome {
        let r = self.claude.sign_out().await;
        if let Some(s) = self.sessions() {
            let n = s.stop_login_sessions(LoginProvider::Anthropic, LoginFailure::SignedOut).await;
            eprintln!("logins: claude signed out; stopped {n} plan session(s)");
        }
        self.publish();
        match r {
            Ok(()) => SetLoginOutcome::Ok { revoke_failed: false },
            Err(why) => SetLoginOutcome::Refused { why },
        }
    }

    pub async fn chatgpt_cancel(&self) {
        self.chatgpt.cancel().await;
    }

    /// §1.6's order: the flip under `launch_gate`, the gate released, the plan sessions stopped,
    /// then the revocation and the deletion.
    pub async fn chatgpt_sign_out(&self, o: SignOutOpts) -> Result<(), SignOutError> {
        let ticket = {
            let gate = self.launch_gate().await;
            self.chatgpt.begin_sign_out(o, &gate).await?
        };
        if let Some(s) = self.sessions() {
            s.stop_login_sessions(LoginProvider::Openai, LoginFailure::SignedOut).await;
        }
        let r = self.chatgpt.finish_sign_out(ticket).await;
        if r == Err(SignOutError::RevokeFailed) {
            eprintln!("logins: chatgpt signed out, its revocation failed or is unproven");
        }
        r
    }

    /// Reruns a failed self-test (a pass only lifts `sandbox_failed`), then the broker's check.
    pub async fn check(&self, p: LoginProvider) -> LoginState {
        if let Sandboxing::Present(Ok(s)) = &self.sandbox
            && let SandboxHealth::Failed(_) = s.health()
        {
            match s.self_test().await {
                SandboxHealth::Ok => eprintln!("logins: sandbox self-test ok at check"),
                SandboxHealth::Failed(why) => eprintln!("logins: sandbox self-test failed at check: {why}"),
            }
        }
        match p {
            LoginProvider::Openai => drop(self.chatgpt.check().await),
            LoginProvider::Anthropic => drop(self.claude.check().await),
        };
        self.publish();
        self.state(p)
    }

    /// Stops the sessions that block a sign-in (§4 "Stop them"), and answers how many.
    pub async fn stop_unsandboxed(&self) -> u32 {
        let n = match self.sessions() {
            Some(s) => s.stop_unsandboxed().await,
            None => 0,
        };
        eprintln!("logins: stopped {n} unsandboxed session(s)");
        n
    }

    /// `CpToNode::SetLogin`: the same functions the CLI calls. The phone never signs out anyway.
    pub async fn set_login(&self, p: LoginProvider, action: LoginAction) -> SetLoginOutcome {
        match (p, action) {
            (LoginProvider::Openai, LoginAction::SignOut) => sign_out_outcome(self.chatgpt_sign_out(SignOutOpts::default()).await),
            (LoginProvider::Anthropic, LoginAction::SignOut) => self.claude_sign_out().await,
            (_, LoginAction::Check) => {
                self.check(p).await;
                SetLoginOutcome::Ok { revoke_failed: false }
            }
        }
    }

    /// `CpToNode::LoginsOff`: replaces the list, kept in `settings` across restarts. A list that
    /// cannot be stored still applies until the node stops. Each provider it names loses its
    /// offers and its live sessions (`login: off`). The stops take `launch_gate` once first, so
    /// a launch that passed its check before the flip is registered by then and stopped too.
    pub fn set_off(&self, providers: Vec<LoginProvider>) {
        let text = serde_json::to_string(&providers).expect("providers serialize");
        if crate::outbox::open_db(&self.db).and_then(|c| crate::outbox::write_setting(&c, LOGINS_OFF, &text)).is_err() {
            eprintln!("logins: the off list could not be stored");
        }
        self.off.send_replace(OffList::Read(providers.clone()));
        self.publish();
        if let (Some(s), false) = (self.sessions(), providers.is_empty()) {
            let gate = self.gate.clone();
            tokio::spawn(async move {
                drop(gate.lock().await);
                for p in providers {
                    let n = s.stop_login_sessions(p, LoginFailure::Off).await;
                    eprintln!("logins: {} is off; stopped {n} session(s)", name(p));
                }
            });
        }
    }

    pub fn status(&self) -> LoginsStatus {
        let storage = match self.chatgpt.grant() {
            GrantPresence::None => "none",
            GrantPresence::Stored(StorageKind::Plain) => "plain",
            GrantPresence::Stored(StorageKind::Wrapped) => "wrapped",
            GrantPresence::Unreadable => "unreadable",
        };
        let p = LoginProvider::Openai;
        let login = LoginStatus {
            provider: p,
            state: self.state(p),
            off: self.is_off(p),
            detail: self.chatgpt.detail(),
            sign_out_offered: self.chatgpt.sign_out_offered(),
            unsandboxed_live: self.sessions().map_or(0, |s| s.unsandboxed_live()),
        };
        let c = LoginProvider::Anthropic;
        let claude = LoginStatus {
            provider: c,
            state: self.state(c),
            off: self.is_off(c),
            detail: None,
            sign_out_offered: self.claude.installed() && self.claude.state() != LoginState::SignedOut,
            unsandboxed_live: self.sessions().map_or(0, |s| s.unsandboxed_live()),
        };
        let logins = [login, claude].into_iter().filter(|l| login_policy().providers.contains_key(&l.provider)).collect();
        LoginsStatus { storage, any_on: self.any_on(), logins }
    }
}

/// Follows the broker and the off list for one `Logins`. It republishes the offers, stops every
/// plan session on an edge into `expired` or `not_eligible`, and runs the recheck timer while
/// the offer reads `unavailable` for a reason a recheck can cure, doubling the interval each
/// time up to `unavailable_recheck_max_s`. It ends with its `Logins`.
async fn follow(me: Weak<Logins>, mut broker: watch::Receiver<LoginState>, mut off: watch::Receiver<OffList>) {
    let Some(plan) = me.upgrade().map(|l| l.plan) else { return };
    let (first, max) = (Duration::from_secs(plan.unavailable_recheck_s), Duration::from_secs(plan.unavailable_recheck_max_s));
    let mut last = *broker.borrow_and_update();
    let (mut every, mut due) = (first, None);
    loop {
        {
            let Some(l) = me.upgrade() else { return };
            l.publish();
            match l.recheck() {
                Some(_) => {
                    due.get_or_insert_with(|| tokio::time::Instant::now() + every);
                }
                None => (every, due) = (first, None),
            }
        }
        let wake = async {
            match due {
                Some(t) => tokio::time::sleep_until(t).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            r = broker.changed() => {
                if r.is_err() {
                    return;
                }
                let now = *broker.borrow_and_update();
                if let (true, Some(why), Some(l)) = (now != last, stop_for(now), me.upgrade())
                    && let Some(s) = l.sessions()
                {
                    let n = s.stop_login_sessions(LoginProvider::Openai, why).await;
                    eprintln!("logins: chatgpt became {}; stopped {n} plan session(s)", name(now));
                }
                last = now;
            }
            r = off.changed() => {
                if r.is_err() {
                    return;
                }
                off.borrow_and_update();
            }
            () = wake => {
                due = None;
                let Some(l) = me.upgrade() else { return };
                match l.recheck() {
                    Some(Recheck::Models) => drop(l.chatgpt.refresh_models().await),
                    Some(Recheck::Check) => drop(l.chatgpt.check().await),
                    None => {}
                }
                every = (every * 2).min(max);
                eprintln!("logins: rechecked the chatgpt offer; the next recheck waits {} s", every.as_secs());
            }
        }
    }
}

/// How often the node rereads Claude Code's status on its own, for a sign-in or sign-out the user
/// made in their own terminal.
const CLAUDE_RECHECK: Duration = Duration::from_secs(120);

async fn recheck_claude(me: Weak<ClaudeLogin>) {
    loop {
        match me.upgrade() {
            Some(c) if c.installed() => drop(c.check().await),
            Some(_) | None => return,
        }
        tokio::time::sleep(CLAUDE_RECHECK).await;
    }
}

/// Follows the Claude login for one `Logins`: republishes the offers on every change, and stops
/// the live Claude-plan sessions when it reads signed out or not eligible (a sign-out in Terminal,
/// a plan that no longer pays). An `unavailable` read, a slow or failed `claude auth status`,
/// stops nothing. It ends with its `Logins`.
/// The stop a change of the Claude login makes: only into signed out or not eligible.
fn claude_stop_for(last: LoginState, now: LoginState) -> Option<LoginFailure> {
    if last == now {
        return None;
    }
    match now {
        LoginState::SignedOut => Some(LoginFailure::SignedOut),
        LoginState::NotEligible => Some(LoginFailure::NotEligible),
        _ => None,
    }
}

#[cfg(test)]
mod claude_follow {
    use super::*;

    #[test]
    fn a_failed_status_read_stops_no_claude_session_and_a_sign_out_does() {
        assert_eq!(claude_stop_for(LoginState::SignedIn, LoginState::Unavailable), None, "a slow or failed claude auth status");
        assert_eq!(claude_stop_for(LoginState::SignedIn, LoginState::SignedOut), Some(LoginFailure::SignedOut));
        assert_eq!(claude_stop_for(LoginState::Unavailable, LoginState::SignedOut), Some(LoginFailure::SignedOut));
        assert_eq!(claude_stop_for(LoginState::SignedIn, LoginState::NotEligible), Some(LoginFailure::NotEligible));
        assert_eq!(claude_stop_for(LoginState::SignedOut, LoginState::SignedOut), None);
        assert_eq!(claude_stop_for(LoginState::Unavailable, LoginState::SignedIn), None);
    }
}

async fn follow_claude(me: Weak<Logins>, mut claude: watch::Receiver<LoginState>) {
    let mut last = *claude.borrow_and_update();
    while claude.changed().await.is_ok() {
        let now = *claude.borrow_and_update();
        let Some(l) = me.upgrade() else { return };
        l.publish();
        if let (Some(why), Some(s)) = (claude_stop_for(last, now), l.sessions()) {
            let n = s.stop_login_sessions(LoginProvider::Anthropic, why).await;
            eprintln!("logins: claude became {}; stopped {n} plan session(s)", name(now));
        }
        last = now;
    }
}

impl SignInAdmission for Logins {
    fn admit(&self) -> BoxFuture<'_, Result<AdmitGuard, LoginRefusal>> {
        Box::pin(async move {
            let held = self.gate.clone().lock_owned().await;
            self.refusal().map(|()| AdmitGuard(held))
        })
    }

    fn cancelled(&self) -> BoxFuture<'static, LoginRefusal> {
        let (sandbox, off) = (self.sandbox.clone(), self.off.subscribe());
        Box::pin(async move {
            loop {
                if let Err(why) = standing(&sandbox, &off.borrow()) {
                    return why;
                }
                tokio::time::sleep(CANCEL_POLL).await;
            }
        })
    }
}
