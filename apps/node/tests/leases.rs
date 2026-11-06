//! Tree budget leases on the node (M4 §1.13 (f)): a tree session's calls reserve inside the lease
//! `SwarmDO` granted this node, a call past it waits for a refill, a link drop leaves only what
//! is held, and the unused lease goes back when the tree's last local session ends.

mod common;

use std::sync::Arc;
use std::time::Duration;

use alethio_protocol::*;
use common::upstream::{Budgeted, gateway, one_call};
use serde_json::Value;
use tokio::sync::mpsc;

fn root() -> SessionId {
    SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap()
}

fn grant(tokens: u64, total: u64) -> BudgetLease {
    BudgetLease { grant: LeaseAmount { tokens, nanousd: 0 }, total_granted: LeaseAmount { tokens: total, nanousd: 0 }, lease_id: format!("lease-{}", ulid::Ulid::generate()) }
}

async fn frame(rx: &mut mpsc::UnboundedReceiver<String>) -> Value {
    let f = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await.expect("a frame").unwrap();
    let v: Value = serde_json::from_str(&f).unwrap();
    assert!(parse_node_to_cp(&f).is_ok(), "a valid NodeToCp frame: {f}");
    v
}

/// A tree session on a node linked to an M4 control plane, holding a lease of `tokens`.
async fn leased(tokens: u64) -> (Budgeted, SessionId, mpsc::UnboundedReceiver<String>) {
    let g = gateway(Duration::ZERO, vec![]).await;
    let r = root();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let leases = g.gateway.leases();
    leases.attach(tx, true);
    leases.set_refill_wait(Duration::from_secs(2));
    g.gateway.set_tree(&g.session, &r);
    leases.session_started(&r, LeaseAmount { tokens: 10 * one_call(), nanousd: 0 });
    let ask = frame(&mut rx).await;
    assert_eq!((ask["t"].as_str(), ask["root"].as_str()), (Some("budget_lease"), Some(r.as_str())));
    assert_eq!(ask["want"]["tokens"], 10 * one_call());
    leases.on_grant(&r, &grant(tokens, tokens));
    (g, r, rx)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_beyond_the_lease_waits_for_a_refill_and_is_rejected_budget_when_the_grant_is_0() {
    let (g, r, mut rx) = leased(one_call()).await;
    let g = Arc::new(g);
    let leases = g.gateway.leases();
    assert_eq!(g.call().await, 200, "the first call fits the lease");
    let waiting = tokio::spawn({
        let g = g.clone();
        async move { g.call().await }
    });
    let ask = frame(&mut rx).await;
    assert_eq!(ask["t"], "budget_lease", "the call past the lease asks for a refill");
    assert_eq!((ask["want"]["tokens"].as_u64(), ask["spent"]["tokens"].as_u64()), (Some(one_call()), Some(one_call())));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!waiting.is_finished(), "the call waits for the refill");
    leases.on_grant(&r, &grant(one_call(), 2 * one_call()));
    assert_eq!(waiting.await.unwrap(), 200, "a refill lets the waiting call through");

    let refused = tokio::spawn({
        let g = g.clone();
        async move { g.call().await }
    });
    assert_eq!(frame(&mut rx).await["t"], "budget_lease");
    leases.on_grant(&r, &grant(0, 2 * one_call()));
    assert_eq!(refused.await.unwrap(), 429, "an empty grant is rejected_budget");
    let logged = g.calls(3).await;
    assert_eq!(logged[2].outcome, ModelCallOutcome::RejectedBudget);
    assert_eq!(logged[2].error.as_deref(), Some("tree_budget_reached"));
    assert_eq!(Budgeted::spent(&logged), 2 * one_call(), "spend stayed inside the total grant");
    assert_eq!(*g.upstream_seen.lock().unwrap(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_link_drop_keeps_spending_inside_the_held_lease_only() {
    let (g, r, mut rx) = leased(2 * one_call()).await;
    let leases = g.gateway.leases();
    leases.detach();
    assert_eq!(g.call().await, 200);
    assert_eq!(g.call().await, 200, "the held lease still spends with the link down");
    let t = std::time::Instant::now();
    assert_eq!(g.call().await, 429, "past the held lease, with no answer, the call is refused");
    assert!(t.elapsed() >= Duration::from_secs(2), "it waited for a refill first");
    assert!(rx.try_recv().is_err(), "nothing reached a dropped link");
    assert_eq!(leases.held(&r).unwrap().spent_tokens, 2 * one_call());
    let (tx, mut rx2) = mpsc::unbounded_channel();
    leases.attach(tx, true);
    let again = frame(&mut rx2).await;
    assert_eq!(again["t"], "budget_lease", "the unanswered ask goes again on the next link");
    assert_eq!(Budgeted::spent(&g.calls(3).await), 2 * one_call());
}

#[tokio::test(flavor = "multi_thread")]
async fn unused_lease_is_returned_at_the_last_session_end() {
    let (g, r, mut rx) = leased(3 * one_call()).await;
    let leases = g.gateway.leases();
    leases.session_started(&r, LeaseAmount { tokens: one_call(), nanousd: 0 });
    assert!(rx.try_recv().is_err(), "a second session of the tree asks for nothing");
    assert_eq!(g.call().await, 200);
    leases.session_ended(&r);
    assert!(rx.try_recv().is_err(), "a session of the tree is still live");
    leases.session_ended(&r);
    let back = frame(&mut rx).await;
    assert_eq!(back["t"], "budget_lease");
    assert_eq!((back["want"]["tokens"].as_u64(), back["held"]["tokens"].as_u64(), back["spent"]["tokens"].as_u64()), (Some(0), Some(0), Some(one_call())), "{back}");
    assert_eq!(leases.held(&r), None, "the node holds nothing for the tree");
}

#[tokio::test(flavor = "multi_thread")]
async fn without_an_m4_control_plane_a_tree_is_not_leased() {
    let g = gateway(Duration::ZERO, vec![]).await;
    let r = root();
    let (tx, mut rx) = mpsc::unbounded_channel();
    g.gateway.leases().attach(tx, false);
    g.gateway.set_tree(&g.session, &r);
    g.gateway.leases().session_started(&r, LeaseAmount { tokens: 1, nanousd: 0 });
    assert_eq!(g.call().await, 200, "no lease is waited for");
    assert!(rx.try_recv().is_err(), "no budget_lease goes to an M3 control plane");
}
