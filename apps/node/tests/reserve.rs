//! Carry-over (f) on one node: the gateway reserves a call's worst case before forwarding it,
//! so concurrent calls cannot overshoot a session's cap, and a failed call frees its hold.

mod common;

use std::time::Duration;

use alethio_protocol::*;
use common::upstream::{Budgeted, gateway, one_call};

#[tokio::test(flavor = "multi_thread")]
async fn eight_concurrent_calls_with_room_for_3_by_reservation_spend_never_exceeds_the_cap() {
    let g = gateway(Duration::from_millis(400), vec![]).await;
    let cap = 3 * one_call();
    g.gateway.set_limits(&g.session, SessionLimits { tokens: Some(cap), nanousd: None });
    let calls: Vec<_> = (0..8).map(|_| g.call()).collect();
    let statuses = futures::future::join_all(calls).await;
    assert_eq!(statuses.iter().filter(|&&s| s == 200).count(), 3, "{statuses:?}");
    assert_eq!(statuses.iter().filter(|&&s| s == 429).count(), 5, "{statuses:?}");
    let logged = g.calls(8).await;
    assert_eq!(logged.iter().filter(|c| c.outcome == ModelCallOutcome::RejectedBudget).count(), 5);
    let spent = Budgeted::spent(&logged);
    assert_eq!(spent, cap, "each admitted call spent its whole reservation");
    assert!(spent <= cap, "spend {spent} over the cap {cap}");
    assert_eq!(*g.upstream_seen.lock().unwrap(), 3, "refused calls never went upstream");
    assert_eq!(g.call().await, 429, "the cap is spent");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reservation_is_released_when_the_call_fails() {
    let g = gateway(Duration::ZERO, vec![500]).await;
    g.gateway.set_limits(&g.session, SessionLimits { tokens: Some(one_call()), nanousd: None });
    assert_eq!(g.call().await, 500, "the upstream fails the first call");
    let first = g.calls(1).await;
    assert_eq!(first[0].outcome, ModelCallOutcome::UpstreamError);
    assert_eq!(g.call().await, 200, "its reservation was released, so the room is there again");
    assert_eq!(g.call().await, 429, "the second call spent the cap");
    let logged = g.calls(3).await;
    assert!(Budgeted::spent(&logged) <= one_call());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_capped_call_without_max_tokens_gets_the_reserved_limit_upstream() {
    let g = gateway(Duration::ZERO, vec![]).await;
    g.gateway.set_limits(&g.session, SessionLimits { tokens: Some(1_000_000), nanousd: None });
    let c = reqwest::Client::builder().no_proxy().build().unwrap();
    let body = serde_json::json!({"model": "deepseek-flash", "messages": [{"role": "user", "content": "hi"}]});
    assert_eq!(c.post(format!("{}/anthropic/v1/messages", g.url)).bearer_auth(&g.token).json(&body).send().await.unwrap().status(), 200);
    let logged = g.calls(1).await;
    assert_eq!(logged[0].tokens.as_ref().unwrap().output, alethio_node::gateway::limits::DEFAULT_RESERVED_OUTPUT, "upstream saw the reserved output limit");
}
