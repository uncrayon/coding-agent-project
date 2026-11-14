//! The test-only switches (M5.2 §1.7). Only builds with `test-fake-upstream` read them, so a
//! release build carries neither the switches nor their names.

use std::path::PathBuf;

use crate::gateway::GatewayProfile;
use crate::gateway::plan::PlanConfig;

/// The one inventory of the switches, read by `ci-mac-check.sh` and V0.
#[cfg(feature = "test-fake-upstream")]
pub const SWITCHES: [&str; 8] = [
    "--gateway-profile",
    "--no-sandbox",
    "--registration",
    "--plan-data",
    "ALETHIO_TEST_OPENAI",
    "ALETHIO_TEST_REDACT_OFF",
    "ALETHIO_TEST_PLANT_TOKEN",
    "--env-capture-leaf",
];

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TestHooks {
    pub gateway_profile: Option<PathBuf>,
    /// The guard's: launch without `sandbox-exec`, for §6's control run.
    pub no_sandbox: bool,
    pub registration: Option<PathBuf>,
    pub plan_data: Option<PathBuf>,
    /// The fake's URL, which replaces both OpenAI bases and the pinned hosts.
    pub openai: Option<String>,
    pub redact_off: bool,
    pub plant_token: Option<String>,
    /// The G1 amendment's env-capture leaf: before each harness, the same launch with
    /// `/usr/bin/env -0` as its program writes the env it got to `<dir>/<session ulid>.env`.
    pub env_capture_leaf: Option<PathBuf>,
}

/// The broker's part of `TestHooks`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TestOpenai {
    pub openai: Option<String>,
    pub registration: Option<PathBuf>,
}

impl TestHooks {
    /// Reads the switches from the command's arguments and the environment.
    #[cfg(feature = "test-fake-upstream")]
    pub fn parse(args: &[String], env: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let [gateway_profile, no_sandbox, registration, plan_data, openai, redact_off, plant_token, env_capture_leaf] = SWITCHES;
        let value = |name: &str| match args.iter().position(|a| a == name) {
            None => Ok(None),
            Some(i) => args.get(i + 1).map(|v| Some(PathBuf::from(v))).ok_or(format!("{name} needs a value")),
        };
        Ok(Self {
            gateway_profile: value(gateway_profile)?,
            no_sandbox: args.iter().any(|a| a == no_sandbox),
            registration: value(registration)?,
            plan_data: value(plan_data)?,
            openai: env(openai),
            redact_off: env(redact_off).is_some(),
            plant_token: env(plant_token),
            env_capture_leaf: value(env_capture_leaf)?,
        })
    }

    #[cfg(not(feature = "test-fake-upstream"))]
    pub fn parse(args: &[String], env: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let _ = (args, env);
        Ok(Self::default())
    }

    pub fn openai(&self) -> Option<TestOpenai> {
        (self.openai.is_some() || self.registration.is_some()).then(|| TestOpenai { openai: self.openai.clone(), registration: self.registration.clone() })
    }
}

/// True when a switch other than `--registration` is set without the fake issuer: the effective
/// issuer decides, so a real bearer never goes to a test URL or past a test-only switch.
pub fn refuse_to_start(h: &TestHooks) -> bool {
    let TestHooks { gateway_profile, no_sandbox, registration: _, plan_data, openai, redact_off, plant_token, env_capture_leaf } = h;
    openai.is_none() && (gateway_profile.is_some() || *no_sandbox || plan_data.is_some() || *redact_off || plant_token.is_some() || env_capture_leaf.is_some())
}

/// `GatewayProfile::bundled()`, or `--gateway-profile`'s file in a `test-fake-upstream` build.
pub fn gateway_profile(h: &TestHooks) -> Result<GatewayProfile, String> {
    #[cfg(feature = "test-fake-upstream")]
    if let Some(path) = &h.gateway_profile {
        let text = std::fs::read_to_string(path).map_err(|e| format!("--gateway-profile {}: {e}", path.display()))?;
        return GatewayProfile::parse(&text).map_err(|e| format!("--gateway-profile: {e}"));
    }
    let _ = h;
    Ok(GatewayProfile::bundled())
}

/// `PlanConfig::bundled()`, with `--plan-data`'s caps and top-level `*_s` timings over it.
pub fn plan_config(h: &TestHooks) -> Result<PlanConfig, String> {
    #[cfg(feature = "test-fake-upstream")]
    if let Some(path) = &h.plan_data {
        let text = std::fs::read_to_string(path).map_err(|e| format!("--plan-data {}: {e}", path.display()))?;
        return overlay(PlanConfig::bundled(), &text);
    }
    let _ = h;
    Ok(PlanConfig::bundled())
}

#[cfg(feature = "test-fake-upstream")]
fn overlay(base: PlanConfig, plan_data: &str) -> Result<PlanConfig, String> {
    use serde_json::Value;
    let mut merged = serde_json::to_value(base).expect("PlanConfig serializes");
    let Value::Object(over) = serde_json::from_str(plan_data).map_err(|e| format!("--plan-data: {e}"))? else {
        return Err("--plan-data: not a JSON object".into());
    };
    for (key, value) in over {
        let slot = merged.get_mut(&key).filter(|_| key == "caps" || key.ends_with("_s")).ok_or(format!("--plan-data: {key} is not one of the caps or timings"))?;
        match (slot, value) {
            (Value::Object(caps), Value::Object(set)) => {
                for (cap, v) in set {
                    *caps.get_mut(&cap).ok_or(format!("--plan-data: no cap {cap}"))? = v;
                }
            }
            (slot, value) => *slot = value,
        }
    }
    serde_json::from_value(merged).map_err(|e| format!("--plan-data: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::plan::PlanCaps;

    fn every_switch() -> (Vec<String>, impl Fn(&str) -> Option<String>) {
        let args = ["serve", "--gateway-profile", "/g.json", "--no-sandbox", "--registration", "/r.json", "--plan-data", "/p.json", "--env-capture-leaf", "/e"];
        let env = |k: &str| match k {
            "ALETHIO_TEST_OPENAI" => Some("http://127.0.0.1:9/".to_string()),
            "ALETHIO_TEST_REDACT_OFF" => Some("1".to_string()),
            "ALETHIO_TEST_PLANT_TOKEN" => Some("plant-control-token".to_string()),
            _ => None,
        };
        (args.map(String::from).to_vec(), env)
    }

    fn all_set() -> TestHooks {
        TestHooks {
            gateway_profile: Some("/g.json".into()),
            no_sandbox: true,
            registration: Some("/r.json".into()),
            plan_data: Some("/p.json".into()),
            openai: Some("http://127.0.0.1:9/".into()),
            redact_off: true,
            plant_token: Some("plant-control-token".into()),
            env_capture_leaf: Some("/e".into()),
        }
    }

    #[test]
    fn the_test_only_flags_parse_only_under_test_fake_upstream() {
        let (args, env) = every_switch();
        let parsed = TestHooks::parse(&args, env).unwrap();
        if cfg!(feature = "test-fake-upstream") {
            assert_eq!(parsed, all_set());
        } else {
            assert_eq!(parsed, TestHooks::default());
        }
    }

    /// `name` as the only switch set, as an argument with a value or as a variable.
    #[cfg(feature = "test-fake-upstream")]
    fn only(name: &str) -> TestHooks {
        TestHooks::parse(&[name.to_string(), "/x".into()], |k| (k == name).then(|| "x".to_string())).unwrap()
    }

    #[cfg(feature = "test-fake-upstream")]
    #[test]
    fn switches_lists_the_seven_switches_of_1_7_and_g1s_env_capture_leaf() {
        assert_eq!(
            SWITCHES,
            [
                "--gateway-profile",
                "--no-sandbox",
                "--registration",
                "--plan-data",
                "ALETHIO_TEST_OPENAI",
                "ALETHIO_TEST_REDACT_OFF",
                "ALETHIO_TEST_PLANT_TOKEN",
                "--env-capture-leaf"
            ]
        );
        for name in SWITCHES {
            assert_ne!(only(name), TestHooks::default(), "{name} alone sets nothing");
        }
        assert_eq!(TestHooks::parse(&["--registration".into()], |_| None), Err("--registration needs a value".to_string()));
    }

    #[cfg(feature = "test-fake-upstream")]
    #[test]
    fn any_switch_but_registration_without_alethio_test_openai_refuses_to_start() {
        for name in SWITCHES.into_iter().filter(|n| *n != "ALETHIO_TEST_OPENAI") {
            assert_eq!(refuse_to_start(&only(name)), name != "--registration", "{name} alone");
        }
    }

    #[test]
    fn no_registration_no_fake_issuer_and_no_sandbox_refuses_to_start() {
        assert!(refuse_to_start(&TestHooks { no_sandbox: true, ..TestHooks::default() }));
        assert!(!refuse_to_start(&TestHooks::default()));
    }

    #[test]
    fn a_fake_issuer_with_every_switch_starts() {
        let hooks = all_set();
        assert!(!refuse_to_start(&hooks));
        assert_eq!(hooks.openai(), Some(TestOpenai { openai: Some("http://127.0.0.1:9/".into()), registration: Some("/r.json".into()) }));
        assert!(refuse_to_start(&TestHooks { openai: None, ..hooks }));
    }

    #[test]
    fn gateway_profile_is_read_from_its_switch_only_under_test_fake_upstream() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("g.json");
        std::fs::write(&path, r#"{"providers":[{"id":"fake","base":{"openai_responses":"http://127.0.0.1:9/v1"},"auth":"brokered"}],"models":[],"helper_models":[]}"#).unwrap();
        let ids = |h: &TestHooks| gateway_profile(h).map(|p| p.providers.into_iter().map(|p| p.id.as_str().to_string()).collect::<Vec<_>>());
        let set = TestHooks { gateway_profile: Some(path), ..TestHooks::default() };
        let bundled = ["deepseek", "openrouter", "openai-chatgpt"].map(String::from).to_vec();
        assert_eq!(ids(&TestHooks::default()), Ok(bundled.clone()));
        if cfg!(feature = "test-fake-upstream") {
            assert_eq!(ids(&set), Ok(vec!["fake".to_string()]));
            let missing = TestHooks { gateway_profile: Some(dir.path().join("none.json")), ..TestHooks::default() };
            assert!(ids(&missing).unwrap_err().starts_with("--gateway-profile "));
        } else {
            assert_eq!(ids(&set), Ok(bundled));
        }
    }

    #[test]
    fn plan_data_replaces_the_caps_and_timings_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let write = |name: &str, json: &str| {
            let path = dir.path().join(name);
            std::fs::write(&path, json).unwrap();
            TestHooks { plan_data: Some(path), ..TestHooks::default() }
        };
        let small = write("small.json", r#"{"caps": {"max_calls_per_turn": 3, "max_calls_per_hour_node": 5}, "pause_after_usage_limit_s": 1, "refresh_wait_s": 2}"#);
        let other = write("other.json", r#"{"caps": {"max_calls_per_turn": 3}, "issuer": "https://elsewhere.example"}"#);
        let bundled = PlanConfig::bundled();
        if cfg!(feature = "test-fake-upstream") {
            assert_eq!(
                plan_config(&small),
                Ok(PlanConfig {
                    caps: PlanCaps { max_calls_per_turn: 3, max_calls_per_hour_node: 5, ..bundled.caps.clone() },
                    pause_after_usage_limit_s: 1,
                    refresh_wait_s: 2,
                    ..bundled
                })
            );
            assert_eq!(plan_config(&other), Err("--plan-data: issuer is not one of the caps or timings".to_string()));
        } else {
            assert_eq!(plan_config(&small), Ok(bundled.clone()));
            assert_eq!(plan_config(&other), Ok(bundled));
        }
    }
}
