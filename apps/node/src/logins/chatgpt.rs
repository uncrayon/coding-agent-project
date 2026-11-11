//! The ChatGPT broker (M5.2 §1.7), the one holder and refresher of the node's ChatGPT grant.
//! In this U0-S stub every pub item has its final signature, and the broker always reads
//! `signed_out` with no grant. B1a to B2b build it.

use std::path::PathBuf;
use std::sync::Arc;

use alethio_protocol::{LoginRefusal, LoginState};
use bytes::Bytes;
use futures::Stream;
use futures::future::AbortRegistration;
use tokio::sync::watch;

use super::{Consent, LaunchGuard, SignInAdmission, SignInStep, SignOutError, SignOutOpts};
use crate::gateway::plan::PlanConfig;
use crate::redact::Redactor;
use crate::test_hooks::TestOpenai;

/// Where the grant rests: the data dir that holds the broker's own SQLite file.
pub struct BrokerStore {
    pub dir: PathBuf,
}

/// The grant's wrapping key (§1.7 Storage): the Keychain item `Alethio node grant key` on macOS,
/// or a test fake. Blocking: the broker calls it on a blocking task under its own deadline.
pub trait KeyStore: Send + Sync {
    /// The 32-byte key, made and stored first when none exists and `create` is set.
    fn key(&self, create: bool) -> Result<[u8; 32], KeyError>;
}

pub enum KeyError {
    /// Cannot be read now: locked, access denied, or a prompt dismissed (`Locked { gone: false }`).
    Locked,
    /// The item is confirmed missing (`Locked { gone: true }`).
    Gone,
}

/// The login keychain. This U0-S stub reads no key.
pub struct Keychain;

impl KeyStore for Keychain {
    fn key(&self, _create: bool) -> Result<[u8; 32], KeyError> {
        Err(KeyError::Locked)
    }
}

/// What `begin_sign_out` hands `finish_sign_out`.
pub struct SignOutTicket {
    _private: (),
}

/// The request headers the plan route lets through to OpenAI (§1.8).
pub struct PlanHeaders(pub http::HeaderMap);

/// What the plan route may ask the broker to send. Only these two calls exist.
pub enum PlanCall {
    Responses { body: Bytes, headers: PlanHeaders },
    Models,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlanModel {
    pub slug: String,
    pub display_name: String,
    pub context_window: u64,
    pub max_output: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BrokerError {
    SignedOut,
    SigningOut,
    Expired,
    NotEligible,
    Unavailable,
}

/// Whether `chatgpt_login` holds a refresh token, for `logins status` and the state table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantPresence {
    None,
    Stored(StorageKind),
    Unreadable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StorageKind {
    Plain,
    Wrapped,
}

pub struct ChatgptBroker {
    state: watch::Sender<LoginState>,
}

impl ChatgptBroker {
    /// `test` is `TestHooks`' parsed `ALETHIO_TEST_OPENAI` and `--registration`, `None` in a
    /// release build. `keys` is the macOS Keychain or a test fake.
    pub fn new(store: BrokerStore, keys: Box<dyn KeyStore>, cfg: &'static PlanConfig, redactor: Arc<Redactor>, test: Option<TestOpenai>) -> Self {
        let _ = (store, keys, cfg, redactor, test);
        Self { state: watch::channel(LoginState::SignedOut).0 }
    }

    /// Boot (§1.6): loads the row, gives its token to the redactor, finishes a marked sign-out.
    pub async fn start(&self) -> GrantPresence {
        GrantPresence::None
    }

    pub fn grant(&self) -> GrantPresence {
        GrantPresence::None
    }

    /// Sync, like `login_state()`: the "on" column of §1.7's state table.
    pub fn on(&self) -> bool {
        false
    }

    /// Sync: reads a `watch` snapshot the state mutex publishes on every change.
    pub fn login_state(&self) -> LoginState {
        *self.state.borrow()
    }

    pub async fn sign_in(&self, c: Consent, admission: Arc<dyn SignInAdmission>) -> Result<impl Stream<Item = SignInStep>, LoginRefusal> {
        let _ = (c, admission);
        Err::<futures::stream::Empty<SignInStep>, _>(LoginRefusal::Unavailable)
    }

    pub async fn cancel(&self) {}

    /// Sign-out step 1 (§1.6), called with `launch_gate` held: the flip to `SigningOut` and the
    /// marker. No network call and no Keychain call. `Locked` and `Busy` are answered here.
    pub async fn begin_sign_out(&self, o: SignOutOpts, gate: &LaunchGuard<'_>) -> Result<SignOutTicket, SignOutError> {
        let _ = (o, gate);
        Ok(SignOutTicket { _private: () })
    }

    /// Steps 2 to 5 after the sessions stopped: abort streams, wait on a running refresh, revoke,
    /// delete. No gate held.
    pub async fn finish_sign_out(&self, t: SignOutTicket) -> Result<(), SignOutError> {
        let _ = t;
        Ok(())
    }

    /// A new value on every state change: `Logins` drives the offers and the stops from it.
    pub fn changes(&self) -> watch::Receiver<LoginState> {
        self.state.subscribe()
    }

    /// Retries a `Locked { gone: false }` key, then makes one refresh if no access token is held
    /// and one models fetch.
    pub async fn check(&self) -> LoginState {
        self.login_state()
    }

    /// The cached list; no upstream call.
    pub fn models(&self) -> Vec<PlanModel> {
        vec![]
    }

    /// One upstream `GET /v1/models` that replaces the cache.
    pub async fn refresh_models(&self) -> Result<(), BrokerError> {
        Err(BrokerError::SignedOut)
    }

    /// Adds the bearer and sends on the pinned client; the caller gets the upstream response,
    /// never a token.
    #[expect(dead_code, reason = "B2a's plan route is its caller")]
    pub(crate) async fn send(&self, call: PlanCall, abort: AbortRegistration) -> Result<reqwest::Response, BrokerError> {
        let _ = (call, abort);
        Err(BrokerError::SignedOut)
    }
}
