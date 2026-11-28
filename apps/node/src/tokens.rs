//! Per-session bearer tokens for the loopback server (M2 §1.6). A token lives as long as its
//! harness process group; a revoked token stays known so a late call is attributed and logged.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use alethio_protocol::{HarnessId, SessionId};
use base64::Engine as _;

/// Every critical section on a token map is one insert, remove or read, so a panic cannot leave
/// it half-written and a poisoned lock is safe to take.
pub fn lock_recover<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// `alt_` + 32 random bytes, base64url. Never logged.
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct SessionToken(String);

impl SessionToken {
    pub fn mint() -> Self {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).expect("os randomness");
        Self(format!("alt_{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)))
    }
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for SessionToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SessionToken(<redacted>)")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenRoute {
    /// The grant's model is a keyed gateway route.
    Gateway,
    /// A ChatGPT-plan session: the grant names the session's plan model and the harness's
    /// helper models. It buys calls only while the session has a turn running (M5.2 §1.8).
    Plan,
    /// A Claude-plan session: its `claude` reaches Anthropic with its own login, so the token
    /// reaches only the hub. Every gateway model call and listing on it is refused.
    HubOnly,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Grant {
    pub session: SessionId,
    pub harness: HarnessId,
    pub route: TokenRoute,
    /// Gateway: the one keyed model. Plan: the session's plan model, then its helper models.
    pub models: Vec<String>,
}

impl Grant {
    /// M5.1's grant.
    pub fn gateway(session: SessionId, harness: HarnessId, model: String) -> Self {
        Self { session, harness, route: TokenRoute::Gateway, models: vec![model] }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum TokenState {
    Live(Grant),
    Revoked(Grant),
}

impl TokenState {
    pub fn grant(&self) -> &Grant {
        match self {
            Self::Live(g) | Self::Revoked(g) => g,
        }
    }
}

#[derive(Default)]
pub struct Tokens {
    map: Mutex<HashMap<String, TokenState>>,
    /// Per session, the latest turn number seen and whether that turn is running.
    turns: Mutex<HashMap<SessionId, (u64, bool)>>,
    /// Learns every minted token, so no event ever carries one.
    redactor: Option<std::sync::Arc<crate::redact::Redactor>>,
}

impl Tokens {
    pub fn new(redactor: std::sync::Arc<crate::redact::Redactor>) -> Self {
        Self { map: Mutex::default(), turns: Mutex::default(), redactor: Some(redactor) }
    }

    pub fn mint(&self, grant: Grant) -> SessionToken {
        let token = SessionToken::mint();
        if let Some(r) = &self.redactor {
            r.add(&token.0);
        }
        lock_recover(&self.map).insert(token.0.clone(), TokenState::Live(grant));
        token
    }

    pub fn lookup(&self, token: &str) -> Option<TokenState> {
        lock_recover(&self.map).get(token).cloned()
    }

    /// A `Plan` token buys calls only while a turn is active (M5.2 §1.8). A call for an older
    /// turn than the current one is ignored, and so is a clear for a turn that is not the
    /// current one, so a late clear cannot end the next turn.
    pub fn set_turn_active(&self, session: &SessionId, turn: u64, active: bool) {
        let mut turns = lock_recover(&self.turns);
        match turns.get_mut(session) {
            Some((current, running)) if *current == turn => *running = active,
            Some((current, _)) if *current > turn || !active => {}
            _ => {
                turns.insert(session.clone(), (turn, active));
            }
        }
    }

    pub fn turn_active(&self, session: &SessionId) -> bool {
        self.running_turn(session).is_some()
    }

    /// The number of the session's turn while one is running.
    pub fn running_turn(&self, session: &SessionId) -> Option<u64> {
        lock_recover(&self.turns).get(session).and_then(|(turn, running)| running.then_some(*turn))
    }

    /// Marks every token of `session` revoked. Idempotent.
    pub fn revoke(&self, session: &SessionId) {
        lock_recover(&self.turns).remove(session);
        let mut map = lock_recover(&self.map);
        for state in map.values_mut() {
            if let TokenState::Live(g) = state
                && &g.session == session
            {
                *state = TokenState::Revoked(g.clone());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant() -> Grant {
        Grant::gateway(SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap(), HarnessId::parse("codex").unwrap(), "m".into())
    }

    #[test]
    fn revoked_token_stays_known() {
        let tokens = Tokens::default();
        let g = grant();
        let t = tokens.mint(g.clone());
        assert!(t.expose().starts_with("alt_") && t.expose().len() == 4 + 43);
        assert_eq!(tokens.lookup(t.expose()), Some(TokenState::Live(g.clone())));
        tokens.revoke(&g.session);
        tokens.revoke(&g.session);
        assert_eq!(tokens.lookup(t.expose()), Some(TokenState::Revoked(g)));
        assert_eq!(tokens.lookup("alt_unknown"), None);
        assert_eq!(format!("{t:?}"), "SessionToken(<redacted>)");
    }

    #[test]
    fn a_turn_clear_for_an_older_turn_leaves_the_current_turn_active() {
        let tokens = Tokens::default();
        let s = grant().session;
        assert!(!tokens.turn_active(&s));
        tokens.set_turn_active(&s, 1, true);
        tokens.set_turn_active(&s, 2, true);
        tokens.set_turn_active(&s, 1, false);
        assert!(tokens.turn_active(&s));
        tokens.set_turn_active(&s, 1, true);
        tokens.set_turn_active(&s, 2, false);
        assert!(!tokens.turn_active(&s), "the current turn's own clear ends it");
        tokens.set_turn_active(&s, 3, false);
        assert!(!tokens.turn_active(&s), "a clear for an unseen turn starts nothing");
        tokens.set_turn_active(&s, 3, true);
        assert!(tokens.turn_active(&s));
        tokens.revoke(&s);
        assert!(!tokens.turn_active(&s));
    }

    #[test]
    fn lock_recover_takes_a_poisoned_lock() {
        let m = std::sync::Arc::new(Mutex::new(1));
        let m2 = m.clone();
        let _ = std::thread::spawn(move || {
            let _g = m2.lock().unwrap();
            panic!("poison");
        })
        .join();
        assert!(m.is_poisoned());
        assert_eq!(*lock_recover(&m), 1);
    }
}
