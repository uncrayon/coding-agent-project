//! Login state and commands (M5.2 §1.6), the one owner of login state on the node. The CLI,
//! the setup window and the phone all call the functions here.

pub mod chatgpt;

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use alethio_protocol::login_policy::login_policy;
use alethio_protocol::{LoginAction, LoginDetail, LoginFailure, LoginProvider, LoginRefusal, LoginState, SetLoginOutcome};
use futures::Stream;
use futures::future::BoxFuture;
use serde::Serialize;
use tokio::sync::{Mutex, MutexGuard, OwnedMutexGuard, watch};

use crate::process::sandbox::{Sandbox, SandboxHealth};
use chatgpt::{ChatgptBroker, GrantPresence, PlanModel, StorageKind};

/// The `settings` key of the `LoginsOff` list: a JSON array of providers.
pub const LOGINS_OFF: &str = "logins_off";

/// How often a waiting sign-in attempt rereads the off list and the self-test's result.
const CANCEL_POLL: Duration = Duration::from_millis(250);

pub struct Logins {
    chatgpt: Arc<ChatgptBroker>,
    gate: Arc<Mutex<()>>,
    sandbox: Sandboxing,
    db: PathBuf,
    off: watch::Sender<OffList>,
    sessions: OnceLock<Weak<dyn LoginSessions>>,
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
}

impl LoginSessions for crate::supervisor::Supervisor {
    fn unsandboxed_live(&self) -> u32 {
        crate::supervisor::Supervisor::unsandboxed_live(self)
    }

    fn stop_login_sessions(&self, p: LoginProvider, why: LoginFailure) -> BoxFuture<'_, u32> {
        Box::pin(crate::supervisor::Supervisor::stop_login_sessions(self, p, why))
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
    if matches!(sandbox, Sandboxing::Absent) {
        return Err(LoginRefusal::NoSandbox);
    }
    if !login_policy().providers.contains_key(&LoginProvider::Openai) {
        return Err(LoginRefusal::ForbiddenByPolicy);
    }
    match off {
        OffList::Read(l) if l.contains(&LoginProvider::Openai) => return Err(LoginRefusal::ForbiddenByPolicy),
        OffList::Unreadable => return Err(LoginRefusal::Unavailable),
        OffList::Read(_) => {}
    }
    if sandbox.failed() {
        return Err(LoginRefusal::SandboxFailed);
    }
    Ok(())
}

pub fn refusal_name(why: LoginRefusal) -> String {
    serde_json::to_value(why).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default()
}

impl Logins {
    /// Reads the off list from `node.sqlite` at `db`; an unreadable one fails closed.
    pub fn new(chatgpt: Arc<ChatgptBroker>, sandbox: Sandboxing, db: &Path) -> Arc<Self> {
        let off = read_off(db);
        if off == OffList::Unreadable {
            eprintln!("logins: the off list cannot be read; every launch takes the profile until the control plane sends one");
        }
        Arc::new(Self { chatgpt, gate: Arc::default(), sandbox, db: db.to_path_buf(), off: watch::channel(off).0, sessions: OnceLock::new() })
    }

    /// The supervisor, once it exists. Until then a sign-in is refused `unavailable`.
    pub fn attach(&self, sessions: Weak<dyn LoginSessions>) {
        let _ = self.sessions.set(sessions);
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
        }
    }

    /// The offer's state, or none while the provider is in the off list.
    pub fn offer(&self, p: LoginProvider) -> Option<LoginState> {
        (matches!(self.sandbox, Sandboxing::Absent) || !self.is_off(p)).then(|| self.state(p))
    }

    /// The broker's cached models for `p`; empty until its models fetch lands.
    pub fn models(&self, p: LoginProvider) -> Vec<PlanModel> {
        match p {
            LoginProvider::Openai => self.chatgpt.models(),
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
            LoginProvider::Openai => self.chatgpt.check().await,
        };
        self.state(p)
    }

    /// `CpToNode::SetLogin`: the same functions the CLI calls. The phone never signs out anyway.
    pub async fn set_login(&self, p: LoginProvider, action: LoginAction) -> SetLoginOutcome {
        match (p, action) {
            (LoginProvider::Openai, LoginAction::SignOut) => sign_out_outcome(self.chatgpt_sign_out(SignOutOpts::default()).await),
            (_, LoginAction::Check) => {
                self.check(p).await;
                SetLoginOutcome::Ok { revoke_failed: false }
            }
        }
    }

    /// `CpToNode::LoginsOff`: replaces the list, kept in `settings` across restarts. A list that
    /// cannot be stored still applies until the node stops.
    pub fn set_off(&self, providers: Vec<LoginProvider>) {
        let text = serde_json::to_string(&providers).expect("providers serialize");
        if crate::outbox::open_db(&self.db).and_then(|c| crate::outbox::write_setting(&c, LOGINS_OFF, &text)).is_err() {
            eprintln!("logins: the off list could not be stored");
        }
        self.off.send_replace(OffList::Read(providers));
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
        LoginsStatus { storage, any_on: self.any_on(), logins: vec![login] }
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
