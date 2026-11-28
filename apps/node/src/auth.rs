//! Who may launch on which login (M5.2 §1.2, §1.5). The node compiles the only pairs any build
//! may launch, the bundled `login-policy.json` can only narrow them, and a `LoginsOff` list
//! narrows them again. A login source never falls back to the gateway.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, OnceLock, PoisonError};

use alethio_protocol::login_policy::{LoginPolicy, login_policy};
use alethio_protocol::{HarnessId, LoginProvider, LoginRefusal, LoginState, ModelSource, SessionId};

use crate::logins::chatgpt::PlanModel;
use crate::tokens::{Grant, TokenRoute};

pub const LOGIN_PAIRS: &[(LoginProvider, &str)] = &[(LoginProvider::Openai, "codex"), (LoginProvider::Openai, "pi"), (LoginProvider::Openai, "dsh"), (LoginProvider::Anthropic, "claude-code")];

/// Where a launch's model calls go once the pair, the login's state and its model are settled.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Resolved {
    Gateway,
    Login(LoginProvider),
}

impl From<&ModelSource> for Resolved {
    fn from(source: &ModelSource) -> Self {
        match source {
            ModelSource::Gateway => Self::Gateway,
            ModelSource::Login { provider } => Self::Login(*provider),
        }
    }
}

/// `LOGIN_PAIRS ∩ policy ∖ off`. Rebuilt from the whole off list on every `LoginsOff`, so a later
/// frame can restore pairs but never add one the release lacks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EffectivePairs(Vec<(LoginProvider, HarnessId)>);

impl EffectivePairs {
    pub fn new(off: &[LoginProvider]) -> Self {
        Self::from_policy(login_policy(), off)
    }

    pub fn from_policy(policy: &LoginPolicy, off: &[LoginProvider]) -> Self {
        let pairs = LOGIN_PAIRS
            .iter()
            .filter(|(p, h)| policy.allows(*p, h) && !off.contains(p))
            .map(|(p, h)| (*p, HarnessId::parse(*h).expect("LOGIN_PAIRS holds valid harness ids")))
            .collect();
        Self(pairs)
    }

    pub fn allows(&self, provider: LoginProvider, harness: &HarnessId) -> bool {
        self.0.iter().any(|(p, h)| *p == provider && h == harness)
    }

    pub fn iter(&self) -> impl Iterator<Item = &(LoginProvider, HarnessId)> {
        self.0.iter()
    }
}

/// Live sessions launched on a login, per provider. `check` reads it; the launch registers under
/// `launch_gate` and releases when the session ends.
#[derive(Default)]
pub struct LiveLogins {
    by_session: Mutex<HashMap<SessionId, LoginProvider>>,
}

impl LiveLogins {
    pub fn register(&self, session: SessionId, provider: LoginProvider) {
        self.by_session.lock().unwrap_or_else(PoisonError::into_inner).insert(session, provider);
    }

    pub fn release(&self, session: &SessionId) {
        self.by_session.lock().unwrap_or_else(PoisonError::into_inner).remove(session);
    }

    pub fn count(&self, provider: LoginProvider) -> u32 {
        self.sessions(provider).len() as u32
    }

    pub fn sessions(&self, provider: LoginProvider) -> Vec<SessionId> {
        self.by_session.lock().unwrap_or_else(PoisonError::into_inner).iter().filter(|(_, p)| **p == provider).map(|(s, _)| s.clone()).collect()
    }
}

/// The launch decision. Pure: `state` and `models` are the broker's snapshot read at spawn time,
/// with no network call. The first refusal wins, in this order: the pair, the login's state, the
/// model, then `max_live`.
pub fn check(
    harness: &HarnessId,
    source: &ModelSource,
    model: &str,
    pairs: &EffectivePairs,
    state: LoginState,
    models: &[PlanModel],
    live: &LiveLogins,
) -> Result<Resolved, LoginRefusal> {
    let resolved = Resolved::from(source);
    let Resolved::Login(provider) = resolved else { return Ok(resolved) };
    if !pairs.allows(provider, harness) {
        return Err(LoginRefusal::ForbiddenByPolicy);
    }
    match state {
        LoginState::SignedIn => {}
        LoginState::SignedOut => return Err(LoginRefusal::SignedOut),
        LoginState::Expired => return Err(LoginRefusal::Expired),
        LoginState::NotEligible => return Err(LoginRefusal::NotEligible),
        LoginState::Unavailable => return Err(LoginRefusal::Unavailable),
        LoginState::NoSandbox => return Err(LoginRefusal::NoSandbox),
        LoginState::SandboxFailed => return Err(LoginRefusal::SandboxFailed),
    }
    if !models.iter().any(|m| m.slug == model) {
        return Err(LoginRefusal::Unavailable);
    }
    let max_live = login_policy().providers.get(&provider).map_or(0, |p| p.max_live);
    if live.count(provider) >= max_live {
        return Err(LoginRefusal::Busy);
    }
    Ok(resolved)
}

/// `chatgpt-plan.json`'s `helper_models`: per harness, the plan models its helper calls use.
fn helper_models(harness: &HarnessId) -> &'static [String] {
    #[derive(serde::Deserialize)]
    struct Data {
        helper_models: BTreeMap<String, Vec<String>>,
    }
    static HELPERS: OnceLock<BTreeMap<String, Vec<String>>> = OnceLock::new();
    let all = HELPERS.get_or_init(|| {
        serde_json::from_str::<Data>(include_str!("../data/chatgpt-plan.json")).expect("bundled chatgpt-plan.json loads").helper_models
    });
    all.get(harness.as_str()).map_or(&[], Vec::as_slice)
}

/// The grant for a session on `resolved`. A gateway session gets M5.1's grant. A plan session
/// gets its own plan model, then the harness's configured helper models that `listed` (the
/// broker's cache) has. A helper the account does not list is left out and logged, because the
/// session's model already answers for it (§1.5).
pub fn grant(session: SessionId, harness: HarnessId, resolved: Resolved, model: &str, listed: &[PlanModel]) -> Grant {
    match resolved {
        Resolved::Gateway => Grant::gateway(session, harness, model.to_string()),
        Resolved::Login(LoginProvider::Anthropic) => Grant { session, harness, route: TokenRoute::HubOnly, models: vec![] },
        Resolved::Login(LoginProvider::Openai) => {
            let mut models = vec![model.to_string()];
            for slug in helper_models(&harness) {
                if models.contains(slug) {
                    continue;
                }
                if listed.iter().any(|m| &m.slug == slug) {
                    models.push(slug.clone());
                } else {
                    eprintln!("plan_helper_unlisted {slug}");
                }
            }
            Grant { session, harness, route: TokenRoute::Plan, models }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(s: &str) -> HarnessId {
        HarnessId::parse(s).unwrap()
    }
    fn plan(slug: &str) -> PlanModel {
        PlanModel { slug: slug.into(), display_name: slug.into(), context_window: 1, max_output: 1 }
    }
    fn session() -> SessionId {
        SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap()
    }
    fn full() -> EffectivePairs {
        EffectivePairs::new(&[])
    }
    fn run(harness: &str, pairs: &EffectivePairs, state: LoginState, model: &str, listed: &[&str], live: &LiveLogins) -> Result<Resolved, LoginRefusal> {
        let models: Vec<PlanModel> = listed.iter().map(|s| plan(s)).collect();
        check(&h(harness), &ModelSource::Login { provider: LoginProvider::Openai }, model, pairs, state, &models, live)
    }
    const OPENAI: Resolved = Resolved::Login(LoginProvider::Openai);

    #[test]
    fn every_pair_in_login_policy_json_is_in_login_pairs() {
        let mut seen = 0;
        for (provider, p) in &login_policy().providers {
            for harness in &p.harnesses {
                assert!(LOGIN_PAIRS.iter().any(|(lp, lh)| lp == provider && lh == harness), "{provider:?} {harness} is not in LOGIN_PAIRS");
                seen += 1;
            }
        }
        assert_eq!(seen, 4);
    }

    #[test]
    fn no_loginsoff_list_makes_the_effective_set_exceed_login_pairs_and_policy() {
        let ceiling = full();
        assert_eq!(ceiling.iter().count(), 4);
        let mut lists: Vec<Vec<LoginProvider>> = vec![vec![]];
        for p in [LoginProvider::Openai, LoginProvider::Anthropic, LoginProvider::Openai] {
            let grown: Vec<_> = lists.iter().map(|l| [l.clone(), vec![p]].concat()).collect();
            lists.extend(grown);
        }
        for off in &lists {
            let eff = EffectivePairs::new(off);
            for (p, harness) in eff.iter() {
                assert!(ceiling.allows(*p, harness), "{off:?} added {p:?} {harness}");
                assert!(!off.contains(p), "{off:?} left {p:?} on");
            }
            let want = LOGIN_PAIRS.iter().filter(|(p, _)| !off.contains(p)).count();
            assert_eq!(eff.iter().count(), want, "{off:?}");
        }
        let text = include_str!("../../../packages/protocol/data/login-policy.json").replace(r#""harnesses": ["codex", "pi", "dsh"]"#, r#""harnesses": ["pi"]"#);
        let narrower = LoginPolicy::parse(&text).unwrap();
        let eff = EffectivePairs::from_policy(&narrower, &[]);
        assert_eq!(eff.iter().map(|(_, harness)| harness.as_str()).collect::<Vec<_>>(), ["pi", "claude-code"]);
    }

    #[test]
    fn an_openai_login_is_refused_for_claude_code() {
        let r = run("claude-code", &full(), LoginState::SignedIn, "gpt-5.5", &["gpt-5.5"], &LiveLogins::default());
        assert_eq!(r, Err(LoginRefusal::ForbiddenByPolicy));
    }

    fn claude(harness: &str, pairs: &EffectivePairs, state: LoginState, model: &str) -> Result<Resolved, LoginRefusal> {
        let models = ["opus", "sonnet", "haiku"].map(plan);
        check(&h(harness), &ModelSource::Login { provider: LoginProvider::Anthropic }, model, pairs, state, &models, &LiveLogins::default())
    }

    #[test]
    fn a_claude_login_runs_only_claude_code() {
        assert_eq!(claude("claude-code", &full(), LoginState::SignedIn, "sonnet"), Ok(Resolved::Login(LoginProvider::Anthropic)));
        for harness in ["codex", "pi", "dsh", "opencode", "test-panic"] {
            assert_eq!(claude(harness, &full(), LoginState::SignedIn, "sonnet"), Err(LoginRefusal::ForbiddenByPolicy), "{harness}");
        }
    }

    #[test]
    fn a_claude_login_is_refused_while_off_signed_out_or_on_a_model_it_does_not_offer() {
        let off = EffectivePairs::new(&[LoginProvider::Anthropic]);
        assert_eq!(claude("claude-code", &off, LoginState::SignedIn, "sonnet"), Err(LoginRefusal::ForbiddenByPolicy));
        assert_eq!(claude("claude-code", &full(), LoginState::SignedOut, "sonnet"), Err(LoginRefusal::SignedOut));
        assert_eq!(claude("claude-code", &full(), LoginState::NotEligible, "sonnet"), Err(LoginRefusal::NotEligible));
        assert_eq!(claude("claude-code", &full(), LoginState::SignedIn, "gpt-5.5"), Err(LoginRefusal::Unavailable));
        assert_eq!(claude("claude-code", &full(), LoginState::SignedIn, "deepseek-flash"), Err(LoginRefusal::Unavailable));
    }

    #[test]
    fn a_claude_plan_grant_buys_no_model_call() {
        let g = grant(session(), h("claude-code"), Resolved::Login(LoginProvider::Anthropic), "sonnet", &[plan("sonnet")]);
        assert_eq!(g.route, TokenRoute::HubOnly);
        assert!(g.models.is_empty());
    }

    #[test]
    fn opencode_runs_on_api_keys_only_and_is_never_paired_with_a_login() {
        assert!(LOGIN_PAIRS.iter().all(|(_, harness)| *harness != "opencode"), "no login of any provider, the Claude subscription included, may serve opencode");
        let r = run("opencode", &full(), LoginState::SignedIn, "gpt-5.5", &["gpt-5.5"], &LiveLogins::default());
        assert_eq!(r, Err(LoginRefusal::ForbiddenByPolicy));
        let gateway = check(&h("opencode"), &ModelSource::Gateway, "deepseek-flash", &full(), LoginState::SignedIn, &[], &LiveLogins::default());
        assert_eq!(gateway, Ok(Resolved::Gateway));
    }

    #[test]
    fn a_pair_outside_the_effective_set_is_forbidden_by_policy() {
        let live = LiveLogins::default();
        let off = EffectivePairs::new(&[LoginProvider::Openai]);
        for harness in ["codex", "pi", "dsh"] {
            assert_eq!(run(harness, &off, LoginState::SignedIn, "gpt-5.5", &["gpt-5.5"], &live), Err(LoginRefusal::ForbiddenByPolicy), "{harness}");
            assert_eq!(run(harness, &full(), LoginState::SignedIn, "gpt-5.5", &["gpt-5.5"], &live), Ok(OPENAI), "{harness}");
        }
    }

    #[test]
    fn a_login_over_max_live_is_busy() {
        let live = LiveLogins::default();
        let max = login_policy().providers[&LoginProvider::Openai].max_live;
        assert_eq!(max, 4);
        let sessions: Vec<SessionId> = (0..max).map(|_| session()).collect();
        for s in &sessions {
            assert_eq!(run("codex", &full(), LoginState::SignedIn, "gpt-5.5", &["gpt-5.5"], &live), Ok(OPENAI));
            live.register(s.clone(), LoginProvider::Openai);
        }
        assert_eq!(run("codex", &full(), LoginState::SignedIn, "gpt-5.5", &["gpt-5.5"], &live), Err(LoginRefusal::Busy));
        live.release(&sessions[0]);
        assert_eq!(live.count(LoginProvider::Openai), 3);
        assert_eq!(run("codex", &full(), LoginState::SignedIn, "gpt-5.5", &["gpt-5.5"], &live), Ok(OPENAI));
    }

    #[test]
    fn a_login_start_whose_model_broker_models_does_not_list_is_unavailable() {
        let live = LiveLogins::default();
        assert_eq!(run("pi", &full(), LoginState::SignedIn, "gpt-9", &["gpt-5.5"], &live), Err(LoginRefusal::Unavailable));
        assert_eq!(run("pi", &full(), LoginState::SignedIn, "gpt-5.5", &[], &live), Err(LoginRefusal::Unavailable));
    }

    #[test]
    fn a_login_whose_state_is_not_signed_in_is_refused_with_that_state() {
        let live = LiveLogins::default();
        for (state, why) in [
            (LoginState::SignedOut, LoginRefusal::SignedOut),
            (LoginState::Expired, LoginRefusal::Expired),
            (LoginState::NotEligible, LoginRefusal::NotEligible),
            (LoginState::Unavailable, LoginRefusal::Unavailable),
            (LoginState::NoSandbox, LoginRefusal::NoSandbox),
            (LoginState::SandboxFailed, LoginRefusal::SandboxFailed),
        ] {
            assert_eq!(run("codex", &full(), state, "gpt-5.5", &["gpt-5.5"], &live), Err(why));
        }
    }

    #[test]
    fn a_gateway_source_resolves_to_the_gateway_whatever_the_login_is() {
        let off = EffectivePairs::new(&[LoginProvider::Openai]);
        let r = check(&h("claude-code"), &ModelSource::Gateway, "deepseek-flash", &off, LoginState::SignedOut, &[], &LiveLogins::default());
        assert_eq!(r, Ok(Resolved::Gateway));
    }
}
