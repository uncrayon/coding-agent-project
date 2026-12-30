//! `send` (§1.7): the bearer on the pinned client, the one 401 refresh and retry, the cut a
//! sign-out makes, and the models cache `refresh_models` fills.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use futures::StreamExt;
use futures::future::{AbortHandle, AbortRegistration, Abortable};
use reqwest::StatusCode;
use serde_json::Value;
use time::OffsetDateTime;
use tokio::sync::watch;
use tokio::time::Instant;

use super::pinned::{ApiRequest, TOKEN_TIMEOUT};
use super::refresh::{Refreshing, Trigger};
use super::{BrokerError, BrokerState, Inner, PlanCall, PlanModel, TokenFamily};
use crate::gateway::plan::{Mapped, PlanConfig};

/// One call's access token, and the generation it belongs to.
struct Bearer {
    value: http::HeaderValue,
    generation: u64,
}

impl PlanCall {
    fn request(&self, bearer: http::HeaderValue) -> ApiRequest<'static> {
        match self {
            PlanCall::Responses { body, headers } => {
                ApiRequest { method: reqwest::Method::POST, path: "/v1/responses", bearer, headers: headers.0.clone(), body: Some(body.clone()), timeout: None }
            }
            PlanCall::Models => {
                let mut headers = http::HeaderMap::new();
                headers.insert(http::header::ACCEPT, http::HeaderValue::from_static("application/json"));
                ApiRequest { method: reqwest::Method::GET, path: "/v1/models", bearer, headers, body: None, timeout: Some(TOKEN_TIMEOUT) }
            }
        }
    }
}

/// Whether a `send` should refresh now: no good access token, or fewer than
/// `refresh_when_left_s` left once `earliest_refresh_at` has passed.
fn due(family: &TokenFamily, now: OffsetDateTime, cfg: &PlanConfig) -> bool {
    match family.access(now) {
        None => true,
        Some(a) => a.expires_at - now < time::Duration::seconds(cfg.refresh_when_left_s as i64) && a.earliest_refresh_at.is_none_or(|e| e <= now),
    }
}

fn rebuild(status: StatusCode, version: http::Version, headers: http::HeaderMap, body: reqwest::Body) -> reqwest::Response {
    let mut res = http::Response::new(body);
    *res.status_mut() = status;
    *res.version_mut() = version;
    *res.headers_mut() = headers;
    reqwest::Response::from(res)
}

/// The response with a body that ends when a sign-out cuts the in-flight streams.
fn cut_body(res: reqwest::Response, mut cut: watch::Receiver<u64>) -> reqwest::Response {
    let (status, version, headers) = (res.status(), res.version(), res.headers().clone());
    let stream = res.bytes_stream().take_until(async move {
        let _ = cut.changed().await;
    });
    rebuild(status, version, headers, reqwest::Body::wrap_stream(stream))
}

/// A slug the plan's model names fit, and a display name a person can read.
fn listable(slug: &str, name: &str) -> bool {
    let b = slug.as_bytes();
    let slug_ok = b.len() <= 64 && b.first().is_some_and(u8::is_ascii_alphanumeric) && b.iter().all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(c));
    slug_ok && name.chars().count() <= 80 && !name.chars().any(char::is_control)
}

impl Inner {
    /// The access token for one call, read with `SignedIn` in one hold of the state mutex, which
    /// also registers the call for sign-out's cut. It starts at most one refresh, and waits on a
    /// running one until `deadline` only when it has no good token. `refused` is the generation
    /// of a token the API just answered 401.
    async fn bearer(self: &Arc<Self>, deadline: Instant, mut refused: Option<u64>) -> Result<(Bearer, watch::Receiver<u64>), BrokerError> {
        loop {
            let notified = self.settled.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut core = self.core.lock().await;
                let now = OffsetDateTime::now_utc();
                let BrokerState::SignedIn { family, .. } = &mut core.state else { return Err(core.state.unsent()) };
                let idle = matches!(family.refreshing, Refreshing::No);
                let trigger = match refused.take() {
                    Some(sent) if family.generation == sent => {
                        family.access = None;
                        idle.then_some(Trigger::Unauthorized)
                    }
                    _ => (idle && due(family, now, self.cfg)).then_some(Trigger::Expiry),
                };
                if let Some(t) = trigger {
                    self.start_refresh(&mut core, t);
                }
                let BrokerState::SignedIn { family, .. } = &core.state else { unreachable!("start_refresh keeps SignedIn") };
                if let Some(value) = family.access(now).and_then(|a| a.token.bearer()) {
                    return Ok((Bearer { value, generation: family.generation }, self.cut.subscribe()));
                }
                if !matches!(family.refreshing, Refreshing::Running { .. }) {
                    return Err(BrokerError::Unavailable);
                }
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return Err(BrokerError::Unavailable);
            }
        }
    }

    pub(super) async fn send(self: &Arc<Self>, call: PlanCall, abort: AbortRegistration) -> Result<reqwest::Response, BrokerError> {
        let wait = Duration::from_secs(self.cfg.refresh_wait_s);
        let (mut bearer, mut cut) = self.bearer(Instant::now() + wait, None).await?;
        let calls = async {
            let mut refreshed = false;
            loop {
                let res = self.pinned.api(call.request(bearer.value.clone())).await.map_err(|_| BrokerError::Unavailable)?;
                if res.status() != StatusCode::UNAUTHORIZED {
                    self.core.lock().await.limiter.reset(self.cfg);
                    if res.status() != StatusCode::FORBIDDEN {
                        return Ok(res);
                    }
                    let (version, headers) = (res.version(), res.headers().clone());
                    let body = res.bytes().await.map_err(|_| BrokerError::Unavailable)?;
                    let code = serde_json::from_slice::<Value>(&body).ok().and_then(|v| v["error"]["code"].as_str().map(String::from));
                    if code.is_some_and(|c| self.cfg.error_codes.get(&c) == Some(&Mapped::NotEligible)) {
                        self.not_eligible(bearer.generation).await;
                    }
                    return Ok(rebuild(StatusCode::FORBIDDEN, version, headers, body.into()));
                }
                let (version, headers) = (res.version(), res.headers().clone());
                let body = res.bytes().await.map_err(|_| BrokerError::Unavailable)?;
                let code = serde_json::from_slice::<Value>(&body).ok().and_then(|v| v["error"]["code"].as_str().map(String::from));
                if code.as_deref().is_some_and(|c| !self.cfg.refresh_on_401.iter().any(|r| r == c)) {
                    return Ok(rebuild(StatusCode::UNAUTHORIZED, version, headers, body.into()));
                }
                if refreshed {
                    eprintln!("chatgpt: the plan answered 401 again after a refresh");
                    return Err(BrokerError::Unavailable);
                }
                refreshed = true;
                bearer = self.bearer(Instant::now() + wait, Some(bearer.generation)).await?.0;
            }
        };
        let res = tokio::select! {
            res = Abortable::new(calls, abort) => res.unwrap_or(Err(BrokerError::Unavailable))?,
            _ = cut.changed() => return Err(BrokerError::SigningOut),
        };
        Ok(cut_body(res, cut))
    }

    /// The plan API answered 403 `user_not_eligible` (§1.8) to the grant of `generation`: the
    /// grant is kept only to revoke it at sign-out, as after a sign-in without the plan scope.
    async fn not_eligible(&self, generation: u64) {
        let mut core = self.core.lock().await;
        if !matches!(&core.state, BrokerState::SignedIn { family, .. } if family.generation == generation) {
            return;
        }
        if self.store(|db| super::store::save_status(db, super::store::Status::NotEligible)).is_err() {
            eprintln!("chatgpt: the login row could not record not_eligible");
        }
        let BrokerState::SignedIn { registration, family } = std::mem::replace(&mut core.state, BrokerState::Loading) else { unreachable!("matched SignedIn above") };
        core.state = BrokerState::NotEligible { registration, refresh: family.refresh };
        eprintln!("chatgpt: the plan answered user_not_eligible");
        self.publish(&core);
    }

    /// One `GET /v1/models` that replaces the cache: the entries whose `visibility` is `list`,
    /// less any whose slug or display name fails the check (each logged once). A failure
    /// empties it, so the offer reads `unavailable`.
    pub(super) async fn refresh_models(self: &Arc<Self>) -> Result<(), BrokerError> {
        let fetched = async {
            let res = self.send(PlanCall::Models, AbortHandle::new_pair().1).await?;
            if !res.status().is_success() {
                eprintln!("chatgpt: models answered {}", res.status().as_u16());
                return Err(BrokerError::Unavailable);
            }
            res.json::<Value>().await.map_err(|_| BrokerError::Unavailable)
        }
        .await;
        let mut core = self.core.lock().await;
        let result = match fetched {
            Ok(body) => {
                core.models = self.listed(&mut core.dropped, &body);
                Ok(())
            }
            Err(e) => {
                core.models.clear();
                Err(e)
            }
        };
        self.publish(&core);
        result
    }

    fn listed(&self, dropped: &mut HashSet<String>, body: &Value) -> Vec<PlanModel> {
        let entries = body["models"].as_array().map(Vec::as_slice).unwrap_or_default();
        let fallback = self.cfg.model_defaults.get("*");
        entries
            .iter()
            .filter(|m| m["visibility"] == "list")
            .filter_map(|m| {
                let (slug, name) = (m["slug"].as_str().unwrap_or_default(), m["display_name"].as_str());
                let Some(name) = name.filter(|n| listable(slug, n)) else {
                    let shown: String = slug.escape_debug().take(80).collect();
                    if dropped.insert(m["slug"].to_string()) {
                        eprintln!("chatgpt: models dropped the entry \"{shown}\": its slug or display_name fails the check");
                    }
                    return None;
                };
                let defaults = self.cfg.model_defaults.get(slug).or(fallback);
                let limit = |key: &str, default: Option<u64>| m[key].as_u64().or(default).unwrap_or(0);
                Some(PlanModel {
                    slug: slug.to_string(),
                    display_name: name.to_string(),
                    context_window: limit("context_window", defaults.map(|d| d.context_window)),
                    max_output: limit("max_output_tokens", defaults.map(|d| d.max_output)),
                })
            })
            .collect()
    }

    /// Whether a good access token is held now, so a models fetch starts no refresh.
    pub(super) async fn has_access(&self) -> bool {
        matches!(&self.core.lock().await.state, BrokerState::SignedIn { family, .. } if family.access(OffsetDateTime::now_utc()).is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::super::rig::*;
    use super::super::{BrokerError, PlanCall, PlanHeaders};
    use alethio_protocol::{LoginDetail, LoginState};
    use futures::StreamExt;
    use futures::future::AbortHandle;
    use rusqlite::types::Value::Blob;
    use serde_json::json;
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    use tokio::sync::Semaphore;

    fn token_expired() -> ApiAnswer {
        ApiAnswer::Status(401, json!({"error": {"code": "token_expired"}}))
    }

    fn blob(token: &str) -> rusqlite::types::Value {
        Blob(token.as_bytes().to_vec())
    }

    #[tokio::test]
    async fn twenty_concurrent_sends_near_expiry_cause_one_refresh() {
        let r = signed_in(config(|_| {})).await;
        let first_access = r.fake.access_tokens()[0].clone();
        r.drop_access(Some(100)).await;
        let sends = futures::future::join_all((0..20).map(|_| r.models_call())).await;
        assert!(sends.iter().all(|s| s.as_ref().is_ok_and(|res| res.status() == 200)));
        r.until("the refresh", |r| r.fake.refresh_tokens().len() == 2).await;
        r.settled().await;
        assert_eq!(r.fake.refreshes().len(), 1, "one refresh, while the token still in hand served the sends");
        assert!(r.bearers()[1..=20].iter().all(|b| *b == first_access));

        r.drop_access(None).await;
        let sends = futures::future::join_all((0..20).map(|_| r.models_call())).await;
        assert!(sends.iter().all(|s| s.as_ref().is_ok_and(|res| res.status() == 200)));
        assert_eq!(r.fake.refreshes().len(), 2, "one refresh, which every send waited on");
        let newest = r.fake.access_tokens().last().unwrap().clone();
        assert!(r.bearers()[21..].iter().all(|b| *b == newest));
    }

    #[tokio::test]
    async fn a_refresh_commits_the_new_refresh_token_before_the_new_access_token_is_used() {
        let r = signed_in(config(|_| {})).await;
        r.fake.state.lock().unwrap().probe = Some(r.stored_refresh_reader());
        r.drop_access(None).await;
        assert_eq!(r.models_call().await.unwrap().status(), 200);
        let (access, refresh) = (r.fake.access_tokens().last().unwrap().clone(), r.fake.refresh_tokens().last().unwrap().clone());
        let used = r.fake.all_seen().into_iter().find(|s| s.authorization.as_deref() == Some(&format!("Bearer {access}"))).expect("the new access token was used");
        assert_eq!(used.probe, Some(refresh), "the file held the new refresh token when the new access token first reached the API");
    }

    #[tokio::test]
    async fn an_unknown_outcome_is_retried_once_after_10_s_and_sends_needing_a_new_token_answer_unavailable_meanwhile() {
        let r = signed_in(config(|c| c.unknown_retry_after_s = 10)).await;
        r.drop_access(None).await;
        r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Drop { rotated: false }));
        let begun = Instant::now();
        assert_eq!(r.models_call().await.err(), Some(BrokerError::Unavailable));
        assert_eq!(r.refreshing().await, "pending");
        for _ in 0..3 {
            let asked = Instant::now();
            assert_eq!(r.models_call().await.err(), Some(BrokerError::Unavailable));
            assert!(asked.elapsed() < Duration::from_millis(200), "at once");
        }
        assert_eq!(r.fake.refreshes().len(), 1, "no second refresh meanwhile");
        r.until("the retry", |r| r.fake.refreshes().len() == 2).await;
        let waited = begun.elapsed();
        assert!(waited >= Duration::from_secs(10) && waited < Duration::from_secs(12), "{waited:?}");
        r.until("the retry's commit", |r| r.column("refresh") == blob(r.fake.refresh_tokens().last().unwrap())).await;
        assert_eq!(r.models_call().await.unwrap().status(), 200);
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(r.fake.refreshes().len(), 2, "once");
    }

    #[tokio::test]
    async fn a_send_waiting_on_a_refresh_answers_unavailable_after_refresh_wait_s() {
        let r = signed_in(config(|c| c.refresh_wait_s = 1)).await;
        r.drop_access(None).await;
        let gate = Arc::new(Semaphore::new(0));
        r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Hold(gate.clone())));
        let asked = Instant::now();
        assert_eq!(r.models_call().await.err(), Some(BrokerError::Unavailable));
        let waited = asked.elapsed();
        assert!(waited >= Duration::from_secs(1) && waited < Duration::from_millis(1800), "{waited:?}");
        assert_eq!(r.refreshing().await, "running", "the refresh goes on");
        gate.add_permits(1);
        r.until("the refresh", |r| r.fake.refresh_tokens().len() == 2).await;
        assert_eq!(r.models_call().await.unwrap().status(), 200);
        assert_eq!(r.fake.refreshes().len(), 1);
    }

    #[tokio::test]
    async fn no_network_call_runs_under_the_state_mutex() {
        let r = signed_in(config(|_| {})).await;
        let free = |r: &Rig| r.broker.inner.core.try_lock().is_ok();
        let gate = Arc::new(Semaphore::new(0));
        r.drop_access(None).await;
        r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Hold(gate.clone())));
        tokio::join!(async { assert_eq!(r.models_call().await.unwrap().status(), 200) }, async {
            r.until("the held refresh", |r| r.fake.refreshes().len() == 1).await;
            assert!(free(&r), "while the token endpoint holds its answer");
            gate.add_permits(1);
        });
        r.fake.script(|s| s.api.push_back(ApiAnswer::Hold(gate.clone())));
        tokio::join!(async { assert_eq!(r.models_call().await.unwrap().status(), 200) }, async {
            r.until("the held call", |r| r.bearers().len() == 3).await;
            assert!(free(&r), "while the plan API holds its answer");
            gate.add_permits(1);
        });
        r.fake.script(|s| s.revoke_hold_ms = 500);
        tokio::join!(async { assert!(r.sign_out().await.is_ok()) }, async {
            r.until("the held revocation", |r| !r.fake.seen("/oauth/revoke").is_empty()).await;
            assert!(free(&r), "while the revocation endpoint holds its answer");
        });
    }

    #[tokio::test]
    async fn a_503_keeps_the_grant() {
        let r = signed_in(config(|_| {})).await;
        let refresh = r.fake.refresh_tokens()[0].clone();
        r.fake.script(|s| s.api.push_back(ApiAnswer::Status(503, json!({"error": {"code": "server_is_overloaded"}}))));
        assert_eq!(r.models_call().await.unwrap().status(), 503, "the caller maps it");
        assert_eq!((r.fake.refreshes().len(), r.column("refresh"), r.broker.login_state()), (0, blob(&refresh), LoginState::SignedIn));
        assert_eq!(r.models_call().await.unwrap().status(), 200);
    }

    #[tokio::test]
    async fn a_401_refreshes_once_and_ignores_earliest_refresh_at() {
        let r = signed_in_as(config(|_| {}), |s| s.earliest_refresh_in = Some(3600)).await;
        r.drop_access(None).await;
        assert_eq!(r.models_call().await.unwrap().status(), 200);
        assert_eq!(r.fake.refreshes().len(), 1);
        r.drop_access(Some(100)).await;
        assert_eq!(r.models_call().await.unwrap().status(), 200);
        assert_eq!(r.fake.refreshes().len(), 1, "earliest_refresh_at holds back a refresh near expiry");
        r.fake.script(|s| s.api.push_back(token_expired()));
        assert_eq!(r.models_call().await.unwrap().status(), 200, "refreshed and retried");
        assert_eq!(r.fake.refreshes().len(), 2, "a 401 does not wait for earliest_refresh_at");
        let bearers = r.bearers();
        assert_eq!(bearers[bearers.len() - 1], *r.fake.access_tokens().last().unwrap());
        assert_ne!(bearers[bearers.len() - 2], bearers[bearers.len() - 1]);
    }

    #[tokio::test]
    async fn a_401_with_a_code_outside_refresh_on_401_does_not_refresh() {
        let r = signed_in(config(|_| {})).await;
        let refused = json!({"error": {"code": "subscription_sharing_invalid_user"}});
        r.fake.script(|s| s.api.push_back(ApiAnswer::Status(401, refused.clone())));
        let res = r.models_call().await.unwrap();
        assert_eq!(res.status(), 401, "it goes to the caller's default arm");
        assert_eq!(res.json::<serde_json::Value>().await.unwrap(), refused);
        assert_eq!((r.fake.refreshes().len(), r.broker.login_state()), (0, LoginState::SignedIn));
    }

    #[tokio::test]
    async fn a_401_after_a_good_refresh_keeps_the_grant_and_answers_unavailable() {
        let r = signed_in(config(|_| {})).await;
        r.fake.script(|s| s.api.extend([token_expired(), token_expired()]));
        assert_eq!(r.models_call().await.err(), Some(BrokerError::Unavailable));
        assert_eq!(r.fake.refreshes().len(), 1, "one refresh");
        assert_eq!((r.column("refresh"), r.broker.login_state()), (blob(r.fake.refresh_tokens().last().unwrap()), LoginState::SignedIn), "the new grant is kept");
        assert_eq!(r.models_call().await.unwrap().status(), 200);
    }

    #[tokio::test]
    async fn repeated_401s_stay_within_the_backoff_and_the_hourly_cap() {
        let r = signed_in(config(|c| {
            c.refresh_backoff = crate::gateway::plan::RefreshBackoff { first_s: 1, max_s: 2 };
            c.max_refresh_per_hour = 3;
        }))
        .await;
        r.fake.script(|s| s.api.extend((0..200).map(|_| ApiAnswer::Always(401, json!({"error": {"code": "invalid_token"}})))));
        let begun = Instant::now();
        let mut at = vec![];
        while begun.elapsed() < Duration::from_secs(5) {
            let before = r.fake.refreshes().len();
            let _ = r.models_call().await;
            if r.fake.refreshes().len() > before {
                at.push(begun.elapsed());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(at.len(), 3, "the hourly cap: {at:?}");
        assert!(at[1] - at[0] >= Duration::from_millis(900) && at[2] - at[1] >= Duration::from_millis(1900), "the backoff doubles: {at:?}");
        assert_eq!(r.broker.login_state(), LoginState::SignedIn, "the grant is kept");
    }

    #[tokio::test]
    async fn a_failed_commit_keeps_the_new_token_in_memory_never_sends_the_old_one_again_never_uses_the_new_access_token_and_retries_the_commit() {
        let r = signed_in(config(|_| {})).await;
        let old = r.fake.refresh_tokens()[0].clone();
        r.drop_access(None).await;
        let gate = Arc::new(Semaphore::new(0));
        r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Hold(gate.clone())));
        let (sent, lock) = tokio::join!(r.models_call(), async {
            r.until("the refresh request", |r| r.fake.refreshes().len() == 1).await;
            let lock = r.lock_file();
            gate.add_permits(1);
            r.until("the answer", |r| r.fake.refresh_tokens().len() == 2).await;
            lock
        });
        assert_eq!(sent.err(), Some(BrokerError::Unavailable));
        assert_eq!(r.refreshing().await, "unsaved");
        let (new_access, new_refresh) = (r.fake.access_tokens().last().unwrap().clone(), r.fake.refresh_tokens().last().unwrap().clone());
        assert_eq!(r.models_call().await.err(), Some(BrokerError::Unavailable), "the new access token waits for the commit");
        assert!(!r.bearers().contains(&new_access));
        assert_eq!(r.fake.refreshes().len(), 1, "the old token is not sent again");
        drop(lock);
        r.until("the commit's retry", |r| r.column("refresh") == blob(&new_refresh)).await;
        assert_eq!(r.models_call().await.unwrap().status(), 200);
        assert_eq!(r.bearers().last(), Some(&new_access), "used only after the commit");
        assert_eq!((r.fake.refreshes().len(), r.fake.refreshes()[0].params["refresh_token"].clone()), (1, old));
    }

    #[tokio::test]
    async fn a_send_outside_signed_in_starts_no_refresh() {
        let r = signed_in(config(|_| {})).await;
        r.drop_access(None).await;
        let gate = tokio::sync::Mutex::new(());
        let ticket = r.broker.begin_sign_out(Default::default(), &super::super::LaunchGuard(gate.lock().await)).await.ok().unwrap();
        assert_eq!(r.models_call().await.err(), Some(BrokerError::SigningOut));
        assert!(r.broker.finish_sign_out(ticket).await.is_ok());
        assert_eq!(r.models_call().await.err(), Some(BrokerError::SignedOut));

        let r = signed_in(config(|_| {})).await;
        r.drop_access(None).await;
        r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Status(400, json!({"error": "invalid_grant"}))));
        assert_eq!(r.broker.check().await, LoginState::Expired);
        assert_eq!(r.models_call().await.err(), Some(BrokerError::Expired));

        let ineligible = signed_in_as(config(|_| {}), |s| s.scope = "openid offline_access".into()).await;
        assert_eq!(ineligible.models_call().await.err(), Some(BrokerError::NotEligible));
        assert_eq!((r.fake.refreshes().len(), ineligible.fake.refreshes().len()), (1, 0), "only the check refreshed");
    }

    #[tokio::test]
    async fn no_caller_receives_the_token() {
        let r = signed_in(config(|_| {})).await;
        r.drop_access(None).await;
        let mut seen = vec![];
        let headers = PlanHeaders(http::HeaderMap::from_iter([(http::header::CONTENT_TYPE, http::HeaderValue::from_static("application/json"))]));
        let body = bytes::Bytes::from_static(br#"{"model":"gpt-5.5","stream":true,"store":false,"input":[]}"#);
        let calls = [PlanCall::Models, PlanCall::Responses { body, headers }];
        r.fake.script(|s| s.api.extend([token_expired(), ApiAnswer::Status(401, json!({"error": {"code": "subscription_sharing_invalid_user"}}))]));
        for call in calls.into_iter().chain([PlanCall::Models, PlanCall::Models]) {
            match r.broker.send(call, AbortHandle::new_pair().1).await {
                Ok(res) => {
                    seen.push(format!("{res:?} {:?}", res.headers()));
                    seen.push(res.text().await.unwrap());
                }
                Err(e) => seen.push(format!("{e:?}")),
            }
        }
        assert!(r.sign_out().await.is_ok());
        seen.push(format!("{:?}", r.models_call().await.err()));
        let tokens = r.fake.tokens();
        assert!(tokens.len() >= 5 && r.fake.refreshes().len() >= 2, "the calls refreshed: {}", tokens.len());
        for t in &tokens {
            assert!(seen.iter().all(|s| !s.contains(t.as_str())), "a caller received a token");
        }
    }

    #[tokio::test]
    async fn a_stopped_refresh_republishes_unavailable_at_the_access_tokens_expires_at_with_no_other_trigger() {
        let r = signed_in(config(|_| {})).await;
        let expires = Instant::now() + Duration::from_secs(3);
        r.drop_access(Some(3)).await;
        r.fake.script(|s| s.refresh.extend([RefreshAnswer::Drop { rotated: false }, RefreshAnswer::Drop { rotated: false }]));
        assert_eq!(r.models_call().await.unwrap().status(), 200, "the token in hand still serves");
        r.until("the stop", |r| r.fake.refreshes().len() == 2).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(r.refreshing().await, "stopped");
        assert_eq!((r.broker.login_state(), r.broker.detail()), (LoginState::SignedIn, None), "the access token is still good");
        let mut changes = r.broker.changes();
        changes.mark_unchanged();
        changes.changed().await.unwrap();
        assert!(Instant::now() >= expires, "published at expires_at, not before");
        assert!(Instant::now() < expires + Duration::from_secs(1));
        assert_eq!((*changes.borrow(), r.broker.detail()), (LoginState::Unavailable, Some(LoginDetail::RefreshStopped)));
        assert_eq!(r.fake.refreshes().len(), 2, "nothing else ran");
    }

    #[tokio::test]
    async fn sign_out_cuts_every_in_flight_send_and_its_stream() {
        let r = signed_in(config(|_| {})).await;
        let gate = Arc::new(Semaphore::new(0));
        r.fake.script(|s| s.api.extend([ApiAnswer::Trickle, ApiAnswer::Hold(gate.clone())]));
        let mut stream = r.models_call().await.unwrap().bytes_stream();
        assert!(stream.next().await.is_some_and(|c| c.is_ok()), "the stream flows");
        let (held, signed_out) = tokio::join!(r.models_call(), async {
            r.until("the held call", |r| r.bearers().len() == 3).await;
            r.sign_out().await
        });
        assert!(signed_out.is_ok());
        assert_eq!(held.err(), Some(BrokerError::SigningOut), "a call waiting on its answer");
        let ended = tokio::time::timeout(Duration::from_secs(2), async { while stream.next().await.is_some() {} }).await;
        assert!(ended.is_ok(), "the stream was cut");
        gate.add_permits(1);
    }
}
