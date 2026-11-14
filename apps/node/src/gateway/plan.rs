//! The gateway's plan route (M5.2 §1.8): `PlanConfig`, the pure `shape`, the outcome table,
//! and the counts the caps and the usage-limit pause keep.

use std::collections::{BTreeMap, VecDeque};
use std::time::{Duration, Instant};

use alethio_protocol::{CapScope, LoginFailure, ModelCallOutcome};

use crate::logins::chatgpt::{BrokerError, StorageKind};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// `chatgpt-plan.json` (§1.7). Each unit types the keys it reads, and serde skips the rest of
/// the file. `--plan-data` may replace `caps` and the top-level `*_s` timings, nothing else
/// (`test_hooks::plan_config`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanConfig {
    pub caps: PlanCaps,
    pub after_turn_grace_s: u64,
    pub sign_in_timeout_s: u64,
    pub refresh_wait_s: u64,
    pub refresh_when_left_s: u64,
    pub unavailable_recheck_s: u64,
    /// The recheck timer's interval doubles from `unavailable_recheck_s` up to this (§1.3).
    pub unavailable_recheck_max_s: u64,
    pub unknown_retry_after_s: u64,
    pub pause_after_usage_limit_s: u64,
    /// The OpenAI issuer whose OpenID configuration names the sign-in endpoints (B1a).
    pub issuer: String,
    /// The plan API's base, the second pinned host.
    pub api_base: String,
    pub resource: String,
    pub scopes: Vec<String>,
    /// The scope without which a grant is `not_eligible`.
    pub plan_scope: String,
    pub callback_path: String,
    /// The placeholder a registering authorize sends; never saved.
    pub registration_client_id: String,
    /// The closed set a sign-in's `Exchange { code }` names; anything else is `other`.
    pub exchange_codes: Vec<String>,
    /// P0-A row L1. 0 is `ephemeral`.
    #[serde(with = "callback_port")]
    pub first_callback_port: u16,
    pub id_token_alg: String,
    pub id_token_azp: bool,
    pub same_host_reregistration: Reregistration,
    pub account_binding: AccountBinding,
    /// P0-A row 20: how a new grant's refresh token rests (B1b).
    pub refresh_token_storage: StorageKind,
    /// Token-endpoint codes that end a grant: the tokens are dead and the state is `expired`.
    pub terminal_token_codes: Vec<String>,
    /// The 401 `error.code`s a refresh may cure; an absent code counts as one of them.
    pub refresh_on_401: Vec<String>,
    pub max_refresh_per_hour: u32,
    pub refresh_backoff: RefreshBackoff,
    /// P0-A row L5.
    pub after_second_unknown: AfterSecondUnknown,
    /// P0-A row L5: whether the access token and its times are stored beside the refresh token.
    pub store_access_token: bool,
    /// Per slug, and `*` for any other, the limits a models entry that lacks them takes.
    pub model_defaults: std::collections::BTreeMap<String, ModelDefaults>,
    /// Per harness, the plan slugs its helper calls name (P0-A row 19).
    pub helper_models: std::collections::BTreeMap<String, Vec<String>>,
    pub request_headers: RequestHeaders,
    /// The upstream response headers the harness gets; every other is dropped.
    pub response_headers: Vec<String>,
    /// P0-A row L4.
    pub body_rule: BodyRule,
    /// P0-A row 12: the transient answers in one turn before it fails `unavailable`.
    pub unavailable_fail_after: u32,
    /// How long a call over `max_inflight_per_session` waits for a slot before `plan_busy`.
    pub inflight_wait_s: u64,
    /// The cap on the node's own usage-limit pause as it doubles.
    pub pause_max_s: u64,
    /// An upstream answer's status, then its `error.code`, then the default arm (§1.8).
    pub status_outcomes: BTreeMap<u16, Mapped>,
    pub error_codes: BTreeMap<String, Mapped>,
    pub default_arm: DefaultArm,
    #[serde(flatten)]
    pub rules: PlanRules,
}

/// What `chatgpt-plan.json` maps an upstream status or code to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mapped {
    UsageLimit,
    NotEligible,
    Unsupported,
    Unavailable,
    Refused,
}

/// An upstream answer neither its status nor its code names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DefaultArm {
    #[serde(rename = "4xx")]
    pub client: Mapped,
    #[serde(rename = "5xx")]
    pub server: Mapped,
}

/// The application headers of a plan request (§1.8): `pass` copies these from the harness's
/// request, `set` adds these, `{version}` being the node's version. No other goes upstream.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestHeaders {
    pub pass: Vec<String>,
    pub set: std::collections::BTreeMap<String, String>,
}

/// P0-A row L4. Under both, a body goes upstream as the harness sent it, and an upstream 413 is
/// `body_too_large`. `zstd` would need the `zstd` crate, which U0-A adds only on L4's `zstd_ok`,
/// so a data file naming it fails to load.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BodyRule {
    Plain,
    Refuse,
}

/// The pause between refresh attempts: `first_s`, doubling to `max_s`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefreshBackoff {
    pub first_s: u64,
    pub max_s: u64,
}

/// P0-A row L5: after a second unknown refresh outcome, `stop` until a Check, or `retry` under
/// the backoff.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AfterSecondUnknown {
    Stop,
    Retry,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelDefaults {
    pub context_window: u64,
    pub max_output: u64,
}

/// P0-A row L6: whether a second registration from one host id is accepted.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reregistration {
    Accepted,
    Refused,
}

/// P0-A row L6: `per_client` when `sub` differs across registrations of one user.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountBinding {
    Account,
    PerClient,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanCaps {
    pub max_calls_per_turn: u32,
    pub max_inflight_per_session: u32,
    pub max_calls_per_hour_node: u32,
}

impl PlanConfig {
    /// `apps/node/data/chatgpt-plan.json`, compiled in.
    pub fn bundled() -> Self {
        serde_json::from_str(include_str!("../../data/chatgpt-plan.json")).expect("bundled chatgpt-plan.json loads")
    }
}

/// P0-A row L1's `first_callback_port`: `"ephemeral"` in the data, 0 here.
mod callback_port {
    use serde::{Deserialize, Deserializer, Serializer, de::Error as _};

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Port {
        Fixed(u16),
        Named(String),
    }

    pub fn serialize<S: Serializer>(port: &u16, s: S) -> Result<S::Ok, S::Error> {
        match port {
            0 => s.serialize_str("ephemeral"),
            p => s.serialize_u16(*p),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<u16, D::Error> {
        match Port::deserialize(d)? {
            Port::Named(n) if n == "ephemeral" => Ok(0),
            Port::Fixed(p) if p != 0 => Ok(p),
            _ => Err(D::Error::custom("first_callback_port is \"ephemeral\" or a port number")),
        }
    }
}

/// The shaping lists of `chatgpt-plan.json` (§1.8 and the G1 amendments).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanRules {
    /// Top-level fields deleted without a log line.
    pub strip: Vec<String>,
    /// Top-level fields P0-A row L3 saw the plan accept.
    pub allow: Vec<String>,
    /// What happens to a top-level field on neither `strip` nor `allow`.
    pub unlisted_fields: UnlistedFields,
    pub drop_input_items: Vec<String>,
    pub drop_tool_types: Vec<String>,
    /// The `include` values that pass; any other is dropped and logged.
    pub include_allow: Vec<String>,
    pub web_search: WebSearch,
    pub tool_shape: ToolShape,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnlistedFields {
    /// Removed and logged `plan_field_dropped <name>`.
    Allow,
    /// Forwarded and logged `plan_field_unverified <name>`.
    Pass,
}

/// P0-A row L3: whether `web_search` and `web_search_preview` tools join `drop_tool_types`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WebSearch {
    Keep,
    Drop,
}

/// P0-A row L3. Only `as_sent` is built; G1's replan, moving bare tools into the shape L3
/// found accepted, would add its variant here and the rewrite in `shape` and `wire.rs`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolShape {
    AsSent,
}

/// Every plan request asks for this, so a reasoning item can be replayed with `store: false`.
const ENCRYPTED_CONTENT: &str = "reasoning.encrypted_content";

/// Pure. Applies the rules to a Responses body bound for the plan.
pub fn shape(body: Value, rules: &PlanRules) -> Result<Shaped, PlanRefusal> {
    let Value::Object(mut body) = body else { return Err(PlanRefusal::NotStreaming) };
    if body.get("stream") != Some(&Value::Bool(true)) {
        return Err(PlanRefusal::NotStreaming);
    }
    if body.remove("previous_response_id").is_some_and(|v| !v.is_null()) {
        return Err(PlanRefusal::PreviousResponseId);
    }
    if body.remove("background") == Some(Value::Bool(true)) {
        return Err(PlanRefusal::Background);
    }
    let mut out = Shaped::default();
    for field in &rules.strip {
        body.remove(field);
    }
    let unlisted: Vec<String> = body.keys().filter(|k| !rules.allow.contains(k)).cloned().collect();
    match rules.unlisted_fields {
        UnlistedFields::Allow => {
            for field in unlisted {
                body.remove(&field);
                out.dropped_fields.push(field);
            }
        }
        UnlistedFields::Pass => out.unverified_fields = unlisted,
    }
    body.insert("store".into(), Value::Bool(false));
    if !rules.strip.iter().any(|f| f == "include") {
        let include = include(body.remove("include"), rules, &mut out.dropped_fields);
        body.insert("include".into(), include);
    }
    if let Some(Value::Array(items)) = body.get_mut("input") {
        items.retain(|item| match item_drop(item, rules) {
            Some(name) => {
                push_once(&mut out.dropped_items, name);
                false
            }
            None => true,
        });
        for item in items.iter_mut() {
            if matches!(item.get("type").and_then(Value::as_str), None | Some("message")) && item.get("role").and_then(Value::as_str) == Some("system") {
                item["role"] = "developer".into();
            }
        }
    }
    drop_tools(&mut body, rules, &mut out.dropped_tools)?;
    out.body = Value::Object(body);
    Ok(out)
}

/// `include` normalised to `include_allow`, with `reasoning.encrypted_content` once.
fn include(given: Option<Value>, rules: &PlanRules, dropped: &mut Vec<String>) -> Value {
    let mut kept: Vec<Value> = vec![];
    for v in given.as_ref().and_then(Value::as_array).into_iter().flatten() {
        match v.as_str() {
            Some(s) if rules.include_allow.iter().any(|a| a == s) => {
                if !kept.contains(v) {
                    kept.push(v.clone());
                }
            }
            Some(s) => push_once(dropped, format!("include.{}", s.escape_debug().take(64).collect::<String>())),
            None => push_once(dropped, "include.<not a string>".into()),
        }
    }
    if !kept.iter().any(|v| v == ENCRYPTED_CONTENT) {
        kept.push(ENCRYPTED_CONTENT.into());
    }
    Value::Array(kept)
}

/// Why an input item is dropped, if it is: a listed type, or a reasoning item that holds no
/// `encrypted_content` and so could only point at stored state.
fn item_drop(item: &Value, rules: &PlanRules) -> Option<String> {
    let ty = item.get("type").and_then(Value::as_str)?;
    if rules.drop_input_items.iter().any(|d| d == ty) {
        return Some(ty.to_string());
    }
    let replayable = item.get("encrypted_content").and_then(Value::as_str).is_some_and(|c| !c.is_empty());
    (ty == "reasoning" && !replayable).then(|| "reasoning_without_content".into())
}

fn drop_tools(body: &mut Map<String, Value>, rules: &PlanRules, dropped: &mut Vec<String>) -> Result<(), PlanRefusal> {
    let gone = |ty: &str| rules.drop_tool_types.iter().any(|d| d == ty) || (rules.web_search == WebSearch::Drop && matches!(ty, "web_search" | "web_search_preview"));
    let mut emptied = false;
    if let Some(Value::Array(tools)) = body.get_mut("tools") {
        let before = tools.len();
        tools.retain(|t| {
            let ty = t.get("type").and_then(Value::as_str).unwrap_or_default();
            let keep = !gone(ty);
            if !keep {
                push_once(dropped, ty.to_string());
            }
            keep
        });
        emptied = before > 0 && tools.is_empty();
    }
    match body.get("tool_choice") {
        Some(Value::String(c)) if c == "required" && emptied => return Err(PlanRefusal::ToolRefused { tool_type: dropped[0].clone() }),
        Some(Value::Object(c)) if c.get("type").and_then(Value::as_str).is_some_and(gone) => {
            body.insert("tool_choice".into(), "auto".into());
        }
        _ => {}
    }
    Ok(())
}

fn push_once(list: &mut Vec<String>, name: String) {
    if !list.contains(&name) {
        list.push(name);
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Shaped {
    pub body: Value,
    /// Top-level fields `allow` removed, and `include.<value>` for each include value dropped.
    pub dropped_fields: Vec<String>,
    pub dropped_tools: Vec<String>,
    /// Input item types dropped, and `reasoning_without_content`.
    pub dropped_items: Vec<String>,
    /// Unlisted top-level fields forwarded under `unlisted_fields: pass`.
    pub unverified_fields: Vec<String>,
}

impl Shaped {
    /// The node-log lines this request earns; the gateway prints each once per process.
    pub fn log_lines(&self) -> Vec<String> {
        let lines = |prefix: &str, names: &[String]| names.iter().map(|n| format!("{prefix} {n}")).collect::<Vec<_>>();
        [lines("plan_field_dropped", &self.dropped_fields), lines("plan_item_dropped", &self.dropped_items), lines("plan_field_unverified", &self.unverified_fields)].concat()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PlanRefusal {
    NotStreaming,
    PreviousResponseId,
    Background,
    ToolRefused { tool_type: String },
}

impl PlanRefusal {
    /// The `<param>` of the 400 `unsupported:<param>` answer.
    pub fn param(&self) -> &str {
        match self {
            PlanRefusal::NotStreaming => "stream",
            PlanRefusal::PreviousResponseId => "previous_response_id",
            PlanRefusal::Background => "background",
            PlanRefusal::ToolRefused { tool_type } => tool_type,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PlanOutcome {
    Ok,
    /// `until` (RFC 3339) only when OpenAI sent `Retry-After`.
    UsageLimit { until: Option<String> },
    NotEligible,
    Unsupported { param: String },
    Unauthorized,
    Unavailable,
    Truncated,
    /// The default arm: an upstream 4xx the map does not name.
    Refused { status: u16 },
}

/// Pure: the one mapping of §1.8's outcome table.
pub fn failure(o: &PlanOutcome) -> Option<LoginFailure> {
    Some(match o {
        PlanOutcome::Ok => return None,
        PlanOutcome::UsageLimit { until } => LoginFailure::RateLimited { until: until.clone() },
        PlanOutcome::NotEligible => LoginFailure::NotEligible,
        PlanOutcome::Unsupported { param } => LoginFailure::UnsupportedRequest { param: param.clone() },
        PlanOutcome::Unauthorized | PlanOutcome::Unavailable | PlanOutcome::Truncated => LoginFailure::Unavailable,
        PlanOutcome::Refused { status } => LoginFailure::UnsupportedRequest { param: format!("upstream_{status}") },
    })
}

/// The `code` the harness's body and `model_call.error` carry.
fn code(o: &PlanOutcome) -> String {
    match o {
        PlanOutcome::Ok => "ok".into(),
        PlanOutcome::UsageLimit { .. } => "chatgpt_usage_limit".into(),
        PlanOutcome::NotEligible => "chatgpt_not_eligible".into(),
        PlanOutcome::Unsupported { param } => format!("unsupported:{param}"),
        PlanOutcome::Unauthorized | PlanOutcome::Unavailable => "chatgpt_unavailable".into(),
        PlanOutcome::Truncated => "truncated".into(),
        PlanOutcome::Refused { .. } => "chatgpt_refused".into(),
    }
}

/// An `error.code` or `error.param` as a name the node may repeat: lowercase, short, and with
/// none of the characters a token or a sentence holds.
pub fn name(s: Option<&str>) -> Option<&str> {
    s.filter(|s| s.len() <= 64 && s.starts_with(|c: char| c.is_ascii_lowercase()) && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.[]-".contains(&b)))
}

impl PlanConfig {
    /// Pure: an upstream answer before the stream, by its status, then its `error.code`, then
    /// the default arm. A 413 is a size refusal under either body rule.
    pub fn upstream(&self, status: u16, body: &Value) -> PlanOutcome {
        if status == 413 {
            return PlanOutcome::Unsupported { param: "body_too_large".into() };
        }
        let code = name(body["error"]["code"].as_str());
        let mapped = self.status_outcomes.get(&status).or_else(|| code.and_then(|c| self.error_codes.get(c))).copied();
        let arm = if status >= 500 { self.default_arm.server } else { self.default_arm.client };
        self.mapped(mapped.unwrap_or(arm), status, code, name(body["error"]["param"].as_str()))
    }

    /// Pure: a `response.failed` event inside the stream, by its `response.error.code`. A code
    /// the map does not name is `Unavailable`, as no status says more.
    pub fn in_stream(&self, event: &Value) -> PlanOutcome {
        let error = &event["response"]["error"];
        let code = name(error["code"].as_str());
        let mapped = code.and_then(|c| self.error_codes.get(c)).copied().unwrap_or(Mapped::Unavailable);
        self.mapped(mapped, 200, code, name(error["param"].as_str()))
    }

    fn mapped(&self, m: Mapped, status: u16, code: Option<&str>, param: Option<&str>) -> PlanOutcome {
        match m {
            Mapped::UsageLimit => PlanOutcome::UsageLimit { until: None },
            Mapped::NotEligible => PlanOutcome::NotEligible,
            Mapped::Unsupported => PlanOutcome::Unsupported { param: param.or(code).map_or_else(|| format!("upstream_{status}"), str::to_string) },
            Mapped::Unavailable => PlanOutcome::Unavailable,
            Mapped::Refused => PlanOutcome::Refused { status },
        }
    }
}

/// Every way a plan call ends but a relayed answer: one row of §1.8's table each.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Ending {
    /// The broker sent nothing, or the call failed inside it.
    Broker(BrokerError),
    /// An upstream answer before the stream.
    Upstream(PlanOutcome),
    /// A `response.failed` event, or a stream that closed without a terminal event.
    InStream(PlanOutcome),
    Shaping(PlanRefusal),
    /// The usage-limit pause; `until` only when OpenAI sent `Retry-After`.
    Paused { until: Option<String> },
    TurnCap,
    HourlyCap { until: String },
    Busy,
    OutsideTurn,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    /// What the harness gets, when the stream has not started.
    pub status: u16,
    pub code: String,
    pub outcome: ModelCallOutcome,
    pub failure: Option<LoginFailure>,
    /// Fails the turn only at the `unavailable_fail_after`-th such answer in the turn.
    pub transient: bool,
}

impl Ending {
    pub fn row(&self) -> Row {
        let row = |status: u16, code: &str, outcome, failure| Row { status, code: code.into(), outcome, failure, transient: false };
        match self {
            Ending::Broker(e) => {
                let (status, code, failure) = match e {
                    BrokerError::SignedOut | BrokerError::SigningOut => (403, "chatgpt_signed_out", LoginFailure::SignedOut),
                    BrokerError::Expired => (403, "chatgpt_expired", LoginFailure::Expired),
                    BrokerError::NotEligible => (403, "chatgpt_not_eligible", LoginFailure::NotEligible),
                    BrokerError::Unavailable => (503, "chatgpt_unavailable", LoginFailure::Unavailable),
                };
                Row { transient: *e == BrokerError::Unavailable, ..row(status, code, ModelCallOutcome::GatewayError, Some(failure)) }
            }
            Ending::Upstream(o) | Ending::InStream(o) => {
                let status = match o {
                    PlanOutcome::Ok | PlanOutcome::Truncated => 200,
                    PlanOutcome::UsageLimit { .. } => 429,
                    PlanOutcome::NotEligible | PlanOutcome::Refused { .. } => 403,
                    PlanOutcome::Unsupported { .. } => 400,
                    PlanOutcome::Unauthorized | PlanOutcome::Unavailable => 503,
                };
                let outcome = if *o == PlanOutcome::Ok { ModelCallOutcome::Ok } else { ModelCallOutcome::UpstreamError };
                let transient = matches!(self, Ending::Upstream(PlanOutcome::Unauthorized | PlanOutcome::Unavailable));
                Row { transient, ..row(status, &code(o), outcome, failure(o)) }
            }
            Ending::Shaping(r) => row(400, &format!("unsupported:{}", r.param()), ModelCallOutcome::GatewayError, Some(LoginFailure::UnsupportedRequest { param: r.param().into() })),
            Ending::Paused { until } => row(429, "chatgpt_usage_limit", ModelCallOutcome::RejectedLimit, Some(LoginFailure::RateLimited { until: until.clone() })),
            Ending::TurnCap => row(429, "plan_turn_cap", ModelCallOutcome::RejectedLimit, Some(LoginFailure::CallCap { scope: CapScope::Turn, until: None })),
            Ending::HourlyCap { until } => row(429, "plan_hourly_cap", ModelCallOutcome::RejectedLimit, Some(LoginFailure::CallCap { scope: CapScope::Hour, until: Some(until.clone()) })),
            Ending::Busy => row(429, "plan_busy", ModelCallOutcome::RejectedLimit, None),
            Ending::OutsideTurn => row(403, "plan_outside_turn", ModelCallOutcome::RejectedLimit, None),
        }
    }
}

/// The fixed words of each `code` the harness can get.
pub fn message(code: &str) -> &'static str {
    match code {
        "chatgpt_signed_out" => "You are signed out of your ChatGPT plan.",
        "chatgpt_expired" => "Your ChatGPT sign-in has expired. Sign in again.",
        "chatgpt_not_eligible" => "This ChatGPT account cannot use its plan here.",
        "chatgpt_unavailable" => "Your ChatGPT plan is unavailable right now.",
        "chatgpt_usage_limit" => "Your ChatGPT plan's usage limit is reached.",
        "chatgpt_refused" => "Your ChatGPT plan refused this request.",
        "plan_turn_cap" => "This turn reached its cap on plan calls.",
        "plan_hourly_cap" => "This node reached its hourly cap on plan calls.",
        "plan_busy" => "Too many plan calls are in flight in this session.",
        "plan_outside_turn" => "Your ChatGPT plan answers only during a turn.",
        "encoded_body_unsupported" => "An encoded request body is not supported.",
        _ => "Your ChatGPT plan does not support this request.",
    }
}

/// A session's plan calls in its running turn.
#[derive(Debug, Default)]
pub struct TurnCalls {
    turn: u64,
    /// Calls that went upstream, toward `max_calls_per_turn`.
    upstream: u32,
    transient: u32,
    failed: bool,
}

impl TurnCalls {
    fn at(&mut self, turn: u64) {
        if self.turn != turn {
            *self = TurnCalls { turn, ..Default::default() };
        }
    }

    /// Counts a call going upstream in `turn`, unless the turn has had `max`.
    pub fn take(&mut self, turn: u64, max: u32) -> bool {
        self.at(turn);
        let room = self.upstream < max;
        self.upstream += room as u32;
        room
    }

    /// A counted call that never went upstream after all.
    pub fn give_back(&mut self, turn: u64) {
        if self.turn == turn {
            self.upstream = self.upstream.saturating_sub(1);
        }
    }

    /// Whether this answer fails the turn now: once a turn, and a transient answer only at the
    /// `after`-th.
    pub fn fails(&mut self, turn: u64, row: &Row, after: u32) -> bool {
        self.at(turn);
        if self.failed || row.failure.is_none() {
            return false;
        }
        if row.transient {
            self.transient += 1;
            if self.transient < after {
                return false;
            }
        }
        self.failed = true;
        true
    }
}

/// The node-wide usage-limit pause (§1.8). While it holds, every plan call is answered without
/// an upstream call. When it ends, the first call is the one probe that goes upstream, and the
/// rest are answered with the pause until the probe ends.
#[derive(Debug)]
pub struct Pause {
    base: Duration,
    max: Duration,
    /// The pause the node sets itself at the next usage limit without a `Retry-After`.
    own: Duration,
    gate: Gate,
    probes: u64,
}

#[derive(Debug)]
enum Gate {
    Open,
    /// `said` is the end as RFC 3339, only when OpenAI sent `Retry-After`.
    Paused { until: Instant, said: Option<String> },
    Probing(u64),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Admit {
    /// Upstream, as the probe when it carries one.
    Go(Option<u64>),
    Paused { retry_after_s: u64, until: Option<String> },
}

/// How a call `Pause::admit` let through ended.
#[derive(Debug, PartialEq, Eq)]
pub enum Settle {
    Success,
    UsageLimit { retry_after_s: Option<u64>, said: Option<String> },
    /// An error, a truncated stream, a cancel, an abort, a sign-out.
    Other,
}

impl Pause {
    pub fn new(cfg: &PlanConfig) -> Self {
        let base = Duration::from_secs(cfg.pause_after_usage_limit_s.max(1));
        Self { base, max: Duration::from_secs(cfg.pause_max_s).max(base), own: base, gate: Gate::Open, probes: 0 }
    }

    pub fn admit(&mut self, now: Instant) -> Admit {
        match &self.gate {
            Gate::Open => Admit::Go(None),
            Gate::Paused { until, said } if now < *until => Admit::Paused { retry_after_s: secs(*until - now), until: said.clone() },
            Gate::Paused { .. } => {
                self.probes += 1;
                self.gate = Gate::Probing(self.probes);
                Admit::Go(Some(self.probes))
            }
            Gate::Probing(_) => Admit::Paused { retry_after_s: 1, until: None },
        }
    }

    /// Only the probe, or a call while no pause holds, moves the pause: a usage limit starts
    /// the next pause, a success ends it, and any other end lets the next call probe. Each
    /// consecutive usage limit without `Retry-After` doubles the node's own pause up to its
    /// cap; a `Retry-After` is honoured as sent, never doubled or capped.
    pub fn settle(&mut self, probe: Option<u64>, end: Settle, now: Instant) {
        let owner = match (&self.gate, probe) {
            (Gate::Probing(id), Some(p)) => *id == p,
            (Gate::Open, None) => true,
            _ => false,
        };
        if !owner {
            return;
        }
        match end {
            Settle::Success => {
                self.gate = Gate::Open;
                self.own = self.base;
            }
            Settle::UsageLimit { retry_after_s: Some(s), said } => self.gate = Gate::Paused { until: now + Duration::from_secs(s.max(1)), said },
            Settle::UsageLimit { retry_after_s: None, .. } => {
                self.gate = Gate::Paused { until: now + self.own, said: None };
                self.own = (self.own * 2).min(self.max);
            }
            Settle::Other if probe.is_some() => self.gate = Gate::Paused { until: now, said: None },
            Settle::Other => {}
        }
    }

    /// The `Retry-After` a call answered with the pause gets now.
    pub fn retry_after(&self, now: Instant) -> Option<u64> {
        match &self.gate {
            Gate::Open => None,
            Gate::Paused { until, .. } => Some(secs(until.saturating_duration_since(now))),
            Gate::Probing(_) => Some(1),
        }
    }

    /// The broker left `SignedIn`, or a new grant committed: another account starts unpaused.
    pub fn clear(&mut self) {
        self.gate = Gate::Open;
        self.own = self.base;
    }
}

/// Whole seconds, rounded up, at least 1.
fn secs(d: Duration) -> u64 {
    (d.as_secs_f64().ceil() as u64).max(1)
}

const HOUR: Duration = Duration::from_secs(3600);

/// The node's upstream plan calls in the last hour: a sliding window, not a pause.
#[derive(Debug, Default)]
pub struct Hourly(VecDeque<Instant>);

impl Hourly {
    /// Counts a call going upstream at `now`, or answers how long until the window frees a slot.
    pub fn take(&mut self, now: Instant, max: u32) -> Result<(), Duration> {
        while self.0.front().is_some_and(|t| now.duration_since(*t) >= HOUR) {
            self.0.pop_front();
        }
        if self.0.len() >= max as usize {
            return Err(self.0.front().map_or(HOUR, |t| HOUR - now.duration_since(*t)));
        }
        self.0.push_back(now);
        Ok(())
    }

    /// The newest counted call never went upstream after all.
    pub fn give_back(&mut self) {
        self.0.pop_back();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bundled_plan_data_loads_with_the_g1_values() {
        let p = PlanConfig::bundled();
        assert_eq!(p.caps, PlanCaps { max_calls_per_turn: 100, max_inflight_per_session: 2, max_calls_per_hour_node: 300 });
        assert_eq!((p.after_turn_grace_s, p.first_callback_port, p.id_token_azp), (2, 0, false));
        assert_eq!((p.same_host_reregistration, p.account_binding), (Reregistration::Accepted, AccountBinding::Account));
        assert!(p.scopes.contains(&p.plan_scope));
        assert_eq!((p.max_refresh_per_hour, p.refresh_backoff), (6, RefreshBackoff { first_s: 5, max_s: 300 }));
        assert_eq!((p.after_second_unknown, p.store_access_token, p.refresh_on_401.len()), (AfterSecondUnknown::Stop, false, 2));
        assert_eq!(p.model_defaults["*"], ModelDefaults { context_window: 272000, max_output: 128000 });
        assert_eq!((p.request_headers.pass, p.request_headers.set["user-agent"].as_str()), (vec!["content-type".to_string(), "accept".into()], "Alethio/{version}"));
        assert_eq!((p.response_headers, p.body_rule), (vec!["content-type".to_string(), "cache-control".into()], BodyRule::Plain));
        assert_eq!((p.rules.unlisted_fields, p.rules.web_search, p.rules.tool_shape), (UnlistedFields::Allow, WebSearch::Keep, ToolShape::AsSent));
        assert_eq!((p.unavailable_fail_after, p.status_outcomes.clone(), p.default_arm), (4, BTreeMap::from([(429, Mapped::UsageLimit), (503, Mapped::Unavailable)]), DefaultArm { client: Mapped::Refused, server: Mapped::Unavailable }));
        assert_eq!((p.error_codes.len(), p.error_codes["subscription_sharing_invalid_user"]), (8, Mapped::Unavailable));
    }

    #[test]
    fn first_callback_port_is_ephemeral_or_a_port_and_round_trips() {
        let mut v = serde_json::to_value(PlanConfig::bundled()).unwrap();
        assert_eq!(v["first_callback_port"], "ephemeral");
        v["first_callback_port"] = 1455.into();
        assert_eq!(serde_json::from_value::<PlanConfig>(v.clone()).unwrap().first_callback_port, 1455);
        for bad in [Value::from(0), Value::from("any")] {
            v["first_callback_port"] = bad;
            assert!(serde_json::from_value::<PlanConfig>(v.clone()).unwrap_err().to_string().contains("first_callback_port is \"ephemeral\" or a port number"));
        }
    }
}
