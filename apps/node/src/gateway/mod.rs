//! The model gateway (M2 §1.8): pass-through to the provider a model routes to, with the
//! provider key added here and nowhere else, a tee that reads usage from the response, and one
//! `model_call` event per request, priced from `pricing.json`.

pub mod leases;
pub mod limits;
pub mod plan;
pub mod pricing;
pub mod wire;

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::collections::HashSet;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use alethio_protocol::*;
use bytes::Bytes;
use futures::StreamExt as _;
use futures::future::AbortHandle;
use http::{HeaderMap, HeaderValue, Response, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc, watch};

use crate::local_http::{Body, full, json_response, streaming};
use crate::logins::chatgpt::{BrokerError, ChatgptBroker, PlanCall, PlanHeaders, PlanModel};
use crate::mapping::fit;
use crate::outbox::{Draft, Store, now_rfc3339};
use crate::secrets::ProviderSecrets;
use crate::tokens::{Grant, TokenRoute, Tokens, lock_recover};
use pricing::PriceTable;
use wire::{SseReader, invariant, request_tools, spec};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyHeader {
    Bearer,
    XApiKey,
}

/// How a provider's calls are authorized: a stored key in a header, or the ChatGPT broker's
/// bearer (`openai-chatgpt`, M5.2 §1.8), which no keyed send ever adds.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(from = "AuthName")]
pub enum ProviderAuth {
    Key(KeyHeader),
    Brokered,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum AuthName {
    Bearer,
    XApiKey,
    Brokered,
}

impl From<AuthName> for ProviderAuth {
    fn from(n: AuthName) -> Self {
        match n {
            AuthName::Bearer => ProviderAuth::Key(KeyHeader::Bearer),
            AuthName::XApiKey => ProviderAuth::Key(KeyHeader::XApiKey),
            AuthName::Brokered => ProviderAuth::Brokered,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct ProviderRoute {
    pub id: ProviderId,
    pub base: BTreeMap<Wire, String>,
    pub auth: ProviderAuth,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ModelRoute {
    pub id: String,
    pub provider: ProviderId,
    pub upstream_model: String,
    #[serde(default)]
    pub display_name: Option<String>,
    pub price_id: Option<String>,
    /// From the provider's documentation (`source`, `as_of` in the JSON); carry-over d.
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub max_output_tokens: Option<u64>,
}

/// A model name a harness sends on its own; mapped to the session's model.
#[derive(Clone, Debug, Deserialize)]
pub struct HelperRule {
    pub harness: HarnessId,
    /// `*` matches any run of characters.
    pub pattern: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct GatewayProfile {
    pub providers: Vec<ProviderRoute>,
    pub models: Vec<ModelRoute>,
    pub helper_models: Vec<HelperRule>,
}

impl GatewayProfile {
    pub fn bundled() -> Self {
        Self::parse(include_str!("../../data/gateway-profile.json")).expect("bundled gateway-profile.json loads")
    }

    pub fn parse(text: &str) -> Result<Self, String> {
        serde_json::from_str(text).map_err(|e| e.to_string())
    }

    /// On a Cloudflare machine (docs/CLOUDFLARE-COMPUTE.md §3): each provider base over plain HTTP
    /// to the same host, which the relay Worker intercepts on the container's own machine and sends
    /// on over HTTPS with the key added. The container holds no key and needs no interception CA.
    pub fn over_relay(mut self) -> Self {
        for p in &mut self.providers {
            for url in p.base.values_mut() {
                if let Some(rest) = url.strip_prefix("https://") {
                    *url = format!("http://{rest}");
                }
            }
        }
        self
    }

    fn provider(&self, id: &ProviderId) -> Option<&ProviderRoute> {
        self.providers.iter().find(|p| &p.id == id)
    }

    /// A keyed gateway model by id, or a helper name of this harness mapped to the session's
    /// model.
    fn keyed(&self, requested: &str, grant: &Grant) -> Option<&ModelRoute> {
        let by_id = |id: &str| self.models.iter().find(|m| m.id == id);
        by_id(requested).or_else(|| self.helper(requested, grant).then(|| grant.models.first().and_then(|m| by_id(m))).flatten())
    }

    fn helper(&self, requested: &str, grant: &Grant) -> bool {
        self.helper_models.iter().any(|h| h.harness == grant.harness && glob(&h.pattern, requested))
    }

    /// The provider whose calls the ChatGPT broker sends (`openai-chatgpt`).
    fn brokered(&self) -> Option<&ProviderRoute> {
        self.providers.iter().find(|p| p.auth == ProviderAuth::Brokered)
    }
}

/// The plan route, once `set_plan` ran.
struct PlanRoute {
    broker: Arc<ChatgptBroker>,
    plan: &'static plan::PlanConfig,
    /// Weak: the supervisor owns the gateway.
    turns: Weak<dyn TurnSink>,
    sessions: Mutex<HashMap<SessionId, PlanSession>>,
    hourly: Mutex<plan::Hourly>,
    pause: Arc<Mutex<plan::Pause>>,
}

/// The broker states in which no grant is held to call with: the pause belongs to a grant.
fn grant_gone(state: LoginState) -> bool {
    matches!(state, LoginState::SignedOut | LoginState::Expired | LoginState::NotEligible)
}

/// A plan call the pause let through. However the call ends, it settles the pause once, so a
/// probe's slot is released on an answer, an error, a truncated stream, a cancel or an abort.
struct Admitted {
    pause: Arc<Mutex<plan::Pause>>,
    broker: Arc<ChatgptBroker>,
    probe: Option<u64>,
    settled: bool,
}

impl Admitted {
    /// Settles the pause and answers the `Retry-After` a paused call now gets. A usage limit
    /// that arrives once the grant is gone starts no pause.
    fn settle(&mut self, end: plan::Settle) -> Option<u64> {
        self.settled = true;
        let end = if grant_gone(self.broker.login_state()) { plan::Settle::Other } else { end };
        let mut pause = lock_recover(&self.pause);
        let now = Instant::now();
        pause.settle(self.probe, end, now);
        pause.retry_after(now)
    }
}

impl Drop for Admitted {
    fn drop(&mut self) {
        if !self.settled {
            lock_recover(&self.pause).settle(self.probe, plan::Settle::Other, Instant::now());
        }
    }
}

/// A session's calls in its running turn, and its in-flight slots.
struct PlanSession {
    turn: plan::TurnCalls,
    slots: Arc<tokio::sync::Semaphore>,
}

impl PlanRoute {
    /// A plan model by the broker's cache, in §1.5's order: an exact slug the grant names; else
    /// a helper name of this harness (a profile glob, or a configured helper slug the account
    /// does not list) as the session's model; else the listed slug, which the scope check
    /// then refuses. With the cache empty (the broker is not signed in, or its models fetch
    /// failed) a granted slug still resolves, so the call gets the broker's own answer.
    fn resolve(&self, provider: &ProviderId, profile: &GatewayProfile, requested: &str, grant: &Grant) -> Option<ModelRoute> {
        let listed = self.broker.models();
        let unlisted = |slug: &str| PlanModel { slug: slug.into(), display_name: slug.into(), context_window: 0, max_output: 0 };
        let route = |slug: &str| listed.iter().find(|m| m.slug == slug).cloned().or_else(|| (listed.is_empty() && grant.models.iter().any(|m| m == slug)).then(|| unlisted(slug))).map(|m| plan_route(provider, &m));
        if grant.models.iter().any(|m| m == requested)
            && let Some(r) = route(requested)
        {
            return Some(r);
        }
        let configured = self.plan.helper_models.get(grant.harness.as_str()).is_some_and(|h| h.iter().any(|s| s == requested));
        if configured && route(requested).is_none() {
            log_once(format!("plan_helper_unlisted {requested}"));
        }
        if configured || profile.helper(requested, grant) {
            return grant.models.first().and_then(|m| route(m));
        }
        route(requested)
    }

    /// Calls `fail_turn` when this answer fails the session's running turn: once a turn, and a
    /// transient answer only at the `unavailable_fail_after`-th.
    fn fail(&self, session: &SessionId, turn: Option<u64>, row: &plan::Row) {
        let Some(turn) = turn else { return };
        let fails = self.session(session, |s| s.turn.fails(turn, row, self.plan.unavailable_fail_after));
        if let (true, Some(why), Some(sink)) = (fails, row.failure.clone(), self.turns.upgrade()) {
            let session = session.clone();
            tokio::spawn(async move { sink.fail_turn(&session, why).await });
        }
    }

    fn session<T>(&self, session: &SessionId, f: impl FnOnce(&mut PlanSession) -> T) -> T {
        let mut sessions = lock_recover(&self.sessions);
        let caps = &self.plan.caps;
        f(sessions.entry(session.clone()).or_insert_with(|| PlanSession { turn: Default::default(), slots: Arc::new(tokio::sync::Semaphore::new(caps.max_inflight_per_session as usize)) }))
    }

    /// Counts a call going upstream toward the per-turn cap and the node's hourly window, or
    /// answers the cap it is over. Only a call that goes upstream counts.
    fn take(&self, session: &SessionId, turn: u64) -> Result<(), (plan::Ending, Option<u64>)> {
        let caps = &self.plan.caps;
        if !self.session(session, |s| s.turn.take(turn, caps.max_calls_per_turn)) {
            return Err((plan::Ending::TurnCap, None));
        }
        if let Err(free) = lock_recover(&self.hourly).take(Instant::now(), caps.max_calls_per_hour_node) {
            self.session(session, |s| s.turn.give_back(turn));
            let secs = free.as_secs_f64().ceil().max(1.0) as u64;
            return Err((plan::Ending::HourlyCap { until: rfc3339_in(secs) }, Some(secs)));
        }
        Ok(())
    }

    /// Lets a call through the usage-limit pause, or answers the pause's end as said and its
    /// `Retry-After`.
    fn admit(&self) -> Result<Admitted, (Option<String>, u64)> {
        match lock_recover(&self.pause).admit(Instant::now()) {
            plan::Admit::Go(probe) => Ok(Admitted { pause: self.pause.clone(), broker: self.broker.clone(), probe, settled: false }),
            plan::Admit::Paused { retry_after_s, until } => Err((until, retry_after_s)),
        }
    }

    /// A counted call the broker never sent.
    fn give_back(&self, session: &SessionId, turn: u64) {
        self.session(session, |s| s.turn.give_back(turn));
        lock_recover(&self.hourly).give_back();
    }
}

/// What a plan call's stream needs to end it by §1.8's table.
struct PlanTail {
    turn: u64,
    request_id: Option<String>,
    /// The session's in-flight slot, held until the stream ends.
    _slot: tokio::sync::OwnedSemaphorePermit,
    admitted: Admitted,
}

/// `Retry-After` in whole seconds, at least 1, as OpenAI sent it.
fn retry_after(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let s: f64 = headers.get(http::header::RETRY_AFTER)?.to_str().ok()?.trim().parse().ok()?;
    (s.is_finite() && s >= 0.0).then(|| (s.ceil() as u64).max(1))
}

/// RFC 3339, whole seconds, `secs` from now.
fn rfc3339_in(secs: u64) -> String {
    let at = time::OffsetDateTime::now_utc().replace_nanosecond(0).expect("0 is a valid nanosecond") + time::Duration::seconds(secs.min(i64::MAX as u64) as i64);
    at.format(&time::format_description::well_known::Rfc3339).unwrap_or_else(|_| now_rfc3339())
}

fn plan_route(provider: &ProviderId, m: &PlanModel) -> ModelRoute {
    ModelRoute { id: m.slug.clone(), provider: provider.clone(), upstream_model: m.slug.clone(), display_name: None, price_id: None, context_window: Some(m.context_window), max_output_tokens: Some(m.max_output) }
}

/// Prints a node-log line the first time this process sees it.
fn log_once(line: String) {
    static SEEN: Mutex<Option<HashSet<String>>> = Mutex::new(None);
    if lock_recover(&SEEN).get_or_insert_default().insert(line.clone()) {
        eprintln!("{line}");
    }
}

/// The plan route's answer body: a code and fixed words, never a token or an upstream body.
fn plan_error(code: &str) -> Value {
    json!({"error": {"type": "alethio_plan", "code": code, "message": plan::message(code)}})
}

/// The one `response.failed` event the harness gets in place of upstream's.
fn failed_event(code: &str) -> Bytes {
    let data = json!({"type": "response.failed", "response": {"object": "response", "status": "failed", "error": plan_error(code)["error"]}});
    Bytes::from(format!("event: response.failed\ndata: {data}\n\n"))
}

/// OpenAI's request id, when it reads as one: the person quotes it to OpenAI.
fn request_id(headers: &reqwest::header::HeaderMap) -> Option<String> {
    let id = headers.get("x-request-id")?.to_str().ok()?;
    (!id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')).then(|| id.to_string())
}

/// At most `limit` bytes of an upstream error body; the rest is never read.
async fn head(resp: reqwest::Response, limit: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut body = resp.bytes_stream();
    while out.len() < limit
        && let Some(Ok(chunk)) = body.next().await
    {
        out.extend_from_slice(&chunk[..chunk.len().min(limit - out.len())]);
    }
    out
}

/// A plan request's headers (§1.8): the allowlisted application headers, and the
/// `accept-encoding: identity` every upstream call gets. The broker adds `authorization`, and
/// the HTTP client `host` and `content-length`.
fn plan_headers(inbound: &HeaderMap, allow: &plan::RequestHeaders) -> PlanHeaders {
    let mut out = HeaderMap::new();
    for name in allow.pass.iter().filter_map(|n| http::HeaderName::from_bytes(n.as_bytes()).ok()) {
        for v in inbound.get_all(&name) {
            out.append(name.clone(), v.clone());
        }
    }
    for (name, value) in &allow.set {
        if let (Ok(name), Ok(value)) = (http::HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value.replace("{version}", env!("CARGO_PKG_VERSION")))) {
            out.insert(name, value);
        }
    }
    out.insert(http::header::ACCEPT_ENCODING, HeaderValue::from_static("identity"));
    PlanHeaders(out)
}

/// An inbound body the gateway cannot read as sent: one with a `content-encoding` other than
/// `identity`.
fn encoded(headers: &HeaderMap) -> bool {
    headers.get_all(http::header::CONTENT_ENCODING).iter().any(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"))
}

fn glob(pattern: &str, s: &str) -> bool {
    match pattern.split_once('*') {
        None => pattern == s,
        Some((head, rest)) => s.strip_prefix(head).is_some_and(|tail| (0..=tail.len()).any(|i| tail.is_char_boundary(i) && glob(rest, &tail[i..]))),
    }
}

/// `--gateway-test-limits max_calls=<n>,max_output_tokens=<n>`. Off in product use.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TestLimits {
    pub max_calls: u32,
    pub max_output_tokens: u64,
}

impl std::str::FromStr for TestLimits {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        let mut limits = TestLimits { max_calls: u32::MAX, max_output_tokens: u64::MAX };
        for part in s.split(',') {
            match part.split_once('=') {
                Some(("max_calls", v)) => limits.max_calls = v.parse().map_err(|_| format!("bad max_calls {v:?}"))?,
                Some(("max_output_tokens", v)) => limits.max_output_tokens = v.parse().map_err(|_| format!("bad max_output_tokens {v:?}"))?,
                _ => return Err(format!("bad test limit {part:?}")),
            }
        }
        Ok(limits)
    }
}

/// Request headers forwarded upstream. Everything else is dropped, inbound auth included.
const FORWARD: [&str; 7] = ["content-type", "accept", "anthropic-version", "anthropic-beta", "openai-beta", "user-agent", "idempotency-key"];
const MAX_BODY_TEE: usize = 16 << 20;

/// Per-session in-flight accounting for `drain`.
struct Calls {
    inflight: AtomicUsize,
    count: AtomicU32,
    idle: Notify,
    cut: watch::Sender<bool>,
    api_slot: Arc<tokio::sync::Semaphore>,
}

/// What the plan route needs. `Gateway::new` is unchanged; main.rs calls `set_plan` once, after
/// the supervisor exists. Until then, and in every test that does not call it, the gateway has
/// no plan route.
pub struct PlanDeps {
    pub broker: Arc<crate::logins::chatgpt::ChatgptBroker>,
    pub plan: &'static plan::PlanConfig,
    pub turns: Arc<dyn TurnSink>,
}

/// The supervisor, as the plan route sees it.
pub trait TurnSink: Send + Sync {
    fn fail_turn(&self, session: &SessionId, why: LoginFailure) -> futures::future::BoxFuture<'_, ()>;
}

#[derive(Debug, PartialEq, Eq)]
pub struct DrainReport {
    pub waited: Duration,
    pub cut: usize,
}

pub struct Gateway {
    store: Arc<Store>,
    profile: GatewayProfile,
    prices: PriceTable,
    secrets: ProviderSecrets,
    limits: Option<TestLimits>,
    tokens: Arc<Tokens>,
    client: reqwest::Client,
    calls: Mutex<HashMap<SessionId, Arc<Calls>>>,
    fences: Mutex<HashMap<SessionId, limits::Fence>>,
    leases: Arc<leases::TreeLeases>,
    /// The root of each tree session, whose lease its calls also reserve in.
    roots: Mutex<HashMap<SessionId, SessionId>>,
    required_api_leases: Mutex<HashSet<SessionId>>,
    plan: OnceLock<PlanRoute>,
}

/// What a call learned, filled in as it goes and logged once at the end.
struct Record {
    call_id: ModelCallId,
    wire: Wire,
    provider: ProviderId,
    requested_model: String,
    upstream_model: String,
    price_id: Option<String>,
    stream: bool,
    request_effort: Option<String>,
    request_tools: Vec<String>,
    started: Instant,
    started_at: time::OffsetDateTime,
    request_bytes: u64,
    status: u64,
    ttfb_ms: Option<u64>,
    response_bytes: u64,
    served_model: Option<String>,
    usage: Vec<UsageObject>,
    usage_complete: bool,
    usage_unparsed: bool,
    sse: bool,
    error: Option<String>,
    reservation: Option<limits::Reservation>,
    /// A failed plan call's OpenAI request id.
    upstream_request_id: Option<String>,
    key_revision: Option<crate::secrets::ProviderKeyRevision>,
    provider_health: Option<ProviderKeyHealth>,
    upstream_uncertain: bool,
    required_api_lease: bool,
    api_slot: Option<tokio::sync::OwnedSemaphorePermit>,
}

struct UnsentReservation {
    gateway: Arc<Gateway>,
    reservation: Option<limits::Reservation>,
}

impl UnsentReservation {
    fn take(mut self) -> limits::Reservation {
        self.reservation.take().expect("an armed reservation")
    }
}

impl Drop for UnsentReservation {
    fn drop(&mut self) {
        if let Some(reservation) = self.reservation.take() {
            self.gateway.settle(reservation, 0, 0);
        }
    }
}

struct DispatchedCall {
    gateway: Arc<Gateway>,
    grant: Grant,
    record: Option<Record>,
}

impl DispatchedCall {
    fn take(mut self) -> Record {
        self.record.take().expect("an armed dispatched call")
    }
}

impl Drop for DispatchedCall {
    fn drop(&mut self) {
        if let Some(mut record) = self.record.take() {
            record.upstream_uncertain = true;
            record.error = Some("request_cancelled_after_dispatch".into());
            self.gateway.finish(&self.grant, record, ModelCallOutcome::ClientAborted, true);
        }
    }
}

fn reqwest_client() -> reqwest::Client {
    let mut b = crate::connector::proxy::http_client(crate::connector::proxy::process_env()).redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(20));
    if let Ok(path) = std::env::var("SSL_CERT_FILE")
        && let Ok(pem) = std::fs::read(&path)
        && let Ok(certs) = reqwest::Certificate::from_pem_bundle(&pem)
    {
        b = b.tls_certs_merge(certs);
    }
    b.build().expect("reqwest client builds")
}

fn nontext_input(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(nontext_input),
        Value::Object(fields) => fields.get("type").and_then(Value::as_str).is_some_and(|kind| matches!(kind, "image" | "image_url" | "input_image" | "input_audio" | "audio" | "video" | "document" | "file" | "input_file")) || fields.values().any(nontext_input),
        _ => false,
    }
}

fn unpriced_variant(request: &Value) -> bool {
    let tools = request["tools"].as_array().into_iter().flatten();
    tools.into_iter().any(|tool| tool["type"].as_str().is_some_and(|kind| !matches!(kind, "custom" | "function")))
        || ["web_search", "web_search_options", "web_fetch", "enable_search", "search", "enable_browsing"].iter().any(|key| request.get(*key).is_some())
        || request["service_tier"].as_str().is_some_and(|tier| !matches!(tier, "auto" | "default"))
}

impl Gateway {
    pub fn new(store: Arc<Store>, profile: GatewayProfile, prices: PriceTable, secrets: ProviderSecrets, limits: Option<TestLimits>, tokens: Arc<Tokens>) -> Arc<Self> {
        Arc::new(Self {
            store: store.clone(),
            profile,
            prices,
            secrets,
            limits,
            tokens,
            client: reqwest_client(),
            calls: Mutex::new(HashMap::new()),
            fences: Mutex::default(),
            leases: Arc::new(leases::TreeLeases::durable(store)),
            roots: Mutex::default(),
            required_api_leases: Mutex::default(),
            plan: OnceLock::new(),
        })
    }

    /// Gives the gateway its plan route; a second call changes nothing. The usage-limit pause
    /// is cleared each time the broker leaves `SignedIn`, so a new grant starts unpaused.
    pub fn set_plan(&self, deps: PlanDeps) {
        let pause = Arc::new(Mutex::new(plan::Pause::new(deps.plan)));
        let mut changes = deps.broker.changes();
        let watched = Arc::downgrade(&pause);
        let route = PlanRoute { broker: deps.broker, plan: deps.plan, turns: Arc::downgrade(&deps.turns), sessions: Mutex::default(), hourly: Mutex::default(), pause };
        if self.plan.set(route).is_err() {
            return;
        }
        tokio::spawn(async move {
            while changes.changed().await.is_ok() {
                let state = *changes.borrow_and_update();
                let Some(pause) = watched.upgrade() else { return };
                if grant_gone(state) {
                    lock_recover(&pause).clear();
                }
            }
        });
    }

    /// The route `requested` takes for this grant: a `Plan` token only plan routes, a `Gateway`
    /// token only keyed ones (§1.5), so a name on the other route is not found.
    fn resolve(&self, requested: &str, grant: &Grant) -> Option<ModelRoute> {
        match grant.route {
            TokenRoute::Gateway => self.profile.keyed(requested, grant).cloned(),
            TokenRoute::Plan => {
                let (plan, provider) = (self.plan.get()?, self.profile.brokered()?);
                plan.resolve(&provider.id, &self.profile, requested, grant)
            }
            TokenRoute::HubOnly => None,
        }
    }

    /// The session's own caps from its job (M3 §1.2); its ok calls count against them.
    /// Marks `session` as part of `root`'s tree: its calls also reserve inside the tree's lease.
    pub fn set_tree(&self, session: &SessionId, root: &SessionId) {
        lock_recover(&self.roots).insert(session.clone(), root.clone());
    }

    /// Forgets `session`'s tree; returns its root the first time.
    pub fn forget_tree(&self, session: &SessionId) -> Option<SessionId> {
        lock_recover(&self.required_api_leases).remove(session);
        lock_recover(&self.roots).remove(session)
    }

    pub fn require_api_lease(&self, session: &SessionId) {
        lock_recover(&self.required_api_leases).insert(session.clone());
        self.restore_required_fence(session);
    }

    pub fn validate_api_helper(&self, harness: &HarnessId, model: &str) -> Result<(), &'static str> {
        if !crate::launch::harness_ids().contains(harness) { return Err("api_helper_harness_unknown"); }
        let route = self.profile.models.iter().find(|m| m.id == model).ok_or("api_helper_model_unknown")?;
        let provider = self.profile.provider(&route.provider).ok_or("api_helper_provider_missing")?;
        if !matches!(provider.auth, ProviderAuth::Key(_)) { return Err("api_helper_source_mismatch"); }
        if self.secrets.get(&route.provider).is_none() { return Err("provider_key_missing"); }
        if route.price_id.as_deref().and_then(|p| self.prices.entry(p)).is_none() { return Err("api_helper_pricing_unavailable"); }
        if route.max_output_tokens.is_none() || route.context_window.is_none() { return Err("api_helper_token_bounds_unavailable"); }
        Ok(())
    }

    pub fn leases(&self) -> Arc<leases::TreeLeases> {
        self.leases.clone()
    }

    pub fn set_limits(&self, session: &SessionId, limits: SessionLimits) {
        lock_recover(&self.fences).insert(session.clone(), limits::Fence::new(limits));
    }

    /// The context window the gateway profile records for `model`, if any.
    pub fn context_window(&self, model: &str) -> Option<u64> {
        self.profile.models.iter().find(|m| m.id == model).and_then(|m| m.context_window)
    }

    /// Logs a call refused before it was read because its token came from another process group.
    pub fn refuse_peer(self: &Arc<Self>, grant: &Grant, w: Wire, body: &Bytes, pid: Option<i32>) {
        let req: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
        let route = self.resolve(req["model"].as_str().unwrap_or(""), grant);
        let mut r = self.record(route.as_ref(), w, &req, body.len());
        r.status = 403;
        r.error = Some(format!("peer_mismatch pid={}", pid.map(|p| p.to_string()).unwrap_or_else(|| "unknown".into())));
        self.finish(grant, r, ModelCallOutcome::RejectedPeer, false);
    }

    fn record(&self, route: Option<&ModelRoute>, w: Wire, req: &Value, len: usize) -> Record {
        let requested = req["model"].as_str().unwrap_or("").to_string();
        Record {
            call_id: ModelCallId::parse(format!("mc_{}", ulid::Ulid::generate())).expect("valid"),
            wire: w,
            provider: route.map(|m| m.provider.clone()).unwrap_or_else(|| ProviderId::parse("none").expect("valid")),
            requested_model: requested.clone(),
            upstream_model: route.map(|m| m.upstream_model.clone()).unwrap_or_default(),
            price_id: route.and_then(|m| m.price_id.clone()),
            stream: req["stream"] == true,
            request_effort: (spec(w).effort)(req),
            request_tools: request_tools(req),
            started: Instant::now(),
            started_at: time::OffsetDateTime::now_utc(),
            request_bytes: len as u64,
            status: 0,
            ttfb_ms: None,
            response_bytes: 0,
            served_model: None,
            usage: vec![],
            usage_complete: false,
            usage_unparsed: false,
            sse: false,
            error: None,
            reservation: None,
            upstream_request_id: None,
            key_revision: None,
            provider_health: None,
            upstream_uncertain: false,
            required_api_lease: false,
            api_slot: None,
        }
    }

    fn required_request_reserve(&self, route: &ModelRoute, requested_output: u64) -> Option<u64> {
        self.prices.upper_bound(route.price_id.as_deref()?, route.context_window?, route.max_output_tokens?.max(requested_output))
    }

    pub fn models(&self) -> Vec<GatewayModel> {
        self.profile
            .models
            .iter()
            .map(|m| {
                let entry = m.price_id.as_deref().and_then(|p| self.prices.entry(p));
                GatewayModel {
                    id: m.id.clone(),
                    provider: m.provider.clone(),
                    available: self.secrets.get(&m.provider).is_some(),
                    display_name: m.display_name.clone(),
                    upstream_model: Some(m.upstream_model.clone()),
                    required_request_reserve_nanousd: self.required_request_reserve(m, 0),
                    price: entry.map(|e| {
                        let base = e.tiers.last().expect("load checked");
                        GatewayPrice { input_cache_miss_nanousd_per_mtok: base.input_cache_miss, output_nanousd_per_mtok: base.output, tiered: e.tiers.len() > 1 }
                    }),
                }
            })
            .collect()
    }

    /// `GET /…/v1/models` for a live session token. A `Plan` token lists its grant's models the
    /// broker's cache has, on the Responses wire only; nothing here calls upstream.
    pub fn models_response(&self, grant: &Grant, anthropic: bool) -> Response<Body> {
        let ids: Vec<ModelRoute> = match grant.route {
            TokenRoute::Gateway => self.profile.models.clone(),
            TokenRoute::Plan => match (self.plan.get(), self.profile.brokered()) {
                (Some(plan), Some(provider)) if !anthropic => plan.broker.models().iter().filter(|m| grant.models.contains(&m.slug)).map(|m| plan_route(&provider.id, m)).collect(),
                _ => vec![],
            },
            TokenRoute::HubOnly => vec![],
        };
        let body = if anthropic {
            json!({
                "data": ids.iter().map(|m| json!({"type": "model", "id": m.id, "display_name": m.id, "created_at": "1970-01-01T00:00:00Z"})).collect::<Vec<_>>(),
                "has_more": false,
                "first_id": ids.first().map(|m| m.id.clone()),
                "last_id": ids.last().map(|m| m.id.clone()),
            })
        } else {
            json!({"object": "list", "data": ids.iter().map(|m| json!({"id": m.id, "object": "model", "created": 0, "owned_by": m.provider})).collect::<Vec<_>>()})
        };
        json_response(StatusCode::OK, &body)
    }

    fn calls(&self, session: &SessionId) -> Arc<Calls> {
        lock_recover(&self.calls)
            .entry(session.clone())
            .or_insert_with(|| Arc::new(Calls { inflight: AtomicUsize::new(0), count: AtomicU32::new(0), idle: Notify::new(), cut: watch::channel(false).0, api_slot: Arc::new(tokio::sync::Semaphore::new(1)) }))
            .clone()
    }

    /// Waits for `session`'s in-flight calls to finish and log; at `within`, cuts the rest
    /// (logged `client_aborted`, partial). Then revokes the session's token.
    pub async fn drain(&self, session: &SessionId, within: Duration) -> DrainReport {
        let calls = self.calls(session);
        let t0 = Instant::now();
        let deadline = tokio::time::Instant::now() + within;
        let mut cut = 0;
        loop {
            let idle = calls.idle.notified();
            let n = calls.inflight.load(Ordering::SeqCst);
            if n == 0 {
                break;
            }
            if tokio::time::timeout_at(deadline, idle).await.is_err() {
                cut = n;
                calls.cut.send_replace(true);
                let _ = tokio::time::timeout(Duration::from_secs(5), async {
                    while calls.inflight.load(Ordering::SeqCst) > 0 {
                        calls.idle.notified().await;
                    }
                })
                .await;
                break;
            }
        }
        calls.cut.send_replace(true);
        self.tokens.revoke(session);
        if let Some(plan) = self.plan.get() {
            lock_recover(&plan.sessions).remove(session);
        }
        DrainReport { waited: t0.elapsed(), cut }
    }

    fn log(&self, grant: &Grant, call: ModelCall) {
        let draft = Draft { eid: self.store.mint_eid(), actor: Actor::Node { node: self.store.node().clone() }, causation_id: None, body: fit(EventBody::ModelCall(call)) };
        if let Err(e) = self.store.append(&grant.session, vec![draft]) {
            eprintln!("gateway: outbox append failed for {}: {e}", grant.session);
        }
    }

    fn finish(&self, grant: &Grant, mut r: Record, outcome: ModelCallOutcome, partial: bool) {
        if let Some(revision) = &r.key_revision && !(outcome == ModelCallOutcome::Ok && partial) {
            self.secrets.observe(&r.provider, revision, r.status, outcome, r.provider_health);
        }
        let mapped = (!r.usage.is_empty()).then(|| (spec(r.wire).map)(&r.usage));
        let mut error = r.error.clone().or_else(|| r.usage_unparsed.then(|| "usage_unparsed".into()));
        let mut cost = match (&mapped, &r.price_id, outcome) {
            (_, _, ModelCallOutcome::RejectedRevoked | ModelCallOutcome::RejectedLimit | ModelCallOutcome::RejectedBudget | ModelCallOutcome::RejectedScope | ModelCallOutcome::RejectedPeer) => None,
            (Some(t), Some(price_id), _) => match invariant(t) {
                Ok(()) => self.prices.cost(price_id, t, r.started_at),
                Err(e) => {
                    error = Some(e);
                    None
                }
            },
            _ => None,
        };
        if let Some(reservation) = r.reservation.take() {
            let required = r.required_api_lease;
            let uncertain = required && (partial || cost.is_none() || r.usage_unparsed) && matches!(outcome, ModelCallOutcome::Ok | ModelCallOutcome::ClientAborted | ModelCallOutcome::UpstreamError) && (r.status < 400 || r.upstream_uncertain || outcome == ModelCallOutcome::ClientAborted);
            if uncertain {
                error = Some("usage_uncertain_full_reservation_retained".into());
                if let Some(entry) = r.price_id.as_deref().and_then(|id| self.prices.entry(id)) {
                    cost = Some(Cost { nanousd: reservation.nanousd, price_id: entry.price_id.clone(), tier: pricing::tier_at(entry, r.started_at).tier });
                }
            }
            let (tokens, nanousd) = match outcome {
                _ if uncertain => (reservation.tokens, reservation.nanousd),
                ModelCallOutcome::Ok => (mapped.as_ref().map_or(if required { reservation.tokens } else { 0 }, |t| t.input_total + t.output), cost.as_ref().map_or(if required { reservation.nanousd } else { 0 }, |c| c.nanousd)),
                ModelCallOutcome::ClientAborted => (reservation.tokens, reservation.nanousd),
                ModelCallOutcome::UpstreamError if required && r.status < 400 => (reservation.tokens, reservation.nanousd),
                _ => (0, 0),
            };
            self.settle(reservation, tokens, nanousd);
        }
        let usage_raw = (!r.usage.is_empty()).then(|| UsageRaw { source: if r.sse { UsageSource::Sse } else { UsageSource::Body }, objects: r.usage.clone() });
        let call = ModelCall {
            call_id: r.call_id,
            wire: r.wire,
            provider: r.provider,
            requested_model: r.requested_model,
            upstream_model: r.upstream_model,
            served_model: r.served_model,
            stream: r.stream,
            request_effort: r.request_effort,
            request_tools: r.request_tools,
            status: r.status,
            outcome,
            partial,
            tokens: mapped,
            cost,
            usage_raw,
            started_at: r.started_at.format(&time::format_description::well_known::Rfc3339).unwrap_or_else(|_| now_rfc3339()),
            ttfb_ms: r.ttfb_ms,
            duration_ms: r.started.elapsed().as_millis() as u64,
            request_bytes: r.request_bytes,
            response_bytes: r.response_bytes,
            error,
            upstream_request_id: r.upstream_request_id,
        };
        self.log(grant, call);
    }

    /// Logs a refused call and answers `body`. An upstream status already on `r` is kept.
    fn refused(&self, grant: &Grant, mut r: Record, status: StatusCode, outcome: ModelCallOutcome, error: &str, body: Value) -> Response<Body> {
        if r.status == 0 {
            r.status = status.as_u16() as u64;
        }
        r.error = Some(error.into());
        self.finish(grant, r, outcome, false);
        json_response(status, &body)
    }

    /// Logs a plan call that ended on a row of §1.8's table, fails its turn where the row says,
    /// and answers the row's status and fixed body.
    fn plan_end(&self, plan: &PlanRoute, grant: &Grant, turn: Option<u64>, r: Record, ending: plan::Ending, retry_after: Option<u64>) -> Response<Body> {
        let row = ending.row();
        plan.fail(&grant.session, turn, &row);
        let status = StatusCode::from_u16(row.status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
        let mut resp = self.refused(grant, r, status, row.outcome, &row.code, plan_error(&row.code));
        if let Some(s) = retry_after {
            resp.headers_mut().insert(http::header::RETRY_AFTER, s.into());
        }
        resp
    }

    /// One request on a gateway route. `revoked` requests are logged and refused before
    /// anything is read upstream.
    pub async fn handle(self: &Arc<Self>, grant: &Grant, revoked: bool, w: Wire, query: Option<&str>, headers: &HeaderMap, body: Bytes) -> Response<Body> {
        let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let requested = req["model"].as_str().unwrap_or("").to_string();
        let route = self.resolve(&requested, grant);
        let r = self.record(route.as_ref(), w, &req, body.len());
        let refuse = |me: &Self, r: Record, status: StatusCode, outcome, error: &str| me.refused(grant, r, status, outcome, error, json!({"type": "error", "error": {"type": error, "message": error}}));
        if revoked {
            return refuse(self, r, StatusCode::UNAUTHORIZED, ModelCallOutcome::RejectedRevoked, "revoked");
        }
        if grant.route == TokenRoute::HubOnly {
            return refuse(self, r, StatusCode::FORBIDDEN, ModelCallOutcome::RejectedScope, "model_out_of_scope");
        }
        if grant.route == TokenRoute::Plan && encoded(headers) {
            return self.refused(grant, r, StatusCode::UNSUPPORTED_MEDIA_TYPE, ModelCallOutcome::GatewayError, "encoded_body_unsupported", plan_error("encoded_body_unsupported"));
        }
        let Some(route) = route else {
            let other_route = match grant.route {
                TokenRoute::Gateway => self.plan.get().is_some_and(|p| p.broker.models().iter().any(|m| m.slug == requested)),
                TokenRoute::Plan => self.profile.models.iter().any(|m| m.id == requested),
                TokenRoute::HubOnly => true,
            };
            if other_route {
                return refuse(self, r, StatusCode::FORBIDDEN, ModelCallOutcome::RejectedScope, "model_out_of_scope");
            }
            return refuse(self, r, StatusCode::NOT_FOUND, ModelCallOutcome::GatewayError, "model_not_found");
        };
        if !grant.models.contains(&route.id) {
            return refuse(self, r, StatusCode::FORBIDDEN, ModelCallOutcome::RejectedScope, "model_out_of_scope");
        }
        let Some(provider) = self.profile.provider(&route.provider) else {
            return refuse(self, r, StatusCode::SERVICE_UNAVAILABLE, ModelCallOutcome::GatewayError, "provider_key_missing");
        };
        let Some(base) = provider.base.get(&w) else {
            return refuse(self, r, StatusCode::NOT_FOUND, ModelCallOutcome::GatewayError, "wire_not_served_by_provider");
        };
        let key_header = match provider.auth {
            ProviderAuth::Key(h) => h,
            ProviderAuth::Brokered => match (grant.route, self.plan.get()) {
                (TokenRoute::Plan, Some(plan)) => return self.plan_call(plan, grant, route, r, req, headers, body.len()).await,
                _ => return refuse(self, r, StatusCode::FORBIDDEN, ModelCallOutcome::RejectedScope, "model_out_of_scope"),
            },
        };
        let mut r = r;
        let required = lock_recover(&self.required_api_leases).contains(&grant.session);
        r.required_api_lease = required;
        if required && (self.validate_api_helper(&grant.harness, &route.id).is_err() || encoded(headers) || nontext_input(&req) || unpriced_variant(&req)) {
            return refuse(self, r, StatusCode::SERVICE_UNAVAILABLE, ModelCallOutcome::RejectedBudget, "api_helper_budget_unverifiable");
        }
        let calls = self.calls(&grant.session);
        if *calls.cut.borrow() {
            return refuse(self, r, StatusCode::UNAUTHORIZED, ModelCallOutcome::RejectedRevoked, "session_closed_before_upstream");
        }
        let n = calls.count.fetch_add(1, Ordering::SeqCst) + 1;
        let mut out = req.clone();
        let field = spec(w).max_tokens_field;
        if let Some(limits) = self.limits {
            if n > limits.max_calls {
                return refuse(self, r, StatusCode::TOO_MANY_REQUESTS, ModelCallOutcome::RejectedLimit, "test_limit_max_calls");
            }
            if out[field].as_u64().is_some_and(|m| m > limits.max_output_tokens) {
                out[field] = json!(limits.max_output_tokens);
            }
        }
        let root = lock_recover(&self.roots).get(&grant.session).cloned();
        let capped = root.is_some() || lock_recover(&self.fences).contains_key(&grant.session);
        if capped && out[field].as_u64().is_none() {
            out[field] = json!(limits::DEFAULT_RESERVED_OUTPUT);
        }
        if route.upstream_model != requested {
            out["model"] = json!(route.upstream_model);
        }
        let input = limits::reserved_input(body.len());
        let cost = |output: u64| {
            if required {
                return self.required_request_reserve(&route, output).unwrap_or(u64::MAX);
            }
            let estimate = TokenCounts { input_total: input, input_cache_hit: 0, input_cache_miss: input, input_cache_write: 0, output, reasoning: None };
            route.price_id.as_deref().and_then(|p| self.prices.cost(p, &estimate, r.started_at)).map_or(0, |c| c.nanousd)
        };
        // A capped call asks for no more output than its session has room for: the request's
        // max_tokens is lowered to fit, down to MIN_OUTPUT, so a call that fits is never refused
        // for an output it was not going to use in full. A tree too short to lease the whole call
        // lowers it too, but not under DEFAULT_RESERVED_OUTPUT.
        let (done, mut cut) = self.start(&calls);
        // A lowerable tree call is reserved in the lease as it is sized.
        let mut leased = false;
        if let Some(asked) = out[field].as_u64() {
            let fitting = |tokens_left: Option<u64>, nanousd_left: Option<u64>| {
                let mut fit = asked;
                if let Some(t) = tokens_left {
                    fit = fit.min(t.saturating_sub(input));
                }
                if let Some(n) = nanousd_left {
                    let (base, per_k) = (cost(0), cost(1000).saturating_sub(cost(0)));
                    if per_k > 0 {
                        fit = fit.min(n.saturating_sub(base).saturating_mul(1000) / per_k);
                    }
                }
                fit
            };
            let in_session = || self.room(&grant.session).map_or(asked, |(t, n)| fitting(t, n));
            let least = limits::MIN_OUTPUT.min(asked);
            let lowered = |session_room: u64, lease_room: Option<(u64, u64)>| {
                let mut fit = session_room;
                if let Some((t, n)) = lease_room {
                    fit = fit.min(fitting(Some(t), Some(n)).max(limits::DEFAULT_RESERVED_OUTPUT));
                }
                if fit < asked && fit >= least { fit } else { asked }
            };
            // An explicit API helper is never lowered for the lease: it is reserved whole or refused.
            // A call its session has no room for is refused below without asking for a lease.
            let fit = match root.as_ref().filter(|_| !required && in_session() >= least) {
                Some(root) => {
                    // Read again at each sizing: another call of the session may have taken its room.
                    let size = |lease_room| {
                        let session_room = in_session();
                        (session_room >= least).then(|| {
                            let fit = lowered(session_room, lease_room);
                            (input + fit, cost(fit))
                        })
                    };
                    let (check, call) = self.leases.reserve_lowered(root, self.leases.refill_wait(), size).await;
                    if check != leases::LeaseCheck::Fits {
                        return refuse(self, r, StatusCode::TOO_MANY_REQUESTS, ModelCallOutcome::RejectedBudget, "tree_budget_reached");
                    }
                    leased = call.is_some();
                    call.map_or(asked, |(tokens, _)| tokens - input)
                }
                None => lowered(in_session(), None),
            };
            if fit < asked {
                out[field] = json!(fit);
            }
        }
        let max_tokens = out[field].as_u64().unwrap_or(0);
        let nanousd = cost(max_tokens);
        if required {
            let acquired = tokio::select! {
                permit = calls.api_slot.clone().acquire_owned() => permit.ok(),
                _ = cut.wait_for(|c| *c) => None,
            };
            let Some(permit) = acquired else {
                return refuse(self, r, StatusCode::UNAUTHORIZED, ModelCallOutcome::RejectedRevoked, "session_cancelled_before_upstream");
            };
            r.api_slot = Some(permit);
        }
        let reservation = match self.reserve_call(&grant.session, root, body.len(), max_tokens, nanousd, required, leased).await {
            Ok(res) => res,
            Err(error) => {
                if required && matches!(error, "session_budget_reached_nanousd" | "tree_budget_reached") {
                    let remaining = self.room(&grant.session).and_then(|(_, n)| n);
                    let cap = lock_recover(&self.fences).get(&grant.session).and_then(|f| f.limits.nanousd);
                    let message = format!("This model needs a conservative API reservation of ${:.4} before each call. Your helper has ${:.4} remaining of its ${:.4} limit. Start a new task with a helper limit and API allowance large enough for that reservation, or use a cheaper supported model.", nanousd as f64 / 1_000_000_000.0, remaining.unwrap_or(0) as f64 / 1_000_000_000.0, cap.unwrap_or(0) as f64 / 1_000_000_000.0);
                    return self.refused(grant, r, StatusCode::TOO_MANY_REQUESTS, ModelCallOutcome::RejectedBudget, error, json!({"type":"error","error":{"type":error,"message":message,"minimum_reservation_nanousd":nanousd,"remaining_helper_nanousd":remaining,"helper_cap_nanousd":cap}}));
                }
                return refuse(self, r, StatusCode::TOO_MANY_REQUESTS, ModelCallOutcome::RejectedBudget, error);
            }
        };
        r.reservation = Some(reservation);
        if *cut.borrow() {
            return refuse(self, r, StatusCode::UNAUTHORIZED, ModelCallOutcome::RejectedRevoked, "session_cancelled_before_upstream");
        }
        let upstream_body = if out == req { body.clone() } else { Bytes::from(serde_json::to_vec(&out).expect("json")) };
        let Some(credential) = self.secrets.credential(&route.provider) else {
            return refuse(self, r, StatusCode::SERVICE_UNAVAILABLE, ModelCallOutcome::GatewayError, "provider_key_missing");
        };
        r.key_revision = Some(credential.revision);
        let url = format!("{}{}{}", base.trim_end_matches('/'), spec(w).upstream_path, limits::allowed_query(query).map(|q| format!("?{q}")).unwrap_or_default());
        let mut up = self.client.post(url).body(upstream_body).header("accept-encoding", "identity");
        for (name, value) in headers {
            let n = name.as_str();
            if FORWARD.contains(&n) || n.starts_with("x-stainless-") {
                up = up.header(name, value);
            }
        }
        up = match key_header {
            KeyHeader::Bearer => up.bearer_auth(credential.key),
            KeyHeader::XApiKey => up.header("x-api-key", credential.key),
        };
        let pending = DispatchedCall { gateway: self.clone(), grant: grant.clone(), record: Some(r) };
        let sent = tokio::select! {
            r = up.send() => Some(r),
            _ = cut.wait_for(|c| *c) => None,
        };
        let mut r = pending.take();
        match sent {
            Some(Ok(resp)) => self.relay(grant, r, resp, done, cut, |name| !matches!(name, "content-length" | "transfer-encoding" | "connection" | "keep-alive" | "set-cookie" | "content-encoding"), None),
            Some(Err(e)) => {
                r.upstream_uncertain = true;
                refuse(self, r, StatusCode::BAD_GATEWAY, ModelCallOutcome::UpstreamError, &format!("upstream: {e}"))
            }
            None => refuse(self, r, StatusCode::BAD_GATEWAY, ModelCallOutcome::ClientAborted, "drain_ceiling"),
        }
    }

    /// Books the call's reservation in its session and, for a tree, in the root's lease.
    #[allow(clippy::too_many_arguments)]
    async fn reserve_call(self: &Arc<Self>, session: &SessionId, root: Option<SessionId>, body_bytes: usize, max_tokens: u64, nanousd: u64, required: bool, leased: bool) -> Result<limits::Reservation, &'static str> {
        if required && root.is_none() { return Err("api_helper_tree_lease_required"); }
        if required && !lock_recover(&self.fences).get(session).is_some_and(|f| f.durable && !f.storage_failed && f.limits.nanousd.is_some()) { return Err("api_helper_session_budget_required"); }
        let reservation = self.reserve_for_call(session, body_bytes, max_tokens, nanousd, required).map_err(|reason| {
            // The lease already holds this call: give it back.
            if let Some(root) = root.as_ref().filter(|_| leased) {
                self.leases.settle(root, (limits::reserved_tokens(body_bytes, max_tokens), nanousd), (0, 0));
            }
            match reason {
                limits::Rejected::Tokens => "session_budget_reached_tokens",
                limits::Rejected::Nanousd => "session_budget_reached_nanousd",
                limits::Rejected::Storage => "session_budget_storage_unavailable",
            }
        })?;
        let mut booked = UnsentReservation { gateway: self.clone(), reservation: Some(reservation) };
        if let Some(root) = root {
            let reservation = booked.reservation.as_ref().expect("an armed reservation");
            let check = if leased {
                leases::LeaseCheck::Fits
            } else if required {
                self.leases.reserve_required(&root, reservation.tokens, reservation.nanousd, self.leases.refill_wait()).await
            } else {
                self.leases.reserve(&root, reservation.tokens, reservation.nanousd, self.leases.refill_wait()).await
            };
            match check {
                leases::LeaseCheck::Fits => booked.reservation.as_mut().expect("an armed reservation").root = Some(root),
                _ => {
                    return Err("tree_budget_reached");
                }
            }
        }
        Ok(booked.take())
    }

    /// Counts the call in flight until the returned guard drops; the receiver says when a drain
    /// cuts it.
    fn start(&self, calls: &Arc<Calls>) -> (Done, watch::Receiver<bool>) {
        calls.inflight.fetch_add(1, Ordering::SeqCst);
        (Done { calls: calls.clone() }, calls.cut.subscribe())
    }

    /// A call on the plan route (§1.8): shaped, reserved with output 0 and cost 0, and sent
    /// through the broker, which adds the bearer.
    #[allow(clippy::too_many_arguments)]
    async fn plan_call(self: &Arc<Self>, plan: &PlanRoute, grant: &Grant, route: ModelRoute, mut r: Record, req: Value, headers: &HeaderMap, body_bytes: usize) -> Response<Body> {
        let refuse = |me: &Self, r: Record, status: StatusCode, outcome, code: &str| me.refused(grant, r, status, outcome, code, plan_error(code));
        let Some(turn) = self.tokens.running_turn(&grant.session) else {
            return self.plan_end(plan, grant, None, r, plan::Ending::OutsideTurn, None);
        };
        let end = |me: &Self, r: Record, ending: plan::Ending, retry_after: Option<u64>| me.plan_end(plan, grant, Some(turn), r, ending, retry_after);
        let shaped = match plan::shape(req, &plan.plan.rules) {
            Ok(s) => s,
            Err(refusal) => return end(self, r, plan::Ending::Shaping(refusal), None),
        };
        for line in shaped.log_lines() {
            log_once(line);
        }
        let mut out = shaped.body;
        out["model"] = json!(route.upstream_model);
        let mut admitted = match plan.admit() {
            Ok(a) => a,
            Err((until, retry_after)) => return end(self, r, plan::Ending::Paused { until }, Some(retry_after)),
        };
        let slots = plan.session(&grant.session, |s| s.slots.clone());
        let Ok(Ok(slot)) = tokio::time::timeout(Duration::from_secs(plan.plan.inflight_wait_s), slots.acquire_owned()).await else {
            return end(self, r, plan::Ending::Busy, None);
        };
        let root = lock_recover(&self.roots).get(&grant.session).cloned();
        match self.reserve_call(&grant.session, root, body_bytes, 0, 0, false, false).await {
            Ok(res) => r.reservation = Some(res),
            Err(error) => return refuse(self, r, StatusCode::TOO_MANY_REQUESTS, ModelCallOutcome::RejectedBudget, error),
        }
        if let Err((cap, retry_after)) = plan.take(&grant.session, turn) {
            return end(self, r, cap, retry_after);
        }
        let call = PlanCall::Responses { body: Bytes::from(serde_json::to_vec(&out).expect("json")), headers: plan_headers(headers, &plan.plan.request_headers) };
        let calls = self.calls(&grant.session);
        let (done, mut cut) = self.start(&calls);
        let pending = DispatchedCall { gateway: self.clone(), grant: grant.clone(), record: Some(r) };
        let sent = tokio::select! {
            r = plan.broker.send(call, AbortHandle::new_pair().1) => Some(r),
            _ = cut.wait_for(|c| *c) => None,
        };
        let r = pending.take();
        let resp = match sent {
            Some(Ok(resp)) => resp,
            Some(Err(e)) => {
                if matches!(e, BrokerError::SignedOut | BrokerError::Expired | BrokerError::NotEligible) {
                    plan.give_back(&grant.session, turn);
                }
                return end(self, r, plan::Ending::Broker(e), None);
            }
            None => return refuse(self, r, StatusCode::BAD_GATEWAY, ModelCallOutcome::ClientAborted, "drain_ceiling"),
        };
        let request_id = request_id(resp.headers());
        if resp.status().is_success() {
            let pass = &plan.plan.response_headers;
            return self.relay(grant, r, resp, done, cut, |name| pass.iter().any(|p| p.eq_ignore_ascii_case(name)), Some(PlanTail { turn, request_id, _slot: slot, admitted }));
        }
        let status = resp.status().as_u16();
        let retry_after = retry_after(resp.headers());
        let pending = DispatchedCall { gateway: self.clone(), grant: grant.clone(), record: Some(r) };
        let body: Value = serde_json::from_slice(&head(resp, 64 << 10).await).unwrap_or(Value::Null);
        let mut r = pending.take();
        let mut outcome = plan.plan.upstream(status, &body);
        let mut answer_after = None;
        if let plan::PlanOutcome::UsageLimit { until } = &mut outcome {
            *until = retry_after.map(rfc3339_in);
            answer_after = admitted.settle(plan::Settle::UsageLimit { retry_after_s: retry_after, said: until.clone() }).or(retry_after);
        }
        eprintln!("plan_upstream status={status} code={} request_id={}", plan::name(body["error"]["code"].as_str()).unwrap_or("-"), request_id.as_deref().unwrap_or("-"));
        r.status = status as u64;
        r.upstream_request_id = request_id;
        end(self, r, plan::Ending::Upstream(outcome), answer_after)
    }

    /// Streams an upstream answer to the harness with the headers `pass` lets through, reading
    /// usage on the way, and logs the call when it ends. A plan call's stream (`tail`) also
    /// ends by §1.8's table.
    #[allow(clippy::too_many_arguments)]
    fn relay(self: &Arc<Self>, grant: &Grant, mut r: Record, resp: reqwest::Response, done: Done, mut cut: watch::Receiver<bool>, pass: impl Fn(&str) -> bool, tail: Option<PlanTail>) -> Response<Body> {
        r.ttfb_ms = Some(r.started.elapsed().as_millis() as u64);
        r.status = resp.status().as_u16() as u64;
        r.sse = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|v| v.starts_with("text/event-stream"));
        let mut builder = Response::builder().status(resp.status().as_u16());
        for (name, value) in resp.headers() {
            if pass(name.as_str()) {
                builder = builder.header(name.as_str(), HeaderValue::from_bytes(value.as_bytes()).unwrap_or(HeaderValue::from_static("")));
            }
        }
        let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(32);
        let me = self.clone();
        let grant = grant.clone();
        let ok_status = resp.status().is_success();
        tokio::spawn(async move {
            let _done = done;
            let plan = tail.as_ref().and(me.plan.get());
            let mut stream = tail.map(|tail| PlanStream { tail, terminal: false, ended: None });
            let mut upstream = resp.bytes_stream();
            let mut sse = if stream.is_some() { SseReader::new(MAX_BODY_TEE) } else { SseReader::default() };
            let mut buffered = Vec::new();
            let (outcome, partial) = loop {
                let chunk = tokio::select! {
                    c = upstream.next() => c,
                    _ = cut.wait_for(|c| *c) => break (ModelCallOutcome::ClientAborted, true),
                };
                match chunk {
                    None => match &mut stream {
                        Some(s) if r.sse && !s.terminal => {
                            let rest = sse.rest();
                            if !rest.is_empty() {
                                let _ = tx.send(Ok(rest.into())).await;
                            }
                            s.ended = Some(plan::PlanOutcome::Truncated);
                            break (ModelCallOutcome::UpstreamError, true);
                        }
                        _ => break (if ok_status { ModelCallOutcome::Ok } else { ModelCallOutcome::UpstreamError }, r.sse && !r.usage_complete),
                    },
                    Some(Err(e)) => {
                        r.error = Some(format!("upstream stream: {e}"));
                        if let Some(s) = &mut stream {
                            s.ended = Some(plan::PlanOutcome::Truncated);
                        }
                        let _ = tx.send(Err(std::io::Error::other("upstream failed"))).await;
                        break (ModelCallOutcome::UpstreamError, true);
                    }
                    Some(Ok(bytes)) => {
                        r.response_bytes += bytes.len() as u64;
                        let mut out = bytes.clone();
                        if r.sse {
                            let events = sse.push(&bytes);
                            for ev in &events {
                                if let Some(o) = (spec(r.wire).sse_usage)(&ev.ty, &ev.data) {
                                    r.usage.push(o);
                                    r.usage_complete = matches!(ev.ty.as_str(), "message_delta" | "response.completed");
                                }
                                if let Some(m) = (spec(r.wire).served_sse)(&ev.ty, &ev.data) {
                                    r.served_model = Some(m);
                                }
                            }
                            if let (Some(s), Some(plan)) = (&mut stream, plan) {
                                out = s.pass(events, sse.abandoned, plan.plan).into();
                            }
                            r.usage_unparsed |= sse.abandoned;
                        } else if buffered.len() + bytes.len() <= MAX_BODY_TEE {
                            buffered.extend_from_slice(&bytes);
                        } else {
                            r.usage_unparsed = true;
                        }
                        if !out.is_empty() && tx.send(Ok(out)).await.is_err() {
                            break (ModelCallOutcome::ClientAborted, true);
                        }
                        if stream.as_ref().is_some_and(|s| s.ended.is_some()) {
                            break (ModelCallOutcome::UpstreamError, !r.usage_complete);
                        }
                    }
                }
            };
            if !r.sse && !r.usage_unparsed && let Ok(b) = serde_json::from_slice::<Value>(&buffered) {
                r.usage = (spec(r.wire).body_usage)(&b);
                r.served_model = (spec(r.wire).served_body)(&b);
                r.provider_health = crate::secrets::provider_response_health(r.status, &b);
            }
            let ended = stream.as_ref().and_then(|s| s.ended.clone());
            if outcome != ModelCallOutcome::Ok && r.status < 400 && ended.is_none() {
                r.status = 0;
            }
            if let Some(s) = &mut stream {
                let end = match (&ended, outcome) {
                    (Some(plan::PlanOutcome::UsageLimit { .. }), _) => plan::Settle::UsageLimit { retry_after_s: None, said: None },
                    (None, ModelCallOutcome::Ok) => plan::Settle::Success,
                    _ => plan::Settle::Other,
                };
                s.tail.admitted.settle(end);
            }
            if let (Some(o), Some(s), Some(plan)) = (ended, &stream, plan) {
                let row = plan::Ending::InStream(o).row();
                eprintln!("plan_stream_failed code={} request_id={}", row.code, s.tail.request_id.as_deref().unwrap_or("-"));
                r.error = Some(row.code.clone());
                r.upstream_request_id = s.tail.request_id.clone();
                plan.fail(&grant.session, Some(s.tail.turn), &row);
            }
            me.finish(&grant, r, outcome, partial);
            drop(_done);
        });
        builder.body(streaming(rx)).unwrap_or_else(|_| full(StatusCode::BAD_GATEWAY, Bytes::new()))
    }
}

/// A plan call's stream (§1.8): upstream's events pass until a `response.failed`, which the
/// fixed event replaces and which ends the stream; one that closes with no terminal event is
/// truncated.
struct PlanStream {
    tail: PlanTail,
    terminal: bool,
    ended: Option<plan::PlanOutcome>,
}

impl PlanStream {
    /// The bytes the harness gets for these events. An event longer than the reader's limit
    /// ends the stream unavailable, as it cannot be checked.
    fn pass(&mut self, events: Vec<wire::SseEvent>, abandoned: bool, cfg: &plan::PlanConfig) -> Vec<u8> {
        let mut out = Vec::new();
        for ev in events {
            match ev.ty.as_str() {
                "response.failed" => {
                    let o = cfg.in_stream(&ev.data);
                    out.extend_from_slice(&failed_event(&plan::Ending::InStream(o.clone()).row().code));
                    self.ended = Some(o);
                    return out;
                }
                "response.completed" | "response.incomplete" => self.terminal = true,
                _ => {}
            }
            out.extend(ev.raw);
        }
        if abandoned {
            out.extend_from_slice(&failed_event("chatgpt_unavailable"));
            self.ended = Some(plan::PlanOutcome::Unavailable);
        }
        out
    }
}

/// Decrements the session's in-flight count when a call has logged, whichever way it ended.
struct Done {
    calls: Arc<Calls>,
}

impl Drop for Done {
    fn drop(&mut self) {
        self.calls.inflight.fetch_sub(1, Ordering::SeqCst);
        self.calls.idle.notify_waiters();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glob_matches_runs() {
        assert!(glob("claude-*-haiku*", "claude-3-5-haiku-latest"));
        assert!(glob("exact", "exact"));
        assert!(!glob("exact", "exactly"));
        assert!(glob("*", ""));
    }

    #[test]
    fn test_limits_parse() {
        assert_eq!("max_calls=40,max_output_tokens=4096".parse::<TestLimits>(), Ok(TestLimits { max_calls: 40, max_output_tokens: 4096 }));
        assert!("max_calls=x".parse::<TestLimits>().is_err());
        assert!("other=1".parse::<TestLimits>().is_err());
    }

    #[test]
    fn the_bundled_profile_has_openai_chatgpt_brokered_with_no_static_models() {
        let relayed = GatewayProfile::bundled().over_relay();
        assert!(relayed.providers.iter().flat_map(|p| p.base.values()).all(|u| u.starts_with("http://") && !u.starts_with("http://127.")), "same hosts, plain HTTP");
        assert_eq!(relayed.providers.iter().flat_map(|p| p.base.values()).count(), GatewayProfile::bundled().providers.iter().flat_map(|p| p.base.values()).count());
        let p = GatewayProfile::bundled();
        let plan = p.providers.iter().find(|x| x.id.as_str() == "openai-chatgpt").unwrap();
        assert_eq!(plan.auth, ProviderAuth::Brokered);
        assert_eq!(plan.base, BTreeMap::from([(Wire::OpenaiResponses, "https://api.openai.com/v1".to_string())]));
        assert!(p.models.iter().all(|m| m.provider.as_str() != "openai-chatgpt"));
        assert!(GatewayProfile::parse(r#"{"providers":[{"id":"x","base":{},"auth":"other"}],"models":[],"helper_models":[]}"#).unwrap_err().contains("unknown variant `other`"));
    }
}
