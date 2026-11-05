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

#[derive(Clone, Debug, PartialEq)]
pub struct Grant {
    pub session: SessionId,
    pub harness: HarnessId,
    pub model: String,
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
    /// Learns every minted token, so no event ever carries one.
    redactor: Option<std::sync::Arc<crate::redact::Redactor>>,
}

impl Tokens {
    pub fn new(redactor: std::sync::Arc<crate::redact::Redactor>) -> Self {
        Self { map: Mutex::default(), redactor: Some(redactor) }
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

    /// Marks every token of `session` revoked. Idempotent.
    pub fn revoke(&self, session: &SessionId) {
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
        Grant { session: SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap(), harness: HarnessId::parse("codex").unwrap(), model: "m".into() }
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
