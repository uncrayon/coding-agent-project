//! The gateway's plan route (M5.2 §1.8). In this U0-S stub only `PlanConfig` loads. B2a and
//! B2b add the shaping and the outcome table.

use alethio_protocol::LoginFailure;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// `chatgpt-plan.json` (§1.7). Each unit types the keys it reads. `--plan-data` may replace
/// `caps` and the top-level `*_s` timings, nothing else (`test_hooks::plan_config`).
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
    pub first_callback_port: u16,
    pub id_token_alg: String,
    pub id_token_azp: bool,
    pub same_host_reregistration: Reregistration,
    pub account_binding: AccountBinding,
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
    /// The plan's starting values (§1.7, §1.8) until U0-A writes `chatgpt-plan.json`, which then
    /// replaces them.
    pub fn bundled() -> Self {
        Self {
            caps: PlanCaps { max_calls_per_turn: 200, max_inflight_per_session: 2, max_calls_per_hour_node: 600 },
            after_turn_grace_s: 0,
            sign_in_timeout_s: 600,
            refresh_wait_s: 30,
            refresh_when_left_s: 300,
            unavailable_recheck_s: 60,
            unknown_retry_after_s: 10,
            pause_after_usage_limit_s: 300,
            issuer: "https://auth.openai.com".into(),
            api_base: "https://api.openai.com".into(),
            resource: "https://api.openai.com/v1".into(),
            scopes: ["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"].map(String::from).to_vec(),
            plan_scope: "chatgpt.tokens.use.direct".into(),
            callback_path: "/auth/callback".into(),
            registration_client_id: "dynamic_agent_client".into(),
            exchange_codes: ["no_issued_id", "invalid_client", "invalid_grant", "invalid_request", "unauthorized_client", "unsupported_grant_type", "invalid_scope", "access_denied", "server_error", "temporarily_unavailable", "unavailable"].map(String::from).to_vec(),
            first_callback_port: 0,
            id_token_alg: "RS256".into(),
            id_token_azp: false,
            same_host_reregistration: Reregistration::Accepted,
            account_binding: AccountBinding::Account,
        }
    }
}

/// The shaping lists of `chatgpt-plan.json` (B2a).
pub struct PlanRules {}

/// Pure. Applies the rules to a Responses body bound for the plan.
pub fn shape(body: Value, rules: &PlanRules) -> Result<Shaped, PlanRefusal> {
    let _ = (body, rules);
    unimplemented!("B2a: shaping (M5.2 §1.8)")
}

#[derive(Clone, Debug, PartialEq)]
pub struct Shaped {
    pub body: Value,
    pub dropped_fields: Vec<String>,
    pub dropped_tools: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PlanRefusal {
    NotStreaming,
    PreviousResponseId,
    Background,
    ToolRefused { tool_type: String },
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
