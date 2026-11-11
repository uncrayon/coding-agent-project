//! The gateway's plan route (M5.2 §1.8). So far only `PlanConfig` loads. B2a and B2b add the
//! shaping and the outcome table.

use alethio_protocol::LoginFailure;

use crate::logins::chatgpt::StorageKind;
use serde::{Deserialize, Serialize};
use serde_json::Value;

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
