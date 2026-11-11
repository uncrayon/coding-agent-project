//! Login state and commands (M5.2 §1.6), the one owner of login state on the node. This U0-S
//! stub has the signatures S and B code against. L1a builds it.

pub mod chatgpt;

use std::sync::Arc;

use alethio_protocol::{LoginProvider, LoginRefusal, LoginState};
use futures::future::BoxFuture;
use tokio::sync::{Mutex, MutexGuard, OwnedMutexGuard};

use chatgpt::ChatgptBroker;

pub struct Logins {
    chatgpt: Arc<ChatgptBroker>,
    gate: Arc<Mutex<()>>,
}

pub struct Consent {
    pub background_use: bool,
}

/// `revoke_failed`: a grant received but not committed could not be revoked. Nothing is stored
/// either way.
pub enum SignInStep {
    OpenBrowser { url: String },
    Done,
    Failed { why: SignInError, revoke_failed: bool },
}

/// The phone's `SetLogin` `sign_out` is `default()`. `without_revoking` is "Sign out anyway":
/// node-local, it acts only from `Locked { gone: false }` and is ignored in every other state.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SignOutOpts {
    pub forget_registration: bool,
    pub without_revoking: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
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

impl Logins {
    pub fn new(chatgpt: Arc<ChatgptBroker>) -> Self {
        Self { chatgpt, gate: Arc::default() }
    }

    pub async fn state(&self, p: LoginProvider) -> LoginState {
        match p {
            LoginProvider::Openai => self.chatgpt.login_state(),
        }
    }

    /// Decides the profile for every launch. Fails closed once L1a reads the off list and the
    /// login row.
    pub fn any_on(&self) -> bool {
        self.chatgpt.on()
    }

    /// One lock for a launch's "read any_on, choose the profile, register as live", the start of
    /// a sign-in attempt, the grant's commit and sign-out's flip. Never held across a network
    /// call, a child process or a Keychain call.
    pub async fn launch_gate(&self) -> LaunchGuard<'_> {
        LaunchGuard(self.gate.lock().await)
    }

    /// Re-runs the sandbox self-test when it failed, then `ChatgptBroker::check`, then the offers.
    pub async fn check(&self, p: LoginProvider) -> LoginState {
        match p {
            LoginProvider::Openai => self.chatgpt.check().await,
        }
    }
}
