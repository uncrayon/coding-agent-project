//! The ChatGPT broker (M5.2 §1.7), the one holder and refresher of the node's ChatGPT grant.
//! B1a builds sign-in, B1b its storage, B1c the refresh, `send` and the models cache.

mod attempt;
mod idtoken;
mod keys;
mod pinned;
mod refresh;
mod send;

use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use alethio_protocol::{LoginDetail, LoginRefusal, LoginState};
use bytes::Bytes;
use futures::Stream;
use futures::channel::mpsc;
use futures::future::AbortRegistration;
use time::OffsetDateTime;
use tokio::net::TcpListener;
use tokio::sync::{Mutex, oneshot, watch};
use tokio::time::Instant;
use zeroize::Zeroize;

use super::{Consent, LaunchGuard, SignInAdmission, SignInError, SignInStep, SignOutError, SignOutOpts};
use crate::gateway::plan::{AccountBinding, PlanConfig, Reregistration};
use crate::redact::Redactor;
use crate::test_hooks::TestOpenai;
pub use keys::{KeyError, KeyStore, Keychain};
use pinned::{Endpoints, PinnedClient};
use refresh::{Limiter, Refreshing, RefreshResult};

/// Where the grant rests: the data dir that holds the broker's own SQLite file.
pub struct BrokerStore {
    pub dir: PathBuf,
}

/// What `begin_sign_out` hands `finish_sign_out`.
pub struct SignOutTicket(Finish);

enum Finish {
    /// Nothing was held to revoke; `begin_sign_out` already did all there was.
    Done,
    /// The grant was deleted without a revocation: Sign out anyway, or a key that is gone.
    Unrevoked,
    Revoke { forget: bool },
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

/// How the refresh token rests: `chatgpt-plan.json`'s `refresh_token_storage` for new grants,
/// and the `storage` column of a stored one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageKind {
    Plain,
    Wrapped,
}

/// Made and stored once per node at its first sign-in attempt, before the authorize URL goes
/// out, so a cancelled or failed first attempt and its retry share one host id. Kept across
/// sign-outs; a `reregister` replaces `host_id` only under `same_host_reregistration: refused`.
/// `account` is the bound account, set by the first grant.
pub struct HostIdentity {
    pub host_id: HostId,
    digest_key: [u8; 32],
    account: Option<AccountDigest>,
}

/// Not a credential. Exists only once a client id was issued.
pub struct Registration {
    pub client_id: IssuedClientId,
    pub issuer: Issuer,
}

/// Parses only `oaiapp_...`, so the registration placeholder cannot be saved.
#[derive(Clone, PartialEq, Eq)]
pub struct IssuedClientId(String);

/// `urn:uuid:<v4>`, never derived from an identity.
pub struct HostId(String);

/// The verified ID token's `iss`, which equals the pinned issuer.
pub struct Issuer(String);

/// HMAC-SHA256 of the verified ID token's `sub` under `HostIdentity`'s `digest_key`.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct AccountDigest([u8; 32]);

impl IssuedClientId {
    fn parse(s: &str) -> Option<Self> {
        let rest = s.strip_prefix("oaiapp_")?;
        (!rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')).then(|| Self(s.to_string()))
    }
}

impl HostIdentity {
    fn new(host_id: HostId) -> Self {
        Self { host_id, digest_key: attempt::random(), account: None }
    }

    fn digest(&self, sub: &str) -> AccountDigest {
        let tag = ring::hmac::sign(&ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &self.digest_key), sub.as_bytes());
        AccountDigest(tag.as_ref().try_into().expect("HMAC-SHA256 is 32 bytes"))
    }
}

/// No Debug, Display, Clone or Serialize; zeroized on drop.
struct Secret(Box<str>);

impl Secret {
    fn new(s: String) -> Self {
        Self(s.into_boxed_str())
    }

    fn expose(&self) -> &str {
        &self.0
    }

    /// A second owned copy, for a request that runs outside the state mutex.
    fn duplicate(&self) -> Self {
        Self::new(self.expose().to_string())
    }

    /// The `Authorization` value, marked sensitive so the HTTP stack keeps it out of its debug
    /// output and its header compression tables.
    fn bearer(&self) -> Option<http::HeaderValue> {
        let mut v = http::HeaderValue::try_from(format!("Bearer {}", self.expose())).ok()?;
        v.set_sensitive(true);
        Some(v)
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl zeroize::ZeroizeOnDrop for Secret {}

/// The broker's own token set. The access token lives only here, in memory.
struct TokenFamily {
    access: Option<Access>,
    refresh: Secret,
    generation: u64,
    scopes: Vec<String>,
    refreshing: Refreshing,
}

impl TokenFamily {
    fn stored(refresh: Secret, generation: u64, scopes: Vec<String>, refreshing: Refreshing) -> Self {
        Self { access: None, refresh, generation, scopes, refreshing }
    }

    /// The access token while it is still good.
    fn access(&self, now: OffsetDateTime) -> Option<&Access> {
        self.access.as_ref().filter(|a| a.expires_at > now)
    }
}

struct Access {
    token: Secret,
    expires_at: OffsetDateTime,
    earliest_refresh_at: Option<OffsetDateTime>,
}

/// One attempt in the state. Its PKCE verifier, `state` and `nonce` live in the attempt's task,
/// which ends its wait when this is dropped.
struct Attempt {
    id: u64,
    _stop: oneshot::Sender<()>,
}

enum BrokerState {
    /// Before `start` has read `login.sqlite`. Sign-in and sign-out are `busy`.
    Loading,
    /// `login.sqlite` or its row cannot be read or makes no sense. Nothing is sent from it.
    Unreadable,
    SignedOut { registration: Option<Registration> },
    /// `prior` is the whole state the attempt came from; a cancel, timeout or failure restores it.
    SigningIn { prior: Box<BrokerState>, attempt: Attempt },
    SignedIn { registration: Registration, family: TokenFamily },
    /// `send` refuses; sign-out is running and holds the token it must revoke, the result
    /// channel of a refresh that was `Running`, and `unproven` when a refresh outcome was unknown.
    SigningOut { registration: Registration, refresh: Secret, inflight: Option<oneshot::Receiver<RefreshResult>>, unproven: bool },
    /// Tokens cleared, registration kept. `reregister` after `invalid_client`.
    Expired { registration: Registration, reregister: bool },
    /// The refresh token is kept only to revoke it at sign-out.
    NotEligible { registration: Registration, refresh: Secret },
    /// A wrapped refresh token is stored but its key cannot be read now. `gone` only when the
    /// key item is confirmed missing or this build cannot read a wrapped row.
    Locked { registration: Registration, gone: bool },
}

impl BrokerState {
    fn login_state(&self) -> LoginState {
        match self {
            Self::SignedOut { .. } | Self::SigningOut { .. } => LoginState::SignedOut,
            Self::SigningIn { prior, .. } => prior.login_state(),
            Self::SignedIn { .. } => LoginState::SignedIn,
            Self::Expired { .. } => LoginState::Expired,
            Self::NotEligible { .. } => LoginState::NotEligible,
            Self::Loading | Self::Unreadable | Self::Locked { .. } => LoginState::Unavailable,
        }
    }

    fn refusal(&self) -> Result<(), LoginRefusal> {
        match self {
            Self::SignedOut { .. } | Self::Expired { .. } => Ok(()),
            Self::SignedIn { .. } | Self::NotEligible { .. } | Self::Locked { .. } | Self::Unreadable => Err(LoginRefusal::AlreadySignedIn),
            Self::Loading | Self::SigningIn { .. } | Self::SigningOut { .. } => Err(LoginRefusal::Busy),
        }
    }

    /// Why `send` sends nothing from this state.
    fn unsent(&self) -> BrokerError {
        match self {
            Self::SigningIn { prior, .. } => prior.unsent(),
            Self::SignedOut { .. } => BrokerError::SignedOut,
            Self::SigningOut { .. } => BrokerError::SigningOut,
            Self::Expired { .. } => BrokerError::Expired,
            Self::NotEligible { .. } => BrokerError::NotEligible,
            Self::SignedIn { .. } | Self::Loading | Self::Unreadable | Self::Locked { .. } => BrokerError::Unavailable,
        }
    }

    /// The saved client id a later sign-in reuses, or `None` when this sign-in registers.
    fn reused(&self) -> Option<IssuedClientId> {
        match self {
            Self::SignedOut { registration: Some(r) } | Self::Expired { registration: r, reregister: false } => Some(r.client_id.clone()),
            _ => None,
        }
    }

    fn registration(self) -> Option<Registration> {
        match self {
            Self::Loading | Self::Unreadable => None,
            Self::SignedOut { registration } => registration,
            Self::SigningIn { prior, .. } => prior.registration(),
            Self::SignedIn { registration, .. }
            | Self::SigningOut { registration, .. }
            | Self::Expired { registration, .. }
            | Self::NotEligible { registration, .. }
            | Self::Locked { registration, .. } => Some(registration),
        }
    }
}

/// §1.7's state table and the models cache: what every reader of the broker sees, published on
/// each change.
#[derive(Clone)]
struct View {
    on: bool,
    grant: GrantPresence,
    sign_out_offered: bool,
    detail: Option<LoginDetail>,
    models: Arc<Vec<PlanModel>>,
}

struct Core {
    state: BrokerState,
    /// Beside the state, not inside it: no state change replaces it.
    identity: Option<HostIdentity>,
    attempts: u64,
    /// The newest grant's generation. A new grant takes the next one, so the associated data
    /// of a wrapped grant never repeats.
    generation: u64,
    /// How the held grant rests.
    storage: StorageKind,
    /// The boot finished a marked sign-out whose revocation failed or was unproven; shown until
    /// the next sign-in.
    revoke_failed: bool,
    /// The backoff and the hourly cap, shared by `send`, `check` and the retry timers.
    limiter: Limiter,
    /// A Check found no attempt allowed; cleared by the next attempt.
    held_back: bool,
    refreshes: u64,
    /// The last models fetch's list; empty after a failure. It has no age limit.
    models: Vec<PlanModel>,
    /// The entries a fetch dropped and logged, so each is logged once.
    dropped: std::collections::HashSet<String>,
}

impl Core {
    /// §1.7's state table, with `SignedIn`'s three `unavailable` rows.
    fn login_state(&self) -> (LoginState, Option<LoginDetail>) {
        let shown = match &self.state {
            BrokerState::SigningIn { prior, .. } => prior,
            s => s,
        };
        match shown {
            BrokerState::SignedIn { .. } if self.held_back => (LoginState::Unavailable, Some(LoginDetail::Backoff)),
            BrokerState::SignedIn { family, .. } if matches!(family.refreshing, Refreshing::Stopped) && family.access(OffsetDateTime::now_utc()).is_none() => {
                (LoginState::Unavailable, Some(LoginDetail::RefreshStopped))
            }
            BrokerState::SignedIn { .. } if self.models.is_empty() => (LoginState::Unavailable, None),
            BrokerState::Locked { gone: false, .. } => (LoginState::Unavailable, Some(LoginDetail::Locked)),
            BrokerState::Locked { gone: true, .. } => (LoginState::Unavailable, Some(LoginDetail::KeyGone)),
            BrokerState::SignedOut { .. } if self.revoke_failed => (LoginState::SignedOut, Some(LoginDetail::RevokeFailed)),
            s => (s.login_state(), None),
        }
    }

    fn current(&self, id: u64) -> bool {
        matches!(&self.state, BrokerState::SigningIn { attempt, .. } if attempt.id == id)
    }

    /// Ends attempt `id` if it is still the current one, putting back what `then` makes of `prior`.
    fn end_attempt(&mut self, id: u64, then: impl FnOnce(BrokerState) -> BrokerState) -> bool {
        if !self.current(id) {
            return false;
        }
        let BrokerState::SigningIn { prior, .. } = std::mem::replace(&mut self.state, BrokerState::Loading) else {
            unreachable!("current() matched SigningIn")
        };
        self.state = then(*prior);
        true
    }

    fn view(&self) -> View {
        let shown = match &self.state {
            BrokerState::SigningIn { prior, .. } => prior,
            s => s,
        };
        let grant = match shown {
            BrokerState::SignedOut { .. } | BrokerState::Expired { .. } => GrantPresence::None,
            BrokerState::Loading | BrokerState::Unreadable => GrantPresence::Unreadable,
            _ => GrantPresence::Stored(self.storage),
        };
        View {
            on: !matches!(self.state, BrokerState::SignedOut { .. }),
            grant,
            sign_out_offered: !matches!(self.state, BrokerState::SignedOut { .. } | BrokerState::SigningIn { .. } | BrokerState::SigningOut { .. }),
            detail: self.login_state().1,
            models: Arc::new(if matches!(self.state, BrokerState::SignedIn { .. }) { self.models.clone() } else { vec![] }),
        }
    }
}

struct Inner {
    core: Mutex<Core>,
    snapshot: watch::Sender<LoginState>,
    view: std::sync::RwLock<View>,
    /// `login.sqlite`'s one connection, opened by `start`. Lock order: the state mutex, then this.
    db: std::sync::Mutex<Option<rusqlite::Connection>>,
    dir: PathBuf,
    cfg: &'static PlanConfig,
    redactor: Arc<Redactor>,
    keys: Arc<dyn KeyStore>,
    pinned: PinnedClient,
    agent_name: String,
    /// `--registration`'s client id and host id, seeded into the row at `start`.
    seed: Option<(IssuedClientId, String)>,
    /// Woken on every published change and when a refresh settles, for the calls that wait.
    settled: tokio::sync::Notify,
    /// How long a sign-out waits on a running refresh's result.
    sign_out_wait: Duration,
    /// Every in-flight `send` holds a receiver; `finish_sign_out` bumps it, which cuts them.
    cut: watch::Sender<u64>,
}

#[derive(serde::Deserialize)]
struct RegistrationFile {
    client_id: String,
    host_id: String,
}

/// `--registration <file>`: the issued client id and the host id the probe and live leg share.
fn read_registration(path: &Path) -> Option<(IssuedClientId, String)> {
    let file: RegistrationFile = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    let client_id = IssuedClientId::parse(&file.client_id)?;
    file.host_id.starts_with("urn:uuid:").then_some((client_id, file.host_id))
}

/// Everything one attempt's task owns.
struct Run {
    id: u64,
    admission: Arc<dyn SignInAdmission>,
    listener: TcpListener,
    endpoints: Endpoints,
    verifier: Secret,
    state: String,
    nonce: String,
    redirect_uri: String,
    reused: Option<IssuedClientId>,
    deadline: Instant,
    stopped: oneshot::Receiver<()>,
    consent_at: i64,
}

fn failed(why: SignInError) -> SignInStep {
    SignInStep::Failed { why, revoke_failed: false }
}

fn exchange(code: &str) -> SignInError {
    SignInError::Exchange { code: code.to_string() }
}

pub struct ChatgptBroker {
    inner: Arc<Inner>,
}

impl ChatgptBroker {
    /// `test` is `TestHooks`' parsed `ALETHIO_TEST_OPENAI` and `--registration`, `None` in a
    /// release build. `keys` is the macOS Keychain or a test fake.
    pub fn new(store: BrokerStore, keys: Box<dyn KeyStore>, cfg: &'static PlanConfig, redactor: Arc<Redactor>, test: Option<TestOpenai>) -> Self {
        assert!(!cfg.store_access_token, "store_access_token true (P0-A row L5) needs the stored access token, which is not built");
        let pinned = PinnedClient::new(&cfg.issuer, &cfg.api_base, test.as_ref().and_then(|t| t.openai.as_deref()));
        let seed = test.as_ref().and_then(|t| t.registration.as_deref()).and_then(read_registration);
        #[derive(serde::Deserialize)]
        struct Product {
            name: String,
        }
        let product: Product = serde_json::from_str(include_str!("../../../../product.json")).expect("product.json parses");
        let core = Core {
            state: BrokerState::Loading,
            identity: None,
            attempts: 0,
            generation: 0,
            storage: cfg.refresh_token_storage,
            revoke_failed: false,
            limiter: Limiter::new(cfg, vec![]),
            held_back: false,
            refreshes: 0,
            models: vec![],
            dropped: Default::default(),
        };
        let inner = Inner {
            snapshot: watch::channel(core.login_state().0).0,
            view: std::sync::RwLock::new(core.view()),
            core: Mutex::new(core),
            db: std::sync::Mutex::new(None),
            dir: store.dir,
            cfg,
            redactor,
            keys: Arc::from(keys),
            pinned,
            agent_name: product.name,
            seed,
            settled: tokio::sync::Notify::new(),
            sign_out_wait: pinned::TOKEN_TIMEOUT,
            cut: watch::channel(0).0,
        };
        Self { inner: Arc::new(inner) }
    }

    /// Boot (§1.6): loads the row, gives its token to the redactor, finishes a marked sign-out.
    pub async fn start(&self) -> GrantPresence {
        let inner = &self.inner;
        let (read, state, marked) = match inner.load() {
            Err(store::Unreadable) => (None, BrokerState::Unreadable, None),
            Ok(None) => (None, BrokerState::SignedOut { registration: None }, None),
            Ok(Some(row)) => {
                let marked = row.marked();
                let store::Row { identity, registration, grant, generation, status, refresh_in_flight, attempts, .. } = row;
                let (opened, scopes) = match grant {
                    Some(store::Stored { sealed, scopes }) => (inner.unseal(&identity.host_id, generation, sealed).await, scopes),
                    None => (Unsealed::None, vec![]),
                };
                let kind = opened.kind();
                let state = boot_state(registration, opened, Boot { scopes, generation, status, refresh_in_flight, retry_after: inner.retry_after() });
                (Some((identity, generation, kind, attempts)), state, marked)
            }
        };
        let (state, revoke_failed) = match marked {
            Some(unproven) => inner.finish_marked(state, unproven).await,
            None => (state, false),
        };
        let mut core = inner.core.lock().await;
        if let Some((identity, generation, kind, attempts)) = read {
            core.identity = Some(identity);
            core.generation = generation;
            core.storage = kind.unwrap_or(core.storage);
            core.limiter = Limiter::new(inner.cfg, attempts);
        }
        core.state = state;
        core.revoke_failed = revoke_failed;
        inner.publish(&core);
        inner.schedule_pending(&core);
        self.grant()
    }

    pub fn grant(&self) -> GrantPresence {
        self.inner.view().grant
    }

    /// Sync, like `login_state()`: the "on" column of §1.7's state table.
    pub fn on(&self) -> bool {
        self.inner.view().on
    }

    /// Sync: reads a `watch` snapshot the state mutex publishes on every change.
    pub fn login_state(&self) -> LoginState {
        *self.inner.snapshot.borrow()
    }

    /// The "Sign out offered" column of §1.7's state table, for `LoginView.sign_out_offered`.
    pub fn sign_out_offered(&self) -> bool {
        self.inner.view().sign_out_offered
    }

    /// Why the state reads `unavailable`, for `LoginView.detail`.
    pub fn detail(&self) -> Option<LoginDetail> {
        self.inner.view().detail
    }

    /// Admits, enters `SigningIn` with the listener bound and the host identity made, and
    /// streams `OpenBrowser` then the attempt's end. Refusals by state come back as `Err`.
    pub async fn sign_in(&self, c: Consent, admission: Arc<dyn SignInAdmission>) -> Result<impl Stream<Item = SignInStep>, LoginRefusal> {
        let (tx, rx) = mpsc::unbounded();
        if !c.background_use {
            let _ = tx.unbounded_send(failed(SignInError::Denied));
            return Ok(rx);
        }
        let consent_at = OffsetDateTime::now_utc().unix_timestamp();
        let inner = &self.inner;
        let cfg = inner.cfg;
        inner.core.lock().await.state.refusal()?;
        let endpoints = inner.pinned.endpoints().await.map_err(|_| LoginRefusal::Unavailable)?;
        let gate = admission.admit().await?;
        let mut core = inner.core.lock().await;
        core.state.refusal()?;
        let reused = core.state.reused();
        let port = if reused.is_some() { 0 } else { cfg.first_callback_port };
        let Ok(listener) = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await else {
            let _ = tx.unbounded_send(failed(SignInError::PortBusy));
            return Ok(rx);
        };
        let port = listener.local_addr().map_err(|_| LoginRefusal::Unavailable)?.port();
        if core.identity.is_none() {
            let identity = HostIdentity::new(HostId(attempt::host_id()));
            inner.store(|db| store::save_identity(db, &identity)).map_err(|_| LoginRefusal::Unavailable)?;
            core.identity = Some(identity);
        }
        let host_id = core.identity.as_ref().expect("made above").host_id.0.clone();
        let verifier = Secret::new(attempt::random_text());
        let (state, nonce) = (attempt::random_text(), attempt::random_text());
        let redirect_uri = format!("http://127.0.0.1:{port}{}", cfg.callback_path);
        let client_id = reused.as_ref().map_or(cfg.registration_client_id.as_str(), |c| c.0.as_str());
        let (scope, challenge) = (cfg.scopes.join(" "), attempt::challenge(verifier.expose()));
        let mut params = vec![
            ("response_type", "code"),
            ("client_id", client_id),
            ("redirect_uri", &redirect_uri),
            ("scope", &scope),
            ("resource", &cfg.resource),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
            ("state", &state),
            ("nonce", &nonce),
            ("ext_agent_host_id", &host_id),
        ];
        if reused.is_none() {
            params.push(("agent_name_hint", &inner.agent_name));
        }
        let url = attempt::authorize_url(&endpoints.authorize, &params);
        core.attempts += 1;
        let id = core.attempts;
        let deadline = Instant::now() + Duration::from_secs(cfg.sign_in_timeout_s);
        let (stop, stopped) = oneshot::channel();
        let prior = std::mem::replace(&mut core.state, BrokerState::Loading);
        core.state = BrokerState::SigningIn { prior: Box::new(prior), attempt: Attempt { id, _stop: stop } };
        inner.publish(&core);
        drop(core);
        drop(gate);
        let _ = tx.unbounded_send(SignInStep::OpenBrowser { url });
        let run = Run { id, admission, listener, endpoints, verifier, state, nonce, redirect_uri, reused, deadline, stopped, consent_at };
        let inner = inner.clone();
        tokio::spawn(async move {
            let step = inner.attempt(run).await;
            if matches!(step, SignInStep::Done) {
                let _ = inner.refresh_models().await;
            }
            let _ = tx.unbounded_send(step);
        });
        Ok(rx)
    }

    pub async fn cancel(&self) {
        let mut core = self.inner.core.lock().await;
        if let BrokerState::SigningIn { attempt, .. } = &core.state {
            let id = attempt.id;
            core.end_attempt(id, |prior| prior);
            self.inner.publish(&core);
        }
    }

    /// Sign-out step 1 (§1.6), called with `launch_gate` held: the flip to `SigningOut` and the
    /// marker. No network call and no Keychain call. `Locked` and `Busy` are answered here.
    pub async fn begin_sign_out(&self, o: SignOutOpts, gate: &LaunchGuard<'_>) -> Result<SignOutTicket, SignOutError> {
        let _ = gate;
        let inner = &self.inner;
        let mut core = inner.core.lock().await;
        if let BrokerState::SigningIn { attempt, .. } = &core.state {
            let id = attempt.id;
            core.end_attempt(id, |prior| prior);
        }
        let forget = o.forget_registration;
        let state = std::mem::replace(&mut core.state, BrokerState::Loading);
        let signing_out = |registration, refresh, inflight, unproven| {
            if inner.store(store::mark_sign_out).is_err() {
                eprintln!("chatgpt: the login row could not mark the sign-out");
            }
            (BrokerState::SigningOut { registration, refresh, inflight, unproven }, Ok(Finish::Revoke { forget }))
        };
        let (state, result) = match state {
            BrokerState::SignedIn { registration, family } => {
                let (inflight, unproven) = match family.refreshing {
                    Refreshing::Running { result, .. } => (Some(result), false),
                    Refreshing::Pending { .. } | Refreshing::Stopped => (None, true),
                    Refreshing::No | Refreshing::Unsaved { .. } => (None, false),
                };
                signing_out(registration, family.refresh, inflight, unproven)
            }
            BrokerState::NotEligible { registration, refresh } => signing_out(registration, refresh, None, false),
            BrokerState::Locked { registration, gone } if gone || o.without_revoking => {
                inner.delete(&mut core, forget, forget);
                (BrokerState::SignedOut { registration: (!forget).then_some(registration) }, Ok(Finish::Unrevoked))
            }
            s @ BrokerState::Locked { .. } => (s, Err(SignOutError::Locked)),
            BrokerState::Unreadable => {
                inner.delete_unreadable(&mut core);
                (BrokerState::SignedOut { registration: None }, Ok(Finish::Unrevoked))
            }
            BrokerState::Expired { registration, reregister } => {
                inner.delete(&mut core, reregister || forget, forget);
                (BrokerState::SignedOut { registration: (!reregister && !forget).then_some(registration) }, Ok(Finish::Done))
            }
            BrokerState::SignedOut { registration } => {
                if forget {
                    inner.delete(&mut core, true, true);
                }
                (BrokerState::SignedOut { registration: registration.filter(|_| !forget) }, Ok(Finish::Done))
            }
            s @ (BrokerState::Loading | BrokerState::SigningOut { .. }) => (s, Err(SignOutError::Busy)),
            BrokerState::SigningIn { .. } => unreachable!("ended above"),
        };
        core.state = state;
        core.held_back = false;
        inner.publish(&core);
        result.map(SignOutTicket)
    }

    /// Steps 2 to 5 after the sessions stopped: wait on a running refresh, revoke the newest
    /// refresh token, then delete the grant. No gate held.
    pub async fn finish_sign_out(&self, t: SignOutTicket) -> Result<(), SignOutError> {
        let forget = match t.0 {
            Finish::Done => return Ok(()),
            Finish::Unrevoked => return Err(SignOutError::RevokeFailed),
            Finish::Revoke { forget } => forget,
        };
        let inner = &self.inner;
        inner.cut.send_modify(|n| *n += 1);
        let held = match &mut inner.core.lock().await.state {
            BrokerState::SigningOut { registration, refresh, inflight, unproven } => Some((registration.client_id.clone(), refresh.duplicate(), inflight.take(), *unproven)),
            _ => None,
        };
        let (revoked, unproven) = match held {
            Some((client_id, refresh, inflight, unproven)) => {
                let (refresh, unproven) = match inflight {
                    None => (refresh, unproven),
                    Some(result) => match tokio::time::timeout(inner.sign_out_wait, result).await {
                        Ok(Ok(RefreshResult::Answered { refresh })) => (refresh, unproven),
                        Ok(Ok(RefreshResult::Terminal)) => (refresh, unproven),
                        Ok(Ok(RefreshResult::Unknown) | Err(_)) | Err(_) => (refresh, true),
                    },
                };
                (inner.revoke_held(&client_id, &refresh).await, unproven)
            }
            None => (false, false),
        };
        if unproven {
            eprintln!("chatgpt: grant_revoke_unproven");
        }
        let revoked = revoked && !unproven;
        let mut core = inner.core.lock().await;
        if let BrokerState::SigningOut { .. } = core.state {
            inner.delete(&mut core, forget, forget);
            let registration = std::mem::replace(&mut core.state, BrokerState::Loading).registration();
            core.state = BrokerState::SignedOut { registration: registration.filter(|_| !forget) };
            inner.publish(&core);
        }
        if revoked { Ok(()) } else { Err(SignOutError::RevokeFailed) }
    }

    /// A new value on every state change: `Logins` drives the offers and the stops from it.
    pub fn changes(&self) -> watch::Receiver<LoginState> {
        self.inner.snapshot.subscribe()
    }

    /// Retries a `Locked { gone: false }` key, then makes one refresh if no access token is held
    /// (or the refresh is `Stopped`) and one models fetch. While the backoff or the hourly cap
    /// allows no attempt, it makes none, keeps `Stopped` and reads `detail` `backoff`. The key is
    /// read with no lock held.
    pub async fn check(&self) -> LoginState {
        let inner = &self.inner;
        if matches!(inner.core.lock().await.state, BrokerState::Locked { gone: false, .. })
            && let Ok(Ok(Some(row))) = inner.store(store::load)
        {
            let marked = row.marked();
            let store::Row { identity, registration, grant, generation, status, refresh_in_flight, .. } = row;
            let (opened, scopes) = match grant {
                Some(store::Stored { sealed, scopes }) => (inner.unseal(&identity.host_id, generation, sealed).await, scopes),
                None => (Unsealed::None, vec![]),
            };
            let state = boot_state(registration, opened, Boot { scopes, generation, status, refresh_in_flight, retry_after: inner.retry_after() });
            let (state, revoke_failed) = match marked {
                Some(unproven) => inner.finish_marked(state, unproven).await,
                None => (state, false),
            };
            let mut core = inner.core.lock().await;
            if let BrokerState::Locked { gone: false, .. } = core.state {
                core.state = state;
                core.revoke_failed = revoke_failed;
                inner.publish(&core);
                inner.schedule_pending(&core);
            }
        }
        inner.check_refresh().await;
        if inner.has_access().await {
            let _ = inner.refresh_models().await;
        }
        self.login_state()
    }

    /// The cached list; no upstream call.
    pub fn models(&self) -> Vec<PlanModel> {
        self.inner.view().models.to_vec()
    }

    /// One upstream `GET /v1/models` that replaces the cache.
    pub async fn refresh_models(&self) -> Result<(), BrokerError> {
        self.inner.refresh_models().await
    }

    /// Adds the bearer, sends on the pinned client, and on a 401 before the stream opens
    /// refreshes once (if the token is still the one it sent) and retries once. It reads
    /// `SignedIn` and registers the call for sign-out's cut in one hold of the state mutex.
    /// `abort` lets the caller end the call too. The caller gets the upstream response, never a
    /// token.
    pub(crate) async fn send(&self, call: PlanCall, abort: AbortRegistration) -> Result<reqwest::Response, BrokerError> {
        self.inner.send(call, abort).await
    }
}

/// What a stored grant's refresh token became once its key was read.
enum Unsealed {
    None,
    Token(Secret, StorageKind),
    Locked { gone: bool },
    Unreadable,
}

impl Unsealed {
    fn kind(&self) -> Option<StorageKind> {
        match self {
            Self::Token(_, kind) => Some(*kind),
            Self::Locked { .. } => Some(StorageKind::Wrapped),
            Self::None | Self::Unreadable => None,
        }
    }
}

/// The rest of the row `boot_state` reads.
struct Boot {
    scopes: Vec<String>,
    generation: u64,
    status: store::Status,
    refresh_in_flight: bool,
    retry_after: Duration,
}

/// What a stored row reads as at boot; a row that fits none of these is unreadable. A refresh
/// in flight with `status` `ok` had an unknown outcome: the family starts `Pending`.
fn boot_state(registration: Option<Registration>, opened: Unsealed, b: Boot) -> BrokerState {
    use store::Status;
    let Boot { scopes, generation, status, refresh_in_flight, retry_after } = b;
    match (registration, opened, status) {
        (registration, Unsealed::None, Status::Ok) => BrokerState::SignedOut { registration },
        (Some(registration), Unsealed::None, Status::Expired) => BrokerState::Expired { registration, reregister: false },
        (Some(registration), Unsealed::None, Status::Reregister) => BrokerState::Expired { registration, reregister: true },
        (Some(registration), Unsealed::Token(refresh, _), Status::Ok | Status::RefreshStopped) => {
            let refreshing = match (status, refresh_in_flight) {
                (Status::RefreshStopped, _) => Refreshing::Stopped,
                (_, true) => Refreshing::Pending { retry_at: Instant::now() + retry_after },
                _ => Refreshing::No,
            };
            BrokerState::SignedIn { registration, family: TokenFamily::stored(refresh, generation, scopes, refreshing) }
        }
        (Some(registration), Unsealed::Token(refresh, _), Status::NotEligible) => BrokerState::NotEligible { registration, refresh },
        (Some(registration), Unsealed::Locked { gone }, Status::Ok | Status::RefreshStopped | Status::NotEligible) => BrokerState::Locked { registration, gone },
        _ => BrokerState::Unreadable,
    }
}

impl Inner {
    fn view(&self) -> View {
        self.view.read().expect("the view lock is never poisoned").clone()
    }

    fn publish(&self, core: &Core) {
        *self.view.write().expect("the view lock is never poisoned") = core.view();
        self.snapshot.send_replace(core.login_state().0);
        self.settled.notify_waiters();
    }

    /// Runs `f` on `login.sqlite`'s connection.
    fn store<T>(&self, f: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<T>) -> Result<T, store::Unreadable> {
        let db = self.db.lock().expect("the store lock is never poisoned");
        db.as_ref().ok_or(store::Unreadable).and_then(|c| f(c).map_err(|_| store::Unreadable))
    }

    /// The stored refresh token, given to the redactor before anything uses it. A wrapped one
    /// needs this build to wrap (a plain build cannot read it at all) and the key, read on a
    /// blocking task with no lock held.
    async fn unseal(&self, host_id: &HostId, generation: u64, sealed: store::Sealed) -> Unsealed {
        let (refresh, kind) = match sealed {
            store::Sealed::Plain(refresh) => {
                eprintln!("GAP grant_plaintext_same_uid");
                (refresh, StorageKind::Plain)
            }
            store::Sealed::Wrapped(_) if self.cfg.refresh_token_storage == StorageKind::Plain => return Unsealed::Locked { gone: true },
            store::Sealed::Wrapped(blob) => match keys::read(&self.keys, false).await {
                Err(KeyError::Locked) => return Unsealed::Locked { gone: false },
                Err(KeyError::Gone) => return Unsealed::Locked { gone: true },
                Ok(key) => match keys::open(&key, &host_id.0, generation, &blob) {
                    Some(refresh) => (refresh, StorageKind::Wrapped),
                    None => return Unsealed::Unreadable,
                },
            },
        };
        self.redactor.add(refresh.expose());
        Unsealed::Token(refresh, kind)
    }

    /// Opens `login.sqlite` and reads its row, seeding `--registration`'s identity first.
    fn load(&self) -> Result<Option<store::Row>, store::Unreadable> {
        let conn = store::open(&self.dir)?;
        *self.db.lock().expect("the store lock is never poisoned") = Some(conn);
        if let Some((client_id, host_id)) = &self.seed {
            let issuer = self.pinned.issuer();
            self.store(|db| store::seed(db, host_id, &attempt::random(), client_id, issuer))?;
        }
        self.store(store::load)?
    }

    /// Deletes the held grant (and the client id and account where asked) in one transaction.
    /// A failure is logged; the next start reads the row again.
    fn delete(&self, core: &mut Core, client: bool, account: bool) {
        if account && let Some(identity) = &mut core.identity {
            identity.account = None;
        }
        if self.store(|db| store::delete(db, client, account)).is_err() {
            eprintln!("chatgpt: the login row could not be updated at sign-out");
        }
    }

    /// A row that cannot be read cannot be revoked or trusted: it is deleted whole, and a file
    /// that is not a database at all is replaced by an empty one.
    fn delete_unreadable(&self, core: &mut Core) {
        core.identity = None;
        if self.store(store::clear).is_ok() {
            return;
        }
        let mut db = self.db.lock().expect("the store lock is never poisoned");
        *db = None;
        let _ = std::fs::remove_file(self.dir.join(store::FILE));
        *db = store::open(&self.dir).ok();
        if db.is_none() {
            eprintln!("chatgpt: the unreadable login file could not be replaced at sign-out");
        }
    }

    /// Boot's or a check's end of a sign-out that `pending_sign_out` marked: one revocation of
    /// a held token, then the deletion. A key that is only locked keeps the marker and `Locked`.
    /// The second value is true when the revocation failed, could not be tried, or is unproven.
    async fn finish_marked(&self, state: BrokerState, unproven: bool) -> (BrokerState, bool) {
        let (registration, failed) = match state {
            s @ BrokerState::Locked { gone: false, .. } => return (s, false),
            BrokerState::SignedIn { registration, family: TokenFamily { refresh, .. } } | BrokerState::NotEligible { registration, refresh } => {
                let revoked = self.revoke_held(&registration.client_id, &refresh).await;
                (Some(registration), !revoked || unproven)
            }
            s @ (BrokerState::Locked { .. } | BrokerState::Unreadable) => (s.registration(), true),
            s => (s.registration(), false),
        };
        if unproven {
            eprintln!("chatgpt: grant_revoke_unproven");
        }
        if self.store(|db| store::delete(db, false, false)).is_err() {
            eprintln!("chatgpt: the login row could not be updated at sign-out");
        }
        (BrokerState::SignedOut { registration }, failed)
    }

    async fn revoke_held(&self, client_id: &IssuedClientId, refresh: &Secret) -> bool {
        match self.pinned.endpoints().await {
            Ok(endpoints) => self.revoke(&endpoints, client_id, refresh).await,
            Err(_) => false,
        }
    }

    async fn end(&self, id: u64, then: impl FnOnce(BrokerState) -> BrokerState) {
        let mut core = self.core.lock().await;
        if core.end_attempt(id, then) {
            self.publish(&core);
        }
    }

    /// The closed-set name of a token endpoint's `error`.
    fn exchange_code(&self, error: Option<&str>) -> String {
        error.filter(|e| self.cfg.exchange_codes.iter().any(|c| c == e)).unwrap_or("other").to_string()
    }

    /// Revokes a refresh token. True when OpenAI took it.
    async fn revoke(&self, endpoints: &Endpoints, client_id: &IssuedClientId, refresh: &Secret) -> bool {
        let form = [("token", refresh.expose()), ("token_type_hint", "refresh_token"), ("client_id", client_id.0.as_str())];
        matches!(self.pinned.post_form(&endpoints.revocation, &form).await, Ok((status, _)) if status.is_success())
    }

    /// The attempt after its URL went out: the callback, the exchange, the ID token, the second
    /// admission and the commit. Every grant received but not committed is revoked.
    async fn attempt(&self, run: Run) -> SignInStep {
        let Run { id, admission, listener, endpoints, verifier, state, nonce, redirect_uri, reused, deadline, stopped, consent_at } = run;
        let cfg = self.cfg;
        let callback = tokio::select! {
            c = attempt::serve(listener, &cfg.callback_path, &state) => c,
            _ = tokio::time::sleep_until(deadline) => {
                self.end(id, |prior| prior).await;
                return failed(SignInError::Timeout);
            }
            _ = stopped => return failed(SignInError::Cancelled),
            why = admission.cancelled() => {
                self.end(id, |prior| prior).await;
                return failed(SignInError::Refused(why));
            }
        };
        let fail = async |why| {
            self.end(id, |prior| prior).await;
            failed(why)
        };
        if callback.error.is_some() {
            return fail(SignInError::Denied).await;
        }
        let client_id = match (&reused, callback.client_id.as_deref()) {
            (None, issued) => match issued.and_then(IssuedClientId::parse) {
                Some(c) => c,
                None => return fail(exchange("no_issued_id")).await,
            },
            (Some(saved), Some(other)) if other != saved.0 => return fail(SignInError::StateMismatch).await,
            (Some(saved), _) => saved.clone(),
        };
        let Some(code) = callback.code else { return fail(exchange("invalid_request")).await };
        let form = [
            ("grant_type", "authorization_code"),
            ("client_id", client_id.0.as_str()),
            ("code", code.as_str()),
            ("code_verifier", verifier.expose()),
            ("redirect_uri", redirect_uri.as_str()),
            ("resource", cfg.resource.as_str()),
        ];
        let Ok((status, body)) = self.pinned.post_form(&endpoints.token, &form).await else { return fail(exchange("unavailable")).await };
        drop(verifier);
        if !status.is_success() {
            let code = self.exchange_code(body["error"].as_str());
            if code == "invalid_client" && reused.is_some() {
                self.reregister(id).await;
                return failed(exchange(&code));
            }
            return fail(exchange(&code)).await;
        }
        let token = |k: &str| body[k].as_str().filter(|s| !s.is_empty()).map(String::from);
        let (access, refresh, id_token) = (token("access_token"), token("refresh_token"), token("id_token"));
        for t in [&access, &refresh, &id_token].into_iter().flatten() {
            self.redactor.add(t);
        }
        let Some(refresh) = refresh.map(Secret::new) else { return fail(exchange("other")).await };
        let abandon = async |why| {
            self.end(id, |prior| prior).await;
            let revoked = self.revoke(&endpoints, &client_id, &refresh).await;
            SignInStep::Failed { why, revoke_failed: !revoked }
        };
        let (Some(access), Some(id_token)) = (access.map(Secret::new), id_token.map(Secret::new)) else {
            return abandon(exchange("other")).await;
        };
        let expect = idtoken::Expect {
            issuer: self.pinned.issuer(),
            client_id: &client_id.0,
            nonce: &nonce,
            alg: &cfg.id_token_alg,
            azp_required: cfg.id_token_azp,
            now: OffsetDateTime::now_utc().unix_timestamp(),
        };
        let sub = match self.pinned.jwks(&endpoints).await {
            Ok(jwks) => idtoken::verify(id_token.expose(), &jwks, &expect).ok(),
            Err(_) => None,
        };
        drop(id_token);
        let Some(sub) = sub else { return abandon(SignInError::IdTokenInvalid).await };
        let scopes: Vec<String> = body["scope"].as_str().unwrap_or_default().split_whitespace().map(String::from).collect();
        let expires_in = body["expires_in"].as_i64().unwrap_or(0);
        let key = match cfg.refresh_token_storage {
            StorageKind::Plain => None,
            StorageKind::Wrapped => match keys::read(&self.keys, true).await {
                Ok(key) => Some(key),
                Err(_) => return abandon(SignInError::Refused(LoginRefusal::Locked)).await,
            },
        };
        let gate = match admission.admit().await {
            Ok(gate) => gate,
            Err(why) => return abandon(SignInError::Refused(why)).await,
        };
        let mut core = self.core.lock().await;
        if !core.current(id) {
            drop(core);
            drop(gate);
            return abandon(SignInError::Cancelled).await;
        }
        let identity = core.identity.as_ref().expect("made before the URL went out");
        let digest = identity.digest(&sub);
        let rebinds = reused.is_none() && cfg.account_binding == AccountBinding::PerClient;
        if !rebinds && identity.account.as_ref().is_some_and(|bound| *bound != digest) {
            drop(core);
            drop(gate);
            return abandon(SignInError::OtherAccount).await;
        }
        let registration = Registration { client_id: client_id.clone(), issuer: Issuer(self.pinned.issuer().to_string()) };
        let eligible = scopes.contains(&cfg.plan_scope);
        let generation = core.generation + 1;
        let wrapped = key.map(|key| keys::seal(&key, &identity.host_id.0, generation, &refresh));
        let (blob, storage) = match &wrapped {
            Some(sealed) => (sealed.as_slice(), StorageKind::Wrapped),
            None => (refresh.expose().as_bytes(), StorageKind::Plain),
        };
        let grant = store::Grant {
            account: &digest,
            registration: &registration,
            refresh: blob,
            storage,
            generation,
            scopes: &scopes,
            consent_at,
            status: if eligible { store::Status::Ok } else { store::Status::NotEligible },
        };
        if self.store(|db| store::save_grant(db, &grant)).is_err() {
            drop(core);
            drop(gate);
            return abandon(SignInError::Refused(LoginRefusal::Unavailable)).await;
        }
        if storage == StorageKind::Plain {
            eprintln!("GAP grant_plaintext_same_uid");
        }
        core.identity.as_mut().expect("made before the URL went out").account = Some(digest);
        core.generation = generation;
        core.storage = storage;
        core.revoke_failed = false;
        core.models.clear();
        core.held_back = false;
        core.state = if eligible {
            let access = Access { token: access, expires_at: OffsetDateTime::now_utc() + time::Duration::seconds(expires_in), earliest_refresh_at: refresh::earliest(&body) };
            BrokerState::SignedIn { registration, family: TokenFamily { access: Some(access), refresh, generation, scopes, refreshing: Refreshing::No } }
        } else {
            BrokerState::NotEligible { registration, refresh }
        };
        self.publish(&core);
        SignInStep::Done
    }

    /// The token endpoint refused the saved client id: `Expired { reregister: true }`, so the
    /// next sign-in registers again, from a new host id when row L6 recorded `refused`.
    async fn reregister(&self, id: u64) {
        let mut core = self.core.lock().await;
        if !core.end_attempt(id, |prior| match prior.registration() {
            Some(registration) => BrokerState::Expired { registration, reregister: true },
            None => BrokerState::SignedOut { registration: None },
        }) {
            return;
        }
        if self.store(|db| store::save_status(db, store::Status::Reregister)).is_err() {
            eprintln!("chatgpt: the login row could not record reregister");
        }
        self.renew_host_id(&mut core);
        self.publish(&core);
    }

    /// After `invalid_client`, a new host id when row L6 recorded `same_host_reregistration:
    /// refused`.
    fn renew_host_id(&self, core: &mut Core) {
        if self.cfg.same_host_reregistration != Reregistration::Refused {
            return;
        }
        let Some(identity) = &mut core.identity else { return };
        identity.host_id = HostId(attempt::host_id());
        if self.store(|db| store::save_identity(db, identity)).is_err() {
            eprintln!("chatgpt: the login row could not record reregister");
        }
    }
}

/// `login.sqlite` (§1.7 Storage), the grant's one file. Only this file names it or its table.
mod store {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    use std::path::Path;

    use rusqlite::{Connection, OptionalExtension, params};

    use super::{AccountDigest, HostId, HostIdentity, IssuedClientId, Issuer, Registration, Secret, StorageKind};

    /// The file or its row cannot be read, or the row makes no sense. Carries no detail, so
    /// nothing from the row reaches a log.
    pub(super) struct Unreadable;

    #[derive(Clone, Copy, PartialEq, Eq)]
    pub(super) enum Status {
        Ok,
        RefreshStopped,
        NotEligible,
        Expired,
        Reregister,
    }

    impl Status {
        const ALL: [(Status, &str); 5] = [
            (Status::Ok, "ok"),
            (Status::RefreshStopped, "refresh_stopped"),
            (Status::NotEligible, "not_eligible"),
            (Status::Expired, "expired"),
            (Status::Reregister, "reregister"),
        ];

        fn name(self) -> &'static str {
            Self::ALL.iter().find(|(s, _)| *s == self).expect("every status is named").1
        }

        fn parse(name: &str) -> Option<Self> {
            Self::ALL.iter().find(|(_, n)| *n == name).map(|(s, _)| *s)
        }
    }

    pub(super) enum Sealed {
        Plain(Secret),
        /// A nonce, the ciphertext and its tag (`keys::seal`).
        Wrapped(Vec<u8>),
    }

    pub(super) struct Stored {
        pub sealed: Sealed,
        pub scopes: Vec<String>,
    }

    /// The row as the broker reads it back.
    pub(super) struct Row {
        pub identity: HostIdentity,
        pub registration: Option<Registration>,
        pub grant: Option<Stored>,
        pub generation: u64,
        pub status: Status,
        pub pending_sign_out: bool,
        pub refresh_in_flight: bool,
        /// The unix times of this hour's refresh attempts.
        pub attempts: Vec<i64>,
    }

    impl Row {
        /// `Some(unproven)` when a sign-out was marked and not finished. It is unproven when a
        /// refresh was in flight or stopped, so a rotated token may be live.
        pub fn marked(&self) -> Option<bool> {
            self.pending_sign_out.then_some(self.refresh_in_flight || self.status == Status::RefreshStopped)
        }
    }

    /// One grant write: everything a new grant replaces, in one statement.
    pub(super) struct Grant<'a> {
        pub account: &'a AccountDigest,
        pub registration: &'a Registration,
        pub refresh: &'a [u8],
        pub storage: StorageKind,
        pub generation: u64,
        pub scopes: &'a [String],
        pub consent_at: i64,
        pub status: Status,
    }

    pub(super) const FILE: &str = "login.sqlite";

    const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS chatgpt_login (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        host_id TEXT NOT NULL,
        digest_key BLOB NOT NULL,
        account BLOB,
        client_id TEXT,
        issuer TEXT,
        refresh BLOB,
        storage TEXT,
        generation INTEGER NOT NULL DEFAULT 0,
        scopes TEXT,
        consent_at INTEGER,
        status TEXT NOT NULL DEFAULT 'ok',
        pending_sign_out INTEGER NOT NULL DEFAULT 0,
        refresh_in_flight TEXT,
        refresh_attempts TEXT NOT NULL DEFAULT ''
    )";

    /// Mode 0600, a rollback journal, and every page a write frees zeroed and flushed to the
    /// drive (`fullfsync`: macOS `fsync` alone leaves the drive's cache), so a committed grant
    /// write leaves no older token in the file, a journal or a temp file.
    pub(super) fn open(dir: &Path) -> Result<Connection, Unreadable> {
        let path = dir.join(FILE);
        std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&path).map_err(|_| Unreadable)?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).map_err(|_| Unreadable)?;
        let conn = Connection::open(&path).map_err(|_| Unreadable)?;
        let pragmas = [("journal_mode", "DELETE"), ("secure_delete", "ON"), ("temp_store", "MEMORY"), ("synchronous", "FULL"), ("fullfsync", "ON"), ("checkpoint_fullfsync", "ON")];
        for (pragma, value) in pragmas {
            conn.pragma_update(None, pragma, value).map_err(|_| Unreadable)?;
        }
        conn.execute_batch(SCHEMA).map_err(|_| Unreadable)?;
        Ok(conn)
    }

    /// The row, parsed whole: `Err` when any column is out of shape.
    pub(super) fn load(db: &Connection) -> rusqlite::Result<Result<Option<Row>, Unreadable>> {
        let raw = db
            .query_row(
                "SELECT host_id, digest_key, account, client_id, issuer, refresh, storage, generation, scopes, status, pending_sign_out, refresh_in_flight, refresh_attempts
                 FROM chatgpt_login WHERE id = 1",
                [],
                |r| {
                    Ok(Raw {
                        host_id: r.get(0)?,
                        digest_key: r.get(1)?,
                        account: r.get(2)?,
                        client_id: r.get(3)?,
                        issuer: r.get(4)?,
                        refresh: r.get(5)?,
                        storage: r.get(6)?,
                        generation: r.get(7)?,
                        scopes: r.get(8)?,
                        status: r.get(9)?,
                        pending_sign_out: r.get(10)?,
                        refresh_in_flight: r.get(11)?,
                        refresh_attempts: r.get(12)?,
                    })
                },
            )
            .optional()?;
        Ok(raw.map(Raw::parse).transpose())
    }

    struct Raw {
        host_id: String,
        digest_key: Vec<u8>,
        account: Option<Vec<u8>>,
        client_id: Option<String>,
        issuer: Option<String>,
        refresh: Option<Vec<u8>>,
        storage: Option<String>,
        generation: i64,
        scopes: Option<String>,
        status: String,
        pending_sign_out: bool,
        refresh_in_flight: Option<String>,
        refresh_attempts: String,
    }

    impl Raw {
        fn parse(self) -> Result<Row, Unreadable> {
            let digest_key = self.digest_key.as_slice().try_into().map_err(|_| Unreadable)?;
            let account = self.account.map(|a| a.as_slice().try_into().map(AccountDigest).map_err(|_| Unreadable)).transpose()?;
            if !self.host_id.starts_with("urn:uuid:") {
                return Err(Unreadable);
            }
            let identity = HostIdentity { host_id: HostId(self.host_id), digest_key, account };
            let registration = match (self.client_id, self.issuer) {
                (Some(c), Some(issuer)) => Some(Registration { client_id: IssuedClientId::parse(&c).ok_or(Unreadable)?, issuer: Issuer(issuer) }),
                (None, None) => None,
                _ => return Err(Unreadable),
            };
            let grant = match (self.refresh, self.storage.as_deref()) {
                (None, None) => None,
                (Some(refresh), Some(storage)) => {
                    let sealed = match storage {
                        "plain" => Sealed::Plain(Secret::new(String::from_utf8(refresh).map_err(|_| Unreadable)?)),
                        "wrapped" => Sealed::Wrapped(refresh),
                        _ => return Err(Unreadable),
                    };
                    let scopes = self.scopes.unwrap_or_default().split_whitespace().map(String::from).collect();
                    Some(Stored { sealed, scopes })
                }
                _ => return Err(Unreadable),
            };
            Ok(Row {
                identity,
                registration,
                grant,
                generation: u64::try_from(self.generation).map_err(|_| Unreadable)?,
                status: Status::parse(&self.status).ok_or(Unreadable)?,
                pending_sign_out: self.pending_sign_out,
                refresh_in_flight: self.refresh_in_flight.is_some(),
                attempts: self.refresh_attempts.split_whitespace().map(|t| t.parse().map_err(|_| Unreadable)).collect::<Result<_, _>>()?,
            })
        }
    }

    /// The host identity, written at the first attempt and when a re-registration replaces the
    /// host id. The rest of the row is kept.
    pub(super) fn save_identity(db: &Connection, i: &HostIdentity) -> rusqlite::Result<()> {
        db.execute(
            "INSERT INTO chatgpt_login (id, host_id, digest_key, account) VALUES (1, ?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET host_id = excluded.host_id, digest_key = excluded.digest_key, account = excluded.account",
            params![i.host_id.0, i.digest_key, i.account.map(|a| a.0)],
        )?;
        Ok(())
    }

    /// `--registration`: its host id and issued client id, unless the row already holds that
    /// client id.
    pub(super) fn seed(db: &Connection, host_id: &str, digest_key: &[u8; 32], client_id: &IssuedClientId, issuer: &str) -> rusqlite::Result<()> {
        db.execute(
            "INSERT INTO chatgpt_login (id, host_id, digest_key, client_id, issuer) VALUES (1, ?1, ?2, ?3, ?4)
             ON CONFLICT(id) DO UPDATE SET host_id = excluded.host_id, client_id = excluded.client_id, issuer = excluded.issuer
             WHERE client_id IS NOT excluded.client_id",
            params![host_id, digest_key, client_id.0, issuer],
        )?;
        Ok(())
    }

    impl StorageKind {
        fn name(self) -> &'static str {
            match self {
                StorageKind::Plain => "plain",
                StorageKind::Wrapped => "wrapped",
            }
        }
    }

    pub(super) fn save_grant(db: &Connection, g: &Grant) -> rusqlite::Result<()> {
        let storage = g.storage.name();
        let changed = db.execute(
            "UPDATE chatgpt_login SET account = ?1, client_id = ?2, issuer = ?3, refresh = ?4, storage = ?5, generation = ?6, scopes = ?7,
             consent_at = ?8, status = ?9, pending_sign_out = 0, refresh_in_flight = NULL WHERE id = 1",
            params![
                g.account.0,
                g.registration.client_id.0,
                g.registration.issuer.0,
                g.refresh,
                storage,
                i64::try_from(g.generation).expect("a generation fits i64"),
                g.scopes.join(" "),
                g.consent_at,
                g.status.name(),
            ],
        )?;
        if changed == 1 { Ok(()) } else { Err(rusqlite::Error::QueryReturnedNoRows) }
    }

    /// The whole row, host identity included.
    pub(super) fn clear(db: &Connection) -> rusqlite::Result<()> {
        db.execute("DELETE FROM chatgpt_login", [])?;
        Ok(())
    }

    /// Sign-out's step 1: the row says a sign-out is under way until the deletion clears it.
    pub(super) fn mark_sign_out(db: &Connection) -> rusqlite::Result<()> {
        db.execute("UPDATE chatgpt_login SET pending_sign_out = 1 WHERE id = 1", [])?;
        Ok(())
    }

    pub(super) fn save_status(db: &Connection, status: Status) -> rusqlite::Result<()> {
        db.execute("UPDATE chatgpt_login SET status = ?1 WHERE id = 1", [status.name()])?;
        Ok(())
    }

    fn one(changed: usize) -> rusqlite::Result<()> {
        if changed == 1 { Ok(()) } else { Err(rusqlite::Error::QueryReturnedNoRows) }
    }

    /// Before a refresh request goes out: the generation and time it is for, and this hour's
    /// attempt times. It sets `status` back to `ok`, which only matters when a Check ends
    /// `refresh_stopped`.
    pub(super) fn begin_refresh(db: &Connection, generation: u64, at: i64, attempts: &[i64]) -> rusqlite::Result<()> {
        let attempts = attempts.iter().map(i64::to_string).collect::<Vec<_>>().join(" ");
        one(db.execute(
            "UPDATE chatgpt_login SET refresh_in_flight = ?1, refresh_attempts = ?2, status = 'ok'
             WHERE id = 1 AND generation = ?3 AND refresh IS NOT NULL AND pending_sign_out = 0",
            params![format!("{generation} {at}"), attempts, i64::try_from(generation).expect("a generation fits i64")],
        )?)
    }

    /// A refresh's new grant, by compare-and-swap on the generation it replaces and on the row
    /// still being a signed-in one.
    pub(super) fn commit_refresh(db: &Connection, old: u64, new: u64, refresh: &[u8], storage: StorageKind, scopes: &[String]) -> rusqlite::Result<()> {
        let generation = |g: u64| i64::try_from(g).expect("a generation fits i64");
        one(db.execute(
            "UPDATE chatgpt_login SET refresh = ?1, storage = ?2, generation = ?3, scopes = ?4, status = 'ok', refresh_in_flight = NULL
             WHERE id = 1 AND generation = ?5 AND refresh IS NOT NULL AND pending_sign_out = 0 AND status IN ('ok', 'refresh_stopped')",
            params![refresh, storage.name(), generation(new), scopes.join(" "), generation(old)],
        )?)
    }

    /// A refresh outcome that keeps the grant: `refresh_in_flight` cleared, and `status` set
    /// when given.
    pub(super) fn settle(db: &Connection, status: Option<Status>) -> rusqlite::Result<()> {
        db.execute("UPDATE chatgpt_login SET refresh_in_flight = NULL, status = COALESCE(?1, status) WHERE id = 1", [status.map(Status::name)])?;
        Ok(())
    }

    /// A terminal refresh outcome: the tokens are dead, the registration stays.
    pub(super) fn expire(db: &Connection, status: Status) -> rusqlite::Result<()> {
        db.execute(
            "UPDATE chatgpt_login SET refresh = NULL, storage = NULL, scopes = NULL, consent_at = NULL, status = ?1, refresh_in_flight = NULL WHERE id = 1",
            [status.name()],
        )?;
        Ok(())
    }

    /// Clears the grant's columns, and with `client` the registration and with `account` the
    /// bound account. The host identity stays.
    pub(super) fn delete(db: &Connection, client: bool, account: bool) -> rusqlite::Result<()> {
        db.execute(
            "UPDATE chatgpt_login SET refresh = NULL, storage = NULL, scopes = NULL, consent_at = NULL, status = 'ok',
             pending_sign_out = 0, refresh_in_flight = NULL,
             client_id = CASE WHEN ?1 THEN NULL ELSE client_id END, issuer = CASE WHEN ?1 THEN NULL ELSE issuer END,
             account = CASE WHEN ?2 THEN NULL ELSE account END WHERE id = 1",
            params![client, account],
        )?;
        Ok(())
    }
}

#[cfg(test)]
#[path = "../../tests/common/fake_oauth.rs"]
#[allow(dead_code)]
mod fake_oauth;

/// The in-module tests' broker on the fake OpenAI (`tests/common/fake_oauth.rs`), with the
/// reads of `login.sqlite` they need.
#[cfg(test)]
mod rig {
    use super::*;
    pub(super) use super::fake_oauth::{ApiAnswer, FakeOauth, OauthScript, RefreshAnswer};
    use super::super::AdmitGuard;
    use futures::StreamExt;
    use futures::future::BoxFuture;

    struct Admit(Arc<Mutex<()>>);

    impl SignInAdmission for Admit {
        fn admit(&self) -> BoxFuture<'_, Result<AdmitGuard, LoginRefusal>> {
            Box::pin(async move { Ok(AdmitGuard(self.0.clone().lock_owned().await)) })
        }

        fn cancelled(&self) -> BoxFuture<'static, LoginRefusal> {
            Box::pin(futures::future::pending())
        }
    }

    pub(super) struct Rig {
        pub fake: FakeOauth,
        pub broker: ChatgptBroker,
        pub dir: tempfile::TempDir,
    }

    pub(super) fn config(f: impl FnOnce(&mut PlanConfig)) -> &'static PlanConfig {
        let mut c = PlanConfig::bundled();
        c.refresh_backoff = crate::gateway::plan::RefreshBackoff { first_s: 0, max_s: 0 };
        c.unknown_retry_after_s = 1;
        f(&mut c);
        Box::leak(Box::new(c))
    }

    /// A broker that signed in on the fake.
    pub(super) async fn signed_in(cfg: &'static PlanConfig) -> Rig {
        signed_in_as(cfg, |_| {}).await
    }

    /// A broker that signed in on the fake, scripted first by `f`.
    pub(super) async fn signed_in_as(cfg: &'static PlanConfig, f: impl FnOnce(&mut OauthScript)) -> Rig {
        signed_in_with(cfg, f, pinned::TOKEN_TIMEOUT).await
    }

    /// The same, with a sign-out that waits `sign_out_wait` on a running refresh.
    pub(super) async fn signed_in_with(cfg: &'static PlanConfig, f: impl FnOnce(&mut OauthScript), sign_out_wait: Duration) -> Rig {
        let fake = FakeOauth::start().await;
        fake.script(f);
        let dir = tempfile::tempdir().unwrap();
        let test = TestOpenai { openai: Some(fake.url.clone()), registration: None };
        let mut broker = ChatgptBroker::new(BrokerStore { dir: dir.path().into() }, Box::new(storage::NoKey), cfg, Arc::default(), Some(test));
        Arc::get_mut(&mut broker.inner).expect("nothing else holds a new broker").sign_out_wait = sign_out_wait;
        broker.start().await;
        let r = Rig { fake, broker, dir };
        let mut steps = Box::pin(r.broker.sign_in(Consent { background_use: true }, Arc::new(Admit(Arc::default()))).await.unwrap());
        let Some(SignInStep::OpenBrowser { url }) = steps.next().await else { panic!("OpenBrowser first") };
        r.fake.approve(&url).await;
        assert!(matches!(steps.next().await, Some(SignInStep::Done)));
        drop(steps);
        r
    }

    impl Rig {
        pub async fn models_call(&self) -> Result<reqwest::Response, BrokerError> {
            self.broker.send(PlanCall::Models, futures::future::AbortHandle::new_pair().1).await
        }

        pub async fn sign_out(&self) -> Result<(), SignOutError> {
            let gate = Mutex::new(());
            let ticket = self.broker.begin_sign_out(SignOutOpts::default(), &LaunchGuard(gate.lock().await)).await?;
            self.broker.finish_sign_out(ticket).await
        }

        /// The bearer each plan API request carried, oldest first.
        pub fn bearers(&self) -> Vec<String> {
            let seen = self.fake.all_seen().into_iter().filter(|s| s.path.starts_with("/v1/"));
            seen.map(|s| s.authorization.unwrap_or_default().trim_start_matches("Bearer ").to_string()).collect()
        }

        /// Reads the stored refresh token from a second, read-only connection, for the fake to
        /// call as a plan API request arrives.
        pub fn stored_refresh_reader(&self) -> Arc<dyn Fn() -> String + Send + Sync> {
            let db = self.dir.path().join(store::FILE);
            Arc::new(move || {
                let read = rusqlite::Connection::open_with_flags(&db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
                let stored: Vec<u8> = read.query_row("SELECT refresh FROM chatgpt_login WHERE id = 1", [], |r| r.get(0)).unwrap();
                String::from_utf8(stored).unwrap()
            })
        }

        pub fn column(&self, name: &str) -> rusqlite::types::Value {
            self.broker.inner.store(|db| db.query_row(&format!("SELECT {name} FROM chatgpt_login WHERE id = 1"), [], |r| r.get(0))).ok().unwrap()
        }

        /// Another writer's newer grant.
        pub fn overwrite(&self, refresh: &str, generation: i64) {
            let sql = "UPDATE chatgpt_login SET refresh = ?1, generation = ?2 WHERE id = 1";
            self.broker.inner.store(|db| db.execute(sql, rusqlite::params![refresh.as_bytes(), generation])).ok().unwrap();
        }

        /// Holds an exclusive lock on the file from a second connection, so every write the
        /// broker tries answers busy, until the returned connection drops.
        pub fn lock_file(&self) -> rusqlite::Connection {
            let other = rusqlite::Connection::open(self.dir.path().join(store::FILE)).unwrap();
            other.execute_batch("BEGIN EXCLUSIVE").unwrap();
            other
        }

        /// Forgets the access token, as a restart would, keeping everything else.
        pub async fn drop_access(&self, expires_in: Option<i64>) {
            if let BrokerState::SignedIn { family, .. } = &mut self.broker.inner.core.lock().await.state {
                match expires_in {
                    None => family.access = None,
                    Some(s) => family.access.as_mut().expect("an access token").expires_at = OffsetDateTime::now_utc() + time::Duration::seconds(s),
                }
            }
        }

        pub async fn refreshing(&self) -> &'static str {
            match &self.broker.inner.core.lock().await.state {
                BrokerState::SignedIn { family, .. } => match family.refreshing {
                    Refreshing::No => "no",
                    Refreshing::Running { .. } => "running",
                    Refreshing::Pending { .. } => "pending",
                    Refreshing::Stopped => "stopped",
                    Refreshing::Unsaved { .. } => "unsaved",
                },
                _ => "not signed in",
            }
        }

        /// Waits until no refresh is running. The fake holds an answer's new tokens before
        /// the broker has settled them.
        pub async fn settled(&self) {
            for _ in 0..1500 {
                if self.refreshing().await != "running" {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("the refresh never settled");
        }

        pub async fn until(&self, what: &str, mut f: impl FnMut(&Self) -> bool) {
            for _ in 0..1500 {
                if f(self) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("{what} never happened");
        }
    }
}

#[cfg(test)]
mod storage {
    use super::*;
    use zeroize::Zeroizing;

    /// A plain build's tests never read a key.
    pub(super) struct NoKey;

    impl KeyStore for NoKey {
        fn key(&self, _create: bool) -> Result<Zeroizing<[u8; 32]>, KeyError> {
            Err(KeyError::Locked)
        }
    }

    pub(super) fn broker(dir: &Path, cfg: PlanConfig) -> ChatgptBroker {
        ChatgptBroker::new(BrokerStore { dir: dir.into() }, Box::new(NoKey), Box::leak(Box::new(cfg)), Arc::default(), None)
    }

    #[test]
    fn a_wrapped_ciphertext_copied_from_another_row_or_generation_fails_to_open() {
        let key = attempt::random::<32>();
        let host = attempt::host_id();
        let sealed = keys::seal(&key, &host, 7, &Secret::new("eyJrefresh.fake".into()));
        assert_eq!(keys::open(&key, &host, 7, &sealed).map(|s| s.expose().to_string()), Some("eyJrefresh.fake".into()));
        assert!(keys::open(&key, &attempt::host_id(), 7, &sealed).is_none(), "another row's host id");
        assert!(keys::open(&key, &host, 8, &sealed).is_none(), "another generation");
        assert!(keys::open(&attempt::random::<32>(), &host, 7, &sealed).is_none(), "another key");
        let again = keys::seal(&key, &host, 7, &Secret::new("eyJrefresh.fake".into()));
        assert_ne!(again[..12], sealed[..12], "a fresh nonce on every write");
        let mut flipped = sealed.clone();
        flipped[20] ^= 1;
        assert!(keys::open(&key, &host, 7, &flipped).is_none(), "the tag covers the ciphertext");
    }

    /// Row 20's throwaway item, in a keychain file this test makes with a random password and
    /// deletes; the user's keychains are never searched. User interaction is off, so a call that
    /// would prompt fails at once, and every call also runs under a deadline.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_keychain_makes_reads_and_misses_its_key_in_a_keychain_file_the_test_made() {
        use security_framework::os::macos::keychain::{CreateOptions, SecKeychain};
        let _no_prompt = SecKeychain::disable_user_interaction().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("alethio-grant-test.keychain-db");
        let file = CreateOptions::new().password(&attempt::random_text()).create(&path).unwrap();
        let keys = Arc::new(Keychain::in_file(file.clone()));
        let read = |create: bool| {
            let (keys, (tx, rx)) = (keys.clone(), std::sync::mpsc::channel());
            std::thread::spawn(move || tx.send(keys.key(create).map(|k| *k)));
            rx.recv_timeout(Duration::from_secs(10)).expect("the Keychain answered without a prompt")
        };
        assert_eq!(read(false), Err(KeyError::Gone), "no item yet");
        let made = read(true).unwrap();
        assert_eq!(read(false), Ok(made));
        assert_eq!(read(true), Ok(made), "create reads the item it finds");
        let (_, item) = file.find_generic_password("Alethio node grant key", "alethio-node").unwrap();
        item.delete();
        assert_eq!(read(false), Err(KeyError::Gone));
        let deleted = std::process::Command::new("security").arg("delete-keychain").arg(&path).status().unwrap();
        assert!(deleted.success() && !path.exists());
    }

    /// The Cloudflare key (docs/CLOUDFLARE-COMPUTE.md §2.3) through the same Keychain, in a
    /// keychain file this test makes and deletes: its own item, so forgetting it leaves the grant's.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_cloudflare_key_is_its_own_item_made_read_and_forgotten_in_a_keychain_file_the_test_made() {
        use crate::cloudflare::keychain::Keys;
        use security_framework::os::macos::keychain::{CreateOptions, SecKeychain};
        let _no_prompt = SecKeychain::disable_user_interaction().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("alethio-cloudflare-test.keychain-db");
        let file = CreateOptions::new().password(&attempt::random_text()).create(&path).unwrap();
        let (cf, grant) = (Keychain::cloudflare_in_file(file.clone()), Keychain::in_file(file.clone()));
        assert_eq!(Keys::key(&cf, false).unwrap_err(), KeyError::Gone);
        let granted = KeyStore::key(&grant, true).unwrap();
        let made = Keys::key(&cf, true).unwrap();
        assert_ne!(*made, *granted, "two items, two keys");
        assert_eq!(*Keys::key(&cf, false).unwrap(), *made);
        assert!(file.find_generic_password(Keychain::CLOUDFLARE, Keychain::ACCOUNT).is_ok());
        Keys::forget(&cf).unwrap();
        assert_eq!(Keys::key(&cf, false).unwrap_err(), KeyError::Gone);
        Keys::forget(&cf).unwrap();
        assert_eq!(*KeyStore::key(&grant, false).unwrap(), *granted, "the grant's item is untouched");
        let deleted = std::process::Command::new("security").arg("delete-keychain").arg(&path).status().unwrap();
        assert!(deleted.success() && !path.exists());
    }

    #[tokio::test]
    async fn the_brokers_connection_has_fullfsync_on() {
        let dir = tempfile::tempdir().unwrap();
        let b = broker(dir.path(), PlanConfig::bundled());
        assert_eq!(b.start().await, GrantPresence::None);
        let pragma = |name: &str| b.inner.store(|db| db.pragma_query_value(None, name, |r| r.get::<_, rusqlite::types::Value>(0))).ok();
        use rusqlite::types::Value::{Integer, Text};
        assert_eq!(pragma("fullfsync"), Some(Integer(1)));
        assert_eq!(pragma("checkpoint_fullfsync"), Some(Integer(1)));
        assert_eq!(pragma("secure_delete"), Some(Integer(1)));
        assert_eq!(pragma("journal_mode"), Some(Text("delete".into())));
        assert_eq!(pragma("synchronous"), Some(Integer(2)), "FULL");
        assert_eq!(pragma("temp_store"), Some(Integer(2)), "MEMORY");
    }

    #[test]
    fn the_bearer_header_is_marked_sensitive_and_secret_is_zeroize_on_drop() {
        fn zeroized_on_drop<T: zeroize::ZeroizeOnDrop>() {}
        zeroized_on_drop::<Secret>();
        let bearer = Secret::new("eyJaccess.fake".into()).bearer().unwrap();
        assert_eq!(bearer, "Bearer eyJaccess.fake");
        assert!(bearer.is_sensitive());
        assert!(format!("{bearer:?}").contains("Sensitive") && !format!("{bearer:?}").contains("eyJaccess"));
    }
}

#[cfg(test)]
mod signout {
    use super::*;

    #[tokio::test]
    async fn sign_out_refuses_new_sends_before_it_revokes() {
        let dir = tempfile::tempdir().unwrap();
        let b = storage::broker(dir.path(), PlanConfig::bundled());
        b.start().await;
        let registration = Registration { client_id: IssuedClientId("oaiapp_x".into()), issuer: Issuer("https://auth.openai.com".into()) };
        let family = TokenFamily::stored(Secret::new("eyJrefresh.fake".into()), 1, vec![], Refreshing::Stopped);
        b.inner.core.lock().await.state = BrokerState::SignedIn { registration, family };
        let send = || b.send(PlanCall::Models, futures::future::AbortHandle::new_pair().1);
        assert_eq!(send().await.err(), Some(BrokerError::Unavailable), "stopped, with no access token: nothing is sent, and no refresh can start against the real issuer");
        let gate = Mutex::new(());
        assert!(b.begin_sign_out(SignOutOpts::default(), &LaunchGuard(gate.lock().await)).await.is_ok());
        assert_eq!(send().await.err(), Some(BrokerError::SigningOut));
        let held = matches!(&b.inner.core.lock().await.state, BrokerState::SigningOut { refresh, .. } if refresh.expose() == "eyJrefresh.fake");
        assert!(held, "the token is still held to revoke: no revocation has run");
        assert_eq!((b.login_state(), b.on()), (LoginState::SignedOut, true));
    }
}
