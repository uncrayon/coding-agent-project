//! Request limits the gateway applies before anything goes upstream (M3 §1.12).

use alethio_protocol::{SessionId, SessionLimits};

use super::Gateway;
use crate::tokens::lock_recover;

/// A session's own spend against its caps, ok calls only (M3 §1.2), and what its running calls
/// hold (carry-over (f)): a call is admitted only if its reservation fits beside both.
#[derive(serde::Serialize, serde::Deserialize)]
pub struct Fence {
    pub limits: SessionLimits,
    pub tokens: u64,
    pub nanousd: u64,
    pub reserved_tokens: u64,
    pub reserved_nanousd: u64,
    #[serde(skip)]
    pub durable: bool,
    #[serde(skip)]
    pub storage_failed: bool,
}

impl Fence {
    pub fn new(limits: SessionLimits) -> Self {
        Fence { limits, tokens: 0, nanousd: 0, reserved_tokens: 0, reserved_nanousd: 0, durable: false, storage_failed: false }
    }

    pub fn reached(&self) -> bool {
        self.limits.tokens.is_some_and(|c| self.tokens >= c) || self.limits.nanousd.is_some_and(|c| self.nanousd >= c)
    }

    fn refusal(&self, tokens: u64, nanousd: u64) -> Option<Rejected> {
        if self.storage_failed {
            Some(Rejected::Storage)
        } else if self.limits.tokens.is_some_and(|c| self.tokens + self.reserved_tokens + tokens > c) {
            Some(Rejected::Tokens)
        } else if self.limits.nanousd.is_some_and(|c| self.nanousd + self.reserved_nanousd + nanousd > c) {
            Some(Rejected::Nanousd)
        } else {
            None
        }
    }
}

/// Query parameters forwarded upstream, as exact `(name, value)` pairs; every other pair is dropped.
pub const QUERY_ALLOW: &[(&str, &str)] = &[("beta", "true")];

/// The upstream query string: the allowlisted pairs of `query`, in their original order.
pub fn allowed_query(query: Option<&str>) -> Option<String> {
    let kept: Vec<&str> = query?
        .split('&')
        .filter(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            QUERY_ALLOW.iter().any(|&(n, v)| n == name && v == value)
        })
        .collect();
    (!kept.is_empty()).then(|| kept.join("&"))
}

#[cfg(test)]
mod tests {
    use super::allowed_query;

    #[test]
    fn only_exact_allowlisted_pairs_survive() {
        assert_eq!(allowed_query(None), None);
        assert_eq!(allowed_query(Some("beta=true")).as_deref(), Some("beta=true"));
        assert_eq!(allowed_query(Some("key=sk-x&beta=true&beta=false&url=http://evil")).as_deref(), Some("beta=true"));
        assert_eq!(allowed_query(Some("beta")), None);
        assert_eq!(allowed_query(Some("Beta=true&beta=TRUE")), None);
    }
}

/// Carry-over (f): what a call holds against its session's caps (and its tree's lease) while it runs.
#[derive(Debug, PartialEq)]
pub struct Reservation {
    pub session: SessionId,
    pub tokens: u64,
    pub nanousd: u64,
    /// The tree whose lease also holds it, once the lease admitted it.
    pub root: Option<SessionId>,
}

#[derive(Debug, PartialEq)]
pub enum Rejected {
    Tokens,
    Nanousd,
    Storage,
}

/// Output tokens reserved, and set as the request's limit, for a capped call that names none.
pub const DEFAULT_RESERVED_OUTPUT: u64 = 8192;

/// Request bytes per input token the reservation assumes: under English text and JSON (about
/// four), so a reservation holds at least what the call can spend in nearly every request.
pub const BYTES_PER_INPUT_TOKEN: u64 = 3;

/// The fewest output tokens a capped call is sent with; below this the call is refused for budget.
pub const MIN_OUTPUT: u64 = 256;

/// Input tokens reserved for a request body of `body_bytes`.
pub fn reserved_input(body_bytes: usize) -> u64 {
    (body_bytes as u64).div_ceil(BYTES_PER_INPUT_TOKEN)
}

/// `reserved_input(body_bytes) + max_tokens`.
pub fn reserved_tokens(body_bytes: usize, max_tokens: u64) -> u64 {
    reserved_input(body_bytes) + max_tokens
}

impl Gateway {
    fn persist_fence(&self, session: &SessionId, fence: &mut Fence) -> Result<(), Rejected> {
        if !fence.durable { return Ok(()); }
        if fence.storage_failed { return Err(Rejected::Storage); }
        let state = serde_json::to_string(fence).expect("fence serializes");
        if self.store.save_gateway_fence(session, &state).is_err() {
            fence.storage_failed = true;
            return Err(Rejected::Storage);
        }
        Ok(())
    }

    pub(super) fn restore_required_fence(&self, session: &SessionId) {
        let mut fences = lock_recover(&self.fences);
        let Some(fence) = fences.get_mut(session) else { return };
        match self.store.load_gateway_fence(session) {
            Ok(Some(text)) => match serde_json::from_str::<Fence>(&text) {
                Ok(saved) => {
                    fence.tokens = saved.tokens.saturating_add(saved.reserved_tokens);
                    fence.nanousd = saved.nanousd.saturating_add(saved.reserved_nanousd);
                    let tighter = |a: Option<u64>, b: Option<u64>| match (a, b) { (Some(a), Some(b)) => Some(a.min(b)), (a, b) => a.or(b) };
                    fence.limits.tokens = tighter(fence.limits.tokens, saved.limits.tokens);
                    fence.limits.nanousd = tighter(fence.limits.nanousd, saved.limits.nanousd);
                }
                Err(_) => fence.storage_failed = true,
            },
            Ok(None) => {}
            Err(_) => fence.storage_failed = true,
        }
        fence.durable = true;
        let _ = self.persist_fence(session, fence);
    }

    /// What is left of a session's caps beside its spend and running reservations: `(tokens,
    /// nanousd)`, each `None` without that cap; `None` for a session without a fence.
    pub fn room(&self, session: &SessionId) -> Option<(Option<u64>, Option<u64>)> {
        let fences = lock_recover(&self.fences);
        let f = fences.get(session)?;
        let left = |cap: Option<u64>, used: u64| cap.map(|c| c.saturating_sub(used));
        Some((left(f.limits.tokens, f.tokens + f.reserved_tokens), left(f.limits.nanousd, f.nanousd + f.reserved_nanousd)))
    }

    /// Books a call's reservation against its session's caps. Any call has a reservation; one
    /// of a session without caps holds nothing back.
    pub fn reserve(&self, session: &SessionId, body_bytes: usize, max_tokens: u64, nanousd: u64) -> Result<Reservation, Rejected> {
        self.reserve_for_call(session, body_bytes, max_tokens, nanousd, false)
    }

    pub(super) fn reserve_for_call(&self, session: &SessionId, body_bytes: usize, max_tokens: u64, nanousd: u64, required: bool) -> Result<Reservation, Rejected> {
        let tokens = reserved_tokens(body_bytes, max_tokens);
        let mut fences = lock_recover(&self.fences);
        if required && !fences.get(session).is_some_and(|f| f.durable && !f.storage_failed && f.limits.nanousd.is_some()) { return Err(Rejected::Storage); }
        if let Some(f) = fences.get_mut(session) {
            if let Some(reason) = f.refusal(tokens, nanousd) {
                return Err(reason);
            }
            f.reserved_tokens += tokens;
            f.reserved_nanousd += nanousd;
            self.persist_fence(session, f)?;
        }
        Ok(Reservation { session: session.clone(), tokens, nanousd, root: None })
    }

    /// A call ended: its reservation is released and what it actually spent is counted.
    pub fn settle(&self, r: Reservation, actual_tokens: u64, actual_nanousd: u64) {
        if let Some(f) = lock_recover(&self.fences).get_mut(&r.session) {
            f.reserved_tokens = f.reserved_tokens.saturating_sub(r.tokens);
            f.reserved_nanousd = f.reserved_nanousd.saturating_sub(r.nanousd);
            f.tokens += actual_tokens;
            f.nanousd += actual_nanousd;
            let _ = self.persist_fence(&r.session, f);
        }
        if let Some(root) = &r.root {
            self.leases.settle(root, (r.tokens, r.nanousd), (actual_tokens, actual_nanousd));
        }
    }
}
