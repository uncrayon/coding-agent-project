//! The ChatGPT broker (M5.2 §1.7), the one holder and refresher of the node's ChatGPT grant.
//! B1a builds sign-in; storage, refresh and send arrive with B1b to B2b.

mod attempt;
mod idtoken;
mod pinned;

use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use alethio_protocol::{LoginRefusal, LoginState};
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
use pinned::{Endpoints, PinnedClient};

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
    revoke: bool,
    forget: bool,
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
pub struct Issuer(#[allow(dead_code, reason = "B1b stores it")] String);

/// HMAC-SHA256 of the verified ID token's `sub` under `HostIdentity`'s `digest_key`.
#[derive(PartialEq, Eq)]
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
}

impl Drop for Secret {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

/// The broker's own token set. The access token lives only here, in memory.
#[allow(dead_code, reason = "B1c's refresh and send read the family")]
struct TokenFamily {
    access: Option<Access>,
    refresh: Secret,
    generation: u64,
    scopes: Vec<String>,
}

#[allow(dead_code, reason = "B1c's refresh and send read it")]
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
    SignedOut { registration: Option<Registration> },
    /// `prior` is the whole state the attempt came from; a cancel, timeout or failure restores it.
    SigningIn { prior: Box<BrokerState>, attempt: Attempt },
    SignedIn { registration: Registration, family: TokenFamily },
    /// `send` refuses; sign-out is running and holds the token it must revoke.
    SigningOut { registration: Registration, refresh: Secret },
    /// Tokens cleared, registration kept. `reregister` after `invalid_client`.
    Expired { registration: Registration, reregister: bool },
    /// The refresh token is kept only to revoke it at sign-out.
    NotEligible { registration: Registration, refresh: Secret },
    #[allow(dead_code, reason = "B1b's storage makes it")]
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
            Self::Locked { .. } => LoginState::Unavailable,
        }
    }

    fn refusal(&self) -> Result<(), LoginRefusal> {
        match self {
            Self::SignedOut { .. } | Self::Expired { .. } => Ok(()),
            Self::SignedIn { .. } | Self::NotEligible { .. } | Self::Locked { .. } => Err(LoginRefusal::AlreadySignedIn),
            Self::SigningIn { .. } | Self::SigningOut { .. } => Err(LoginRefusal::Busy),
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

struct Core {
    state: BrokerState,
    /// Beside the state, not inside it: no state change replaces it.
    identity: Option<HostIdentity>,
    attempts: u64,
}

impl Core {
    fn current(&self, id: u64) -> bool {
        matches!(&self.state, BrokerState::SigningIn { attempt, .. } if attempt.id == id)
    }

    /// Ends attempt `id` if it is still the current one, putting back what `then` makes of `prior`.
    fn end_attempt(&mut self, id: u64, then: impl FnOnce(BrokerState) -> BrokerState) -> bool {
        if !self.current(id) {
            return false;
        }
        let BrokerState::SigningIn { prior, .. } = std::mem::replace(&mut self.state, BrokerState::SignedOut { registration: None }) else {
            unreachable!("current() matched SigningIn")
        };
        self.state = then(*prior);
        true
    }
}

struct Inner {
    core: Mutex<Core>,
    snapshot: watch::Sender<LoginState>,
    on: AtomicBool,
    cfg: &'static PlanConfig,
    redactor: Arc<Redactor>,
    pinned: PinnedClient,
    agent_name: String,
}

#[derive(serde::Deserialize)]
struct RegistrationFile {
    client_id: String,
    host_id: String,
}

/// `--registration <file>`: the issued client id and the host id the probe and live leg share.
fn read_registration(path: &Path) -> Option<(IssuedClientId, HostId)> {
    let file: RegistrationFile = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    let client_id = IssuedClientId::parse(&file.client_id)?;
    file.host_id.starts_with("urn:uuid:").then_some((client_id, HostId(file.host_id)))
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
}

fn failed(why: SignInError) -> SignInStep {
    SignInStep::Failed { why, revoke_failed: false }
}

fn exchange(code: &str) -> SignInError {
    SignInError::Exchange { code: code.to_string() }
}

pub struct ChatgptBroker {
    inner: Arc<Inner>,
    #[allow(dead_code, reason = "B1b's login.sqlite lives here")]
    store: BrokerStore,
    #[allow(dead_code, reason = "B1b wraps the grant with it")]
    keys: Box<dyn KeyStore>,
}

impl ChatgptBroker {
    /// `test` is `TestHooks`' parsed `ALETHIO_TEST_OPENAI` and `--registration`, `None` in a
    /// release build. `keys` is the macOS Keychain or a test fake.
    pub fn new(store: BrokerStore, keys: Box<dyn KeyStore>, cfg: &'static PlanConfig, redactor: Arc<Redactor>, test: Option<TestOpenai>) -> Self {
        let pinned = PinnedClient::new(&cfg.issuer, &cfg.api_base, test.as_ref().and_then(|t| t.openai.as_deref()));
        let (registration, identity) = match test.as_ref().and_then(|t| t.registration.as_deref()).and_then(read_registration) {
            Some((client_id, host_id)) => (Some(Registration { client_id, issuer: Issuer(pinned.issuer().to_string()) }), Some(HostIdentity::new(host_id))),
            None => (None, None),
        };
        #[derive(serde::Deserialize)]
        struct Product {
            name: String,
        }
        let product: Product = serde_json::from_str(include_str!("../../../../product.json")).expect("product.json parses");
        let inner = Inner {
            core: Mutex::new(Core { state: BrokerState::SignedOut { registration }, identity, attempts: 0 }),
            snapshot: watch::channel(LoginState::SignedOut).0,
            on: AtomicBool::new(false),
            cfg,
            redactor,
            pinned,
            agent_name: product.name,
        };
        Self { inner: Arc::new(inner), store, keys }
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
        self.inner.on.load(Ordering::SeqCst)
    }

    /// Sync: reads a `watch` snapshot the state mutex publishes on every change.
    pub fn login_state(&self) -> LoginState {
        *self.inner.snapshot.borrow()
    }

    /// Admits, enters `SigningIn` with the listener bound and the host identity made, and
    /// streams `OpenBrowser` then the attempt's end. Refusals by state come back as `Err`.
    pub async fn sign_in(&self, c: Consent, admission: Arc<dyn SignInAdmission>) -> Result<impl Stream<Item = SignInStep>, LoginRefusal> {
        let (tx, rx) = mpsc::unbounded();
        if !c.background_use {
            let _ = tx.unbounded_send(failed(SignInError::Denied));
            return Ok(rx);
        }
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
        let host_id = core.identity.get_or_insert_with(|| HostIdentity::new(HostId(attempt::host_id()))).host_id.0.clone();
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
        let prior = std::mem::replace(&mut core.state, BrokerState::SignedOut { registration: None });
        core.state = BrokerState::SigningIn { prior: Box::new(prior), attempt: Attempt { id, _stop: stop } };
        inner.publish(&core);
        drop(core);
        drop(gate);
        let _ = tx.unbounded_send(SignInStep::OpenBrowser { url });
        let run = Run { id, admission, listener, endpoints, verifier, state, nonce, redirect_uri, reused, deadline, stopped };
        let inner = inner.clone();
        tokio::spawn(async move {
            let step = inner.attempt(run).await;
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
    /// B1a's in-memory form; B1b adds the store, the marker and Sign out anyway.
    pub async fn begin_sign_out(&self, o: SignOutOpts, gate: &LaunchGuard<'_>) -> Result<SignOutTicket, SignOutError> {
        let _ = gate;
        let mut core = self.inner.core.lock().await;
        if let BrokerState::SigningIn { attempt, .. } = &core.state {
            let id = attempt.id;
            core.end_attempt(id, |prior| prior);
        }
        let state = std::mem::replace(&mut core.state, BrokerState::SignedOut { registration: None });
        let (state, result) = match state {
            BrokerState::SignedIn { registration, family } => (BrokerState::SigningOut { registration, refresh: family.refresh }, Ok(true)),
            BrokerState::NotEligible { registration, refresh } => (BrokerState::SigningOut { registration, refresh }, Ok(true)),
            BrokerState::Expired { registration, reregister } => (BrokerState::SignedOut { registration: (!reregister).then_some(registration) }, Ok(false)),
            s @ BrokerState::SignedOut { .. } => (s, Ok(false)),
            s @ BrokerState::SigningOut { .. } => (s, Err(SignOutError::Busy)),
            s @ BrokerState::Locked { .. } => (s, Err(SignOutError::Locked)),
            BrokerState::SigningIn { .. } => unreachable!("ended above"),
        };
        core.state = state;
        if o.forget_registration && result.is_ok() {
            forget(&mut core);
        }
        self.inner.publish(&core);
        result.map(|revoke| SignOutTicket { revoke, forget: o.forget_registration })
    }

    /// Steps 2 to 5 after the sessions stopped: revoke, then forget the tokens. No gate held.
    pub async fn finish_sign_out(&self, t: SignOutTicket) -> Result<(), SignOutError> {
        if !t.revoke {
            return Ok(());
        }
        let held = match &self.inner.core.lock().await.state {
            BrokerState::SigningOut { registration, refresh } => Some((registration.client_id.clone(), Secret::new(refresh.expose().to_string()))),
            _ => None,
        };
        let revoked = match &held {
            Some((client_id, refresh)) => match self.inner.pinned.endpoints().await {
                Ok(endpoints) => self.inner.revoke(&endpoints, client_id, refresh).await,
                Err(_) => false,
            },
            None => false,
        };
        let mut core = self.inner.core.lock().await;
        if let BrokerState::SigningOut { .. } = core.state {
            let registration = std::mem::replace(&mut core.state, BrokerState::SignedOut { registration: None }).registration();
            core.state = BrokerState::SignedOut { registration };
            if t.forget {
                forget(&mut core);
            }
            self.inner.publish(&core);
        }
        if revoked { Ok(()) } else { Err(SignOutError::RevokeFailed) }
    }

    /// A new value on every state change: `Logins` drives the offers and the stops from it.
    pub fn changes(&self) -> watch::Receiver<LoginState> {
        self.inner.snapshot.subscribe()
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

/// `--forget-registration`: the client id and the bound account.
fn forget(core: &mut Core) {
    if let BrokerState::SignedOut { registration } = &mut core.state {
        *registration = None;
    }
    if let Some(identity) = &mut core.identity {
        identity.account = None;
    }
}

impl Inner {
    fn publish(&self, core: &Core) {
        self.on.store(!matches!(core.state, BrokerState::SignedOut { .. }), Ordering::SeqCst);
        self.snapshot.send_replace(core.state.login_state());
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
        let Run { id, admission, listener, endpoints, verifier, state, nonce, redirect_uri, reused, deadline, stopped } = run;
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
        let identity = core.identity.as_mut().expect("made before the URL went out");
        let digest = identity.digest(&sub);
        let rebinds = reused.is_none() && cfg.account_binding == AccountBinding::PerClient;
        if !rebinds && identity.account.as_ref().is_some_and(|bound| *bound != digest) {
            drop(core);
            drop(gate);
            return abandon(SignInError::OtherAccount).await;
        }
        identity.account = Some(digest);
        let registration = Registration { client_id: client_id.clone(), issuer: Issuer(self.pinned.issuer().to_string()) };
        core.state = if scopes.contains(&cfg.plan_scope) {
            let access = Access { token: access, expires_at: OffsetDateTime::now_utc() + time::Duration::seconds(expires_in), earliest_refresh_at: None };
            BrokerState::SignedIn { registration, family: TokenFamily { access: Some(access), refresh, generation: 0, scopes } }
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
        if self.cfg.same_host_reregistration == Reregistration::Refused
            && let Some(identity) = &mut core.identity
        {
            identity.host_id = HostId(attempt::host_id());
        }
        self.publish(&core);
    }
}

/// `Locked` needs B1b's stored row to reach from outside, so its part of this item is here.
#[cfg(test)]
mod signin {
    use super::*;
    use crate::logins::AdmitGuard;
    use futures::future::BoxFuture;

    struct NeverAdmits;

    impl SignInAdmission for NeverAdmits {
        fn admit(&self) -> BoxFuture<'_, Result<AdmitGuard, LoginRefusal>> {
            Box::pin(async { Err(LoginRefusal::Unavailable) })
        }

        fn cancelled(&self) -> BoxFuture<'static, LoginRefusal> {
            Box::pin(futures::future::pending())
        }
    }

    #[tokio::test]
    async fn sign_in_from_signed_in_not_eligible_or_locked_is_already_signed_in() {
        let dir = tempfile::tempdir().unwrap();
        let broker = ChatgptBroker::new(BrokerStore { dir: dir.path().into() }, Box::new(Keychain), Box::leak(Box::new(PlanConfig::bundled())), Arc::default(), None);
        for gone in [false, true] {
            let registration = Registration { client_id: IssuedClientId("oaiapp_x".into()), issuer: Issuer(broker.inner.pinned.issuer().into()) };
            broker.inner.core.lock().await.state = BrokerState::Locked { registration, gone };
            let refused = broker.sign_in(Consent { background_use: true }, Arc::new(NeverAdmits)).await.err();
            assert_eq!(refused, Some(LoginRefusal::AlreadySignedIn), "locked, gone {gone}");
        }
    }
}

