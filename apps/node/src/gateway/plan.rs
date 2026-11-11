//! The gateway's plan route (M5.2 §1.8): `PlanConfig`, the pure `shape`, and the outcome
//! table B2b adds.

use alethio_protocol::LoginFailure;

use crate::logins::chatgpt::StorageKind;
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
    #[serde(flatten)]
    pub rules: PlanRules,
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
    UsageLimit,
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
    let _ = o;
    unimplemented!("B2b: the outcome table (M5.2 §1.8)")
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
