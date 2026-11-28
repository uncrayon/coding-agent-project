//! `packages/protocol/data/login-policy.json` (docs/M5.2-PLAN.md §1.2): the table that can only
//! narrow which harness may run on which login. The node compiles the only pairs a build may
//! launch (`LOGIN_PAIRS`, `auth.rs`) and intersects them with this table. The control plane and
//! the PWA read the same file through `login-policy.ts`, which holds the same closed sets.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use serde::Deserialize;
use serde_json::Value;

use crate::event::LoginProvider;

/// The harnesses a login can serve. Closed: a new one is a code change, not data. Phase 2 adds
/// `claude-code` and Phase 3 `opencode`.
pub const LOGIN_HARNESSES: &[&str] = &["codex", "pi", "dsh"];

/// The harnesses the Claude login can serve: Claude Code and nothing else, whatever the table
/// says (docs/CLAUDE-PLAN-LOGIN.md). `LOGIN_HARNESSES` is the OpenAI login's closed set.
pub const CLAUDE_LOGIN_HARNESSES: &[&str] = &["claude-code"];

/// The closed set of harnesses `provider`'s login may ever serve.
pub fn login_harnesses(provider: LoginProvider) -> &'static [&'static str] {
    match provider {
        LoginProvider::Openai => LOGIN_HARNESSES,
        LoginProvider::Anthropic => CLAUDE_LOGIN_HARNESSES,
    }
}

const POLICY_JSON: &str = include_str!("../../data/login-policy.json");

/// The broker that holds a provider's grant. Closed, like `LoginProvider`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Broker {
    Chatgpt,
}

/// A harness CLI that signs in and holds its own credential; Alethio holds none.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Cli {
    Claude,
}

/// How a provider's sign-in is carried out: `{ "broker": … }` or `{ "cli": … }`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum SignInPolicy {
    Broker { broker: Broker },
    Cli { cli: Cli },
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct ProviderPolicy {
    pub harnesses: Vec<String>,
    pub max_live: u32,
    pub sign_in: SignInPolicy,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct LoginPolicy {
    pub providers: BTreeMap<LoginProvider, ProviderPolicy>,
    /// Strings, except lists of strings such as `breaks`.
    pub labels: BTreeMap<LoginProvider, BTreeMap<String, Value>>,
}

impl LoginPolicy {
    pub fn parse(text: &str) -> Result<Self, String> {
        let policy: LoginPolicy = serde_json::from_str(text).map_err(|e| e.to_string())?;
        for (provider, p) in &policy.providers {
            for (i, harness) in p.harnesses.iter().enumerate() {
                let closed = login_harnesses(*provider);
                if !closed.contains(&harness.as_str()) {
                    return Err(format!("{provider:?}: harness {harness:?} is not in the closed set {closed:?}"));
                }
                if p.harnesses[..i].contains(harness) {
                    return Err(format!("{provider:?}: harness {harness:?} is listed twice"));
                }
            }
            let sign_in_fits = matches!((provider, p.sign_in), (LoginProvider::Openai, SignInPolicy::Broker { broker: Broker::Chatgpt }) | (LoginProvider::Anthropic, SignInPolicy::Cli { cli: Cli::Claude }));
            if !sign_in_fits {
                return Err(format!("{provider:?}: sign_in {:?} is not this provider's", p.sign_in));
            }
            if !policy.labels.contains_key(provider) {
                return Err(format!("{provider:?}: no labels"));
            }
        }
        for (provider, labels) in &policy.labels {
            if !policy.providers.contains_key(provider) {
                return Err(format!("{provider:?}: labels for a provider the table does not list"));
            }
            for (key, v) in labels {
                let ok = v.is_string() || v.as_array().is_some_and(|a| a.iter().all(Value::is_string));
                if !ok {
                    return Err(format!("{provider:?}: label {key} is neither a string nor a list of strings"));
                }
            }
        }
        Ok(policy)
    }

    /// Whether the table lets `harness` run on `provider`'s login.
    pub fn allows(&self, provider: LoginProvider, harness: &str) -> bool {
        self.providers.get(&provider).is_some_and(|p| p.harnesses.iter().any(|h| h == harness))
    }
}

/// The table this build ships.
pub fn login_policy() -> &'static LoginPolicy {
    static POLICY: OnceLock<LoginPolicy> = OnceLock::new();
    POLICY.get_or_init(|| LoginPolicy::parse(POLICY_JSON).expect("bundled login-policy.json loads"))
}

#[cfg(test)]
mod login_policy {
    use super::*;
    use serde_json::json;

    fn with(edit: impl FnOnce(&mut Value)) -> Result<LoginPolicy, String> {
        let mut v: Value = serde_json::from_str(POLICY_JSON).unwrap();
        edit(&mut v);
        LoginPolicy::parse(&v.to_string())
    }

    #[test]
    fn the_bundled_table_lets_codex_pi_and_dsh_use_openai_and_nothing_else() {
        let p = login_policy();
        for harness in ["codex", "pi", "dsh"] {
            assert!(p.allows(LoginProvider::Openai, harness), "{harness}");
        }
        for harness in ["claude-code", "opencode", ""] {
            assert!(!p.allows(LoginProvider::Openai, harness), "{harness}");
        }
    }

    #[test]
    fn the_bundled_table_lets_only_claude_code_use_the_claude_login() {
        let p = login_policy();
        assert!(p.allows(LoginProvider::Anthropic, "claude-code"));
        for harness in ["codex", "pi", "dsh", "opencode", "test-panic", ""] {
            assert!(!p.allows(LoginProvider::Anthropic, harness), "{harness}");
        }
    }

    #[test]
    fn the_claude_login_cannot_be_given_another_harness_even_by_editing_the_table() {
        for harness in ["codex", "pi", "dsh", "opencode", "Claude-Code", ""] {
            let err = with(|v| v["providers"]["anthropic"]["harnesses"] = json!(["claude-code", harness])).unwrap_err();
            assert!(err.contains("closed set"), "{harness}: {err}");
        }
        assert!(with(|v| v["providers"]["anthropic"]["sign_in"] = json!({ "broker": "chatgpt" })).unwrap_err().contains("sign_in"));
        assert!(with(|v| v["providers"]["openai"]["sign_in"] = json!({ "cli": "claude" })).unwrap_err().contains("sign_in"));
        assert!(with(|v| v["providers"]["anthropic"]["sign_in"] = json!({ "cli": "claude", "broker": "chatgpt" })).is_err());
    }

    #[test]
    fn a_provider_or_harness_outside_the_closed_sets_is_refused() {
        assert!(with(|v| v["providers"]["google"] = v["providers"]["openai"].clone()).unwrap_err().contains("google"));
        assert!(with(|v| v["labels"]["google"] = v["labels"]["openai"].clone()).unwrap_err().contains("google"));
        for harness in ["claude-code", "opencode", "Codex", ""] {
            let err = with(|v| v["providers"]["openai"]["harnesses"] = json!(["codex", harness])).unwrap_err();
            assert!(err.contains("closed set"), "{harness}: {err}");
        }
        assert!(with(|v| v["providers"]["openai"]["harnesses"] = json!(["pi", "pi"])).unwrap_err().contains("twice"));
        assert!(with(|v| v["providers"]["openai"]["sign_in"]["broker"] = json!("anthropic")).is_err());
        assert!(with(|v| {
            v["labels"].as_object_mut().unwrap().remove("openai");
        })
        .unwrap_err()
        .contains("no labels"));
        assert!(with(|v| v["labels"]["openai"]["breaks"] = json!(["a", 1])).is_err());
        assert!(with(|v| v["labels"]["openai"]["breaks"] = json!(["git over ssh"])).is_ok());
    }

    #[test]
    fn removing_a_providers_harnesses_turns_it_off_for_every_pair() {
        let p = with(|v| v["providers"]["openai"]["harnesses"] = json!([])).unwrap();
        assert!(!p.allows(LoginProvider::Openai, "codex"));
    }

    /// `{c*n}` in a table sample is n copies of c.
    fn sample(s: &str) -> String {
        match (s.find('{'), s.find('}')) {
            (Some(a), Some(b)) if b > a => {
                let (c, n) = s[a + 1..b].split_once('*').expect("{c*n}");
                format!("{}{}{}", &s[..a], c.repeat(n.parse().expect("n")), sample(&s[b + 1..]))
            }
            _ => s.to_string(),
        }
    }

    /// `A-Za-z0-9_-` as a membership test: ranges, then literal characters.
    fn in_charset(spec: &str, c: char) -> bool {
        let b: Vec<char> = spec.chars().collect();
        let mut i = 0;
        while i < b.len() {
            if i + 2 < b.len() && b[i + 1] == '-' {
                if (b[i]..=b[i + 2]).contains(&c) {
                    return true;
                }
                i += 3;
            } else {
                if b[i] == c {
                    return true;
                }
                i += 1;
            }
        }
        false
    }

    /// The table's rule, as `redact.rs` and `validate.ts` read it: a prefix not preceded by a
    /// letter or digit, then a charset run of `min..max` that no further charset character follows.
    fn matches(p: &Value, text: &str) -> bool {
        if p["pem"] == json!(true) {
            return text.contains("-----BEGIN ") && text.contains("PRIVATE KEY-----") && text.contains("-----END ");
        }
        let charset = p["charset"].as_str().unwrap();
        let (min, max) = (p["min"].as_u64().unwrap() as usize, p["max"].as_u64().map(|m| m as usize));
        p["prefixes"].as_array().unwrap().iter().map(|x| x.as_str().unwrap()).any(|prefix| {
            text.match_indices(prefix).any(|(start, _)| {
                let boundary = text[..start].chars().next_back().is_none_or(|c| !c.is_ascii_alphanumeric());
                let run = text[start + prefix.len()..].chars().take_while(|c| in_charset(charset, *c)).count();
                boundary && run >= min && max.is_none_or(|m| run <= m)
            })
        })
    }

    #[test]
    fn each_secret_pattern_matches_its_sample_and_not_its_negative() {
        let table: Value = serde_json::from_str(include_str!("../../data/secret-patterns.json")).unwrap();
        let patterns = table["patterns"].as_array().unwrap();
        for p in patterns {
            let name = p["name"].as_str().unwrap();
            assert!(matches(p, &sample(p["positive"].as_str().unwrap())), "{name} positive");
            assert!(!matches(p, &sample(p["negative"].as_str().unwrap())), "{name} negative");
        }
        let names: Vec<&str> = patterns.iter().map(|p| p["name"].as_str().unwrap()).collect();
        for needed in ["jwt", "claude_oauth_access", "claude_oauth_refresh", "credential_json_key", "claude_keychain_json", "claude_keychain_hex"] {
            assert!(names.contains(&needed), "{needed} is in the table");
        }
    }
}
