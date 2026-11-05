//! The auth broker's policy table (ARCHITECTURE §6.2, M2 §1.6). Harnesses own their logins; API
//! keys stay in the node; no OAuth token is ever copied between harnesses. M2 launches only
//! `gateway_api_key`, so every `harness_login` path ends in a refusal with its reason.

use alethio_protocol::{AuthMode, HarnessId, ProviderId};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SubscriptionUse {
    /// The provider's terms forbid a subscription login outside its own client.
    Forbidden,
    /// Allowed only through a broker that owns the login; not built in M2.
    BrokerOnly,
    NotOffered,
}

#[derive(Debug, PartialEq, Eq)]
pub struct ProviderPolicy {
    pub provider: &'static str,
    pub subscription: SubscriptionUse,
    pub login_owner: Option<&'static str>,
    pub api_key: &'static str,
}

pub const POLICIES: [ProviderPolicy; 4] = [
    ProviderPolicy { provider: "anthropic", subscription: SubscriptionUse::Forbidden, login_owner: Some("claude-code"), api_key: "provider/anthropic" },
    ProviderPolicy { provider: "openai", subscription: SubscriptionUse::BrokerOnly, login_owner: None, api_key: "provider/openai" },
    ProviderPolicy { provider: "deepseek", subscription: SubscriptionUse::NotOffered, login_owner: None, api_key: "provider/deepseek" },
    ProviderPolicy { provider: "openrouter", subscription: SubscriptionUse::NotOffered, login_owner: None, api_key: "provider/openrouter" },
];

#[derive(Debug, PartialEq, Eq)]
pub enum BrokerRefusal {
    ForbiddenByPolicy(String),
    Unsupported(String),
}

impl std::fmt::Display for BrokerRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ForbiddenByPolicy(m) => write!(f, "forbidden_by_policy: {m}"),
            Self::Unsupported(m) => write!(f, "unsupported: {m}"),
        }
    }
}

pub fn policy(provider: &ProviderId) -> Option<&'static ProviderPolicy> {
    POLICIES.iter().find(|p| p.provider == provider.as_str())
}

pub fn check(harness: &HarnessId, auth: AuthMode, login_provider: Option<&ProviderId>) -> Result<(), BrokerRefusal> {
    match auth {
        AuthMode::GatewayApiKey => Ok(()),
        AuthMode::HarnessLogin => {
            let provider = login_provider.ok_or_else(|| BrokerRefusal::Unsupported("harness_login needs a provider".into()))?;
            let p = policy(provider).ok_or_else(|| BrokerRefusal::Unsupported(format!("no policy for {provider}")))?;
            match p.subscription {
                SubscriptionUse::Forbidden if p.login_owner != Some(harness.as_str()) => {
                    Err(BrokerRefusal::ForbiddenByPolicy(format!("a {provider} login is only for {}", p.login_owner.unwrap_or("nobody"))))
                }
                SubscriptionUse::Forbidden => Err(BrokerRefusal::Unsupported("harness_login not built (M2)".into())),
                SubscriptionUse::BrokerOnly => Err(BrokerRefusal::Unsupported("broker not built (M2)".into())),
                SubscriptionUse::NotOffered => Err(BrokerRefusal::Unsupported(format!("{provider} offers no subscription login"))),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(s: &str) -> HarnessId {
        HarnessId::parse(s).unwrap()
    }
    fn p(s: &str) -> ProviderId {
        ProviderId::parse(s).unwrap()
    }

    #[test]
    fn harness_login_anthropic_for_codex_is_forbidden_by_policy() {
        assert!(matches!(check(&h("codex"), AuthMode::HarnessLogin, Some(&p("anthropic"))), Err(BrokerRefusal::ForbiddenByPolicy(_))));
    }

    #[test]
    fn harness_login_anthropic_for_claude_code_is_unsupported_in_m2() {
        assert_eq!(check(&h("claude-code"), AuthMode::HarnessLogin, Some(&p("anthropic"))), Err(BrokerRefusal::Unsupported("harness_login not built (M2)".into())));
    }

    #[test]
    fn harness_login_openai_for_codex_is_unsupported_broker() {
        assert_eq!(check(&h("codex"), AuthMode::HarnessLogin, Some(&p("openai"))), Err(BrokerRefusal::Unsupported("broker not built (M2)".into())));
    }

    #[test]
    fn gateway_api_key_is_allowed_for_every_harness() {
        for x in ["claude-code", "codex", "dsh", "pi"] {
            assert_eq!(check(&h(x), AuthMode::GatewayApiKey, None), Ok(()));
        }
    }
}
