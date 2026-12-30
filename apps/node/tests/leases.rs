//! Tree budget leases on the node (M4 §1.13 (f)): a tree session's calls reserve inside the lease
//! `SwarmDO` granted this node, a call past it waits for a refill, a link drop leaves only what
//! is held, and the unused lease goes back when the tree's last local session ends.

mod common;

use std::sync::Arc;
use std::time::Duration;

use alethio_protocol::*;
use alethio_node::gateway::leases::{LeaseCheck, TreeLeases};
use common::upstream::{Budgeted, gateway, gateway_priced, gateway_spending, one_call};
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
    leased_on(gateway(Duration::ZERO, vec![]).await, tokens).await
}

async fn leased_on(g: Budgeted, tokens: u64) -> (Budgeted, SessionId, mpsc::UnboundedReceiver<String>) {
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

/// A request that names `max_tokens` of output, and what its input reserves.
fn asking_for(max_tokens: u64) -> (serde_json::Value, u64) {
    let mut body = common::upstream::request();
    body["max_tokens"] = max_tokens.into();
    let input = alethio_node::gateway::limits::reserved_input(serde_json::to_vec(&body).unwrap().len());
    (body, input)
}

/// `SwarmDO`'s rule: a grant is the ask, or half of what no node holds when that is less.
fn control_plane(leases: Arc<alethio_node::gateway::leases::TreeLeases>, root: SessionId, mut rx: mpsc::UnboundedReceiver<String>, cap: u64, mut granted: u64, after: Duration) -> Arc<std::sync::Mutex<Vec<u64>>> {
    let asks = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = asks.clone();
    tokio::spawn(async move {
        while let Some(f) = rx.recv().await {
            let want = serde_json::from_str::<Value>(&f).unwrap()["want"]["tokens"].as_u64().unwrap();
            seen.lock().unwrap().push(want);
            tokio::time::sleep(after).await;
            let n = want.min((cap - granted) / 2);
            granted += n;
            leases.on_grant(&root, &grant(n, granted));
        }
    });
    asks
}

fn outputs(calls: &[ModelCall]) -> Vec<u64> {
    calls.iter().map(|c| c.tokens.as_ref().map_or(0, |t| t.output)).collect()
}

/// A harness that names far more output than the tree's cap can hold, as dsh does: asking on
/// until it fits would take the cap from the nodes beside it.
#[tokio::test(flavor = "multi_thread")]
async fn a_tree_that_cannot_give_a_whole_call_is_asked_once_and_the_call_fits_what_it_gave() {
    let cap = 200_000;
    let (g, r, rx) = leased(cap / 2).await;
    let leases = g.gateway.leases();
    let asks = control_plane(leases.clone(), r.clone(), rx, cap, cap / 2, Duration::ZERO);
    let (body, input) = asking_for(150_000);
    assert_eq!(g.send(&body).await, 200);
    assert_eq!(*asks.lock().unwrap(), [input + 150_000], "one ask, for the whole call");
    assert_eq!(leases.held(&r).unwrap().granted_tokens, cap / 2 + cap / 4, "a quarter is still the other machines'");
    assert_eq!(Budgeted::spent(&g.calls(1).await), (cap / 2 + cap / 4) / 2, "its output was lowered to half of what the lease holds");

    // Until the lease's room runs out.
    while asks.lock().unwrap().len() == 1 {
        assert_eq!(g.send(&body).await, 200);
    }
    let useful = input + alethio_node::gateway::limits::DEFAULT_RESERVED_OUTPUT;
    assert_eq!(asks.lock().unwrap()[1..], [useful], "a short tree is asked for a useful output, not for the whole call");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tree_with_cap_to_spare_keeps_the_harnesses_max_tokens_after_its_lease_is_spent() {
    let (body, input) = asking_for(32_000);
    let (g, r, rx) = leased(input + 32_000).await;
    let asks = control_plane(g.gateway.leases(), r.clone(), rx, 4_000_000, input + 32_000, Duration::ZERO);
    for _ in 0..3 {
        assert_eq!(g.send(&body).await, 200);
    }
    assert_eq!(outputs(&g.calls(3).await), [32_000; 3]);
    assert_eq!(*asks.lock().unwrap(), [input + 32_000; 2]);
}

/// Two calls of one tree, the second `stagger` after the first and both in flight at once,
/// against a control plane that takes 50 ms to answer. Returns their statuses, the tokens the
/// node was granted and each call's output.
async fn overlapping(cap: u64, lease: u64, max_tokens: u64, stagger: Duration) -> ([u16; 2], u64, Vec<u64>) {
    let (g, r, rx) = leased_on(gateway(Duration::from_millis(300), vec![]).await, lease).await;
    let g = Arc::new(g);
    let leases = g.gateway.leases();
    control_plane(leases.clone(), r.clone(), rx, cap, lease, Duration::from_millis(50));
    let (body, _) = asking_for(max_tokens);
    let send = |wait: Duration| {
        let (g, body) = (g.clone(), body.clone());
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            g.send(&body).await
        })
    };
    let (first, second) = (send(Duration::ZERO), send(stagger));
    let statuses = [first.await.unwrap(), second.await.unwrap()];
    (statuses, leases.held(&r).unwrap().granted_tokens, outputs(&g.calls(2).await))
}

#[tokio::test(flavor = "multi_thread")]
async fn overlapping_calls_on_a_short_tree_both_run_and_leave_the_other_machines_a_share() {
    for (cap, max_tokens) in [(357_000, 384_000), (200_000, 150_000)] {
        for ms in [0, 5, 20, 40, 80] {
            let (statuses, granted, _) = overlapping(cap, cap / 2, max_tokens, Duration::from_millis(ms)).await;
            assert_eq!(statuses, [200, 200], "cap {cap}, {ms} ms apart, node granted {granted}");
            assert!(granted < cap, "cap {cap}, {ms} ms apart: the node took all of it");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn overlapping_calls_with_cap_to_spare_keep_the_harnesses_max_tokens() {
    for ms in [0, 20, 80] {
        // The first lease holds one call, not both.
        let (statuses, _, output) = overlapping(4_000_000, 60_000, 40_000, Duration::from_millis(ms)).await;
        assert_eq!((statuses, output), ([200, 200], vec![40_000; 2]), "{ms} ms apart");
    }
}

/// A request with `bytes` of prompt that names `max_tokens` of output.
fn big(max_tokens: u64, bytes: usize) -> Value {
    let (mut body, _) = asking_for(max_tokens);
    body["messages"][0]["content"] = "x".repeat(bytes).into();
    body
}

#[tokio::test(flavor = "multi_thread")]
async fn a_helper_capped_under_its_max_tokens_never_leases_more_than_its_cap_covers() {
    let (own_cap, cap) = (50_000, 300_000);
    for ms in [0, 5, 20] {
        let g = Arc::new(gateway_spending(Duration::from_millis(300), vec![], 500).await);
        let r = root();
        let (tx, rx) = mpsc::unbounded_channel();
        let leases = g.gateway.leases();
        leases.attach(tx, true);
        leases.set_refill_wait(Duration::from_secs(3));
        g.gateway.set_tree(&g.session, &r);
        g.gateway.set_limits(&g.session, SessionLimits { tokens: Some(own_cap), nanousd: None });
        leases.session_started(&r, LeaseAmount { tokens: own_cap, nanousd: 0 });
        let (body, _) = asking_for(384_000);
        let send = |wait: u64| {
            let (g, body) = (g.clone(), body.clone());
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(wait)).await;
                g.send(&body).await
            })
        };
        // Both calls wait for the first grant.
        let calls = [send(0), send(ms)];
        tokio::time::sleep(Duration::from_millis(100)).await;
        let asks = control_plane(leases.clone(), r.clone(), rx, cap, 0, Duration::from_millis(50));
        for call in calls {
            call.await.unwrap();
        }
        let asks = asks.lock().unwrap().clone();
        assert!(asks.iter().all(|a| *a <= own_cap), "{ms} ms apart, asks {asks:?}");
        let granted = leases.held(&r).unwrap().granted_tokens;
        assert!(granted <= 2 * own_cap, "{ms} ms apart: the node holds {granted} for a helper that may spend {own_cap}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_the_tree_cannot_hold_yet_waits_for_a_running_call_to_settle() {
    let cap = 357_000;
    let g = gateway_spending(Duration::from_millis(1000), vec![], 500).await;
    let (g, r, rx) = leased_on(g, cap / 2).await;
    let g = Arc::new(g);
    let leases = g.gateway.leases();
    control_plane(leases.clone(), r.clone(), rx, cap, cap / 2, Duration::from_millis(50));
    let body = big(384_000, 90_000);
    let calls: Vec<_> = (0..4u64)
        .map(|i| {
            let (session, token) = g.other();
            g.gateway.set_tree(&session, &r);
            let (g, body) = (g.clone(), body.clone());
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(i * 20)).await;
                g.send_as(&token, &body).await
            })
        })
        .collect();
    let mut statuses = Vec::new();
    for call in calls {
        statuses.push(call.await.unwrap());
    }
    let granted = leases.held(&r).unwrap().granted_tokens;
    assert_eq!(statuses, [200; 4], "node granted {granted}");
    assert!(granted < cap, "the node took all of it");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_that_can_never_fit_is_refused_without_taking_the_rest_of_the_cap() {
    let cap = 200_000;
    let (g, r, rx) = leased(cap / 2).await;
    let leases = g.gateway.leases();
    let asks = control_plane(leases.clone(), r.clone(), rx, cap, cap / 2, Duration::ZERO);
    let (body, _) = asking_for(150_000);
    assert_eq!(g.send(&body).await, 200);
    assert_eq!(g.send(&big(150_000, 450_000)).await, 429);
    let asks = asks.lock().unwrap().clone();
    assert_eq!(asks.len(), 2, "one ask each: {asks:?}");
    let granted = leases.held(&r).unwrap().granted_tokens;
    assert!(granted < cap * 9 / 10, "the refused call left the node holding {granted} of {cap}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_api_helper_that_can_never_fit_does_not_take_the_rest_of_the_cap() {
    let leases = Arc::new(alethio_node::gateway::leases::TreeLeases::default());
    let root = root();
    let (tx, rx) = mpsc::unbounded_channel();
    leases.attach(tx, true);
    let asks = control_plane(leases.clone(), root.clone(), rx, 100_000, 0, Duration::ZERO);
    let check = leases.reserve_required(&root, 200_000, 0, Duration::from_secs(5)).await;
    assert_eq!(check, alethio_node::gateway::leases::LeaseCheck::Exhausted);
    assert_eq!((asks.lock().unwrap().len(), leases.held(&root).unwrap().granted_tokens), (1, 50_000));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_short_tree_asks_for_whole_calls_again_once_a_lowered_ask_is_granted_in_full() {
    // The first call's lease is too small to leave half of it to the next.
    let (g, r, mut rx) = leased(5_000).await;
    let g = Arc::new(g);
    let leases = g.gateway.leases();
    let (body, input) = asking_for(150_000);
    let (mut total, mut wanted) = (5_000, Vec::new());
    // Short on the first ask; the other machines give their lease back before the second.
    for partly in [true, false, false] {
        let call = tokio::spawn({
            let (g, body) = (g.clone(), body.clone());
            async move { g.send(&body).await }
        });
        let want = frame(&mut rx).await["want"]["tokens"].as_u64().unwrap();
        wanted.push(want);
        let n = if partly { 10_000 } else { want };
        total += n;
        leases.on_grant(&r, &grant(n, total));
        assert_eq!(call.await.unwrap(), 200);
    }
    let useful = input + alethio_node::gateway::limits::DEFAULT_RESERVED_OUTPUT;
    assert_eq!(wanted, [input + 150_000, useful, input + 150_000]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_before_the_first_grant_waits_for_it_and_keeps_its_max_tokens() {
    let g = Arc::new(gateway(Duration::ZERO, vec![]).await);
    let r = root();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let leases = g.gateway.leases();
    leases.attach(tx, true);
    g.gateway.set_tree(&g.session, &r);
    leases.session_started(&r, LeaseAmount { tokens: 1_000_000, nanousd: 0 });
    assert_eq!(frame(&mut rx).await["t"], "budget_lease");
    let (body, _) = asking_for(32_000);
    let call = tokio::spawn({
        let g = g.clone();
        async move { g.send(&body).await }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!call.is_finished(), "the call waits for the first grant");
    leases.on_grant(&r, &grant(1_000_000, 1_000_000));
    assert_eq!(call.await.unwrap(), 200);
    assert_eq!(outputs(&g.calls(1).await), [32_000]);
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

#[tokio::test]
async fn a_required_lease_never_fails_open_before_the_first_grant() {
    let leases = alethio_node::gateway::leases::TreeLeases::default();
    let root = root();
    let wait = Duration::from_millis(10);
    assert_eq!(leases.reserve_required(&root, 100, 100, wait).await, alethio_node::gateway::leases::LeaseCheck::Exhausted);
    assert_eq!(leases.reserve(&root, 100, 0, wait).await, alethio_node::gateway::leases::LeaseCheck::Fits, "an unsupported API helper does not poison subscription calls");
    let (tx, mut rx) = mpsc::unbounded_channel();
    leases.attach(tx, true);
    assert_eq!(leases.reserve_required(&root, 100, 100, wait).await, alethio_node::gateway::leases::LeaseCheck::Refill);
    assert_eq!(frame(&mut rx).await["want"]["nanousd"], 100);
    leases.on_grant(&root, &BudgetLease { grant: LeaseAmount { tokens: 100, nanousd: 100 }, total_granted: LeaseAmount { tokens: 100, nanousd: 100 }, lease_id: "first".into() });
    assert_eq!(leases.reserve_required(&root, 100, 100, wait).await, alethio_node::gateway::leases::LeaseCheck::Fits);
}

#[tokio::test]
async fn a_restart_retains_uncertain_inflight_spend_before_accepting_replayed_grants() {
    use alethio_node::{gateway::leases::{LeaseCheck, TreeLeases}, outbox::Store};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("node.sqlite");
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Arc::new(Store::open(&path, node.clone()).unwrap());
    let root = root();
    let lease = BudgetLease { grant: LeaseAmount { tokens: 1000, nanousd: 1_000_000_000 }, total_granted: LeaseAmount { tokens: 1000, nanousd: 1_000_000_000 }, lease_id: "durable".into() };
    {
        let leases = TreeLeases::durable(store);
        let (tx, _rx) = mpsc::unbounded_channel();
        leases.attach(tx, true);
        leases.on_grant(&root, &lease);
        assert_eq!(leases.reserve_required(&root, 100, 760_800_000, Duration::ZERO).await, LeaseCheck::Fits);
    }
    let restarted = TreeLeases::durable(Arc::new(Store::open(&path, node).unwrap()));
    let (tx, _rx) = mpsc::unbounded_channel();
    restarted.attach(tx, true);
    restarted.on_grant(&root, &lease);
    let mut confirmation = lease;
    confirmation.lease_id = "confirmation".into();
    confirmation.grant = LeaseAmount::default();
    restarted.on_grant(&root, &confirmation);
    assert_eq!(restarted.held(&root).unwrap().spent_nanousd, 760_800_000);
    assert_eq!(restarted.reserve_required(&root, 100, 760_800_000, Duration::from_millis(10)).await, LeaseCheck::Refill);
    assert_eq!(restarted.held(&root).unwrap().reserved_nanousd, 0);
}

#[tokio::test]
async fn a_returned_lease_cannot_be_reused_by_replaying_its_old_grant() {
    use alethio_node::{gateway::leases::{LeaseCheck, TreeLeases}, outbox::Store};
    let dir = tempfile::tempdir().unwrap();
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let leases = TreeLeases::durable(Arc::new(Store::open(&dir.path().join("node.sqlite"), node).unwrap()));
    let (tx, _rx) = mpsc::unbounded_channel();
    leases.attach(tx, true);
    let root = root();
    let first = BudgetLease { grant: LeaseAmount { tokens: 1000, nanousd: 1000 }, total_granted: LeaseAmount { tokens: 1000, nanousd: 1000 }, lease_id: "original".into() };
    leases.session_started(&root, LeaseAmount::default());
    leases.on_grant(&root, &first);
    assert_eq!(leases.reserve_required(&root, 100, 100, Duration::ZERO).await, LeaseCheck::Fits);
    leases.settle(&root, (100, 100), (100, 100));
    leases.session_ended(&root);
    leases.session_started(&root, LeaseAmount::default());
    let second = BudgetLease { grant: LeaseAmount { tokens: 100, nanousd: 100 }, total_granted: LeaseAmount { tokens: 200, nanousd: 200 }, lease_id: "after-return".into() };
    leases.on_grant(&root, &second);
    leases.on_grant(&root, &first);
    assert_eq!(leases.held(&root).unwrap().granted_nanousd, 200);
    assert_eq!(leases.reserve_required(&root, 101, 101, Duration::from_millis(10)).await, LeaseCheck::Refill);
}

#[tokio::test]
async fn a_failed_durable_return_never_releases_credit_to_other_nodes() {
    use alethio_node::{gateway::leases::{LeaseCheck, TreeLeases}, outbox::{Store, open_db}};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("node.sqlite");
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let leases = TreeLeases::durable(Arc::new(Store::open(&path, node.clone()).unwrap()));
    let root = root();
    leases.session_started(&root, LeaseAmount::default());
    leases.on_grant(&root, &BudgetLease { grant: LeaseAmount { tokens: 1000, nanousd: 1000 }, total_granted: LeaseAmount { tokens: 1000, nanousd: 1000 }, lease_id: "original".into() });
    let (tx, mut rx) = mpsc::unbounded_channel();
    leases.attach(tx, true);
    open_db(&path).unwrap().execute("DROP TABLE settings", []).unwrap();
    leases.session_ended(&root);
    assert!(rx.try_recv().is_err(), "no return is sent without a durable reduced grant");
    assert_eq!(leases.reserve_required(&root, 1, 1, Duration::ZERO).await, LeaseCheck::Exhausted);
}

/// `SwarmDO.lease` for several nodes of one tree. A dimension with no cap is granted as asked.
struct ControlPlane {
    cap: LeaseAmount,
    nodes: std::sync::Mutex<Vec<Node>>,
}

/// A node's `(tokens, nanousd)`: granted less returned, and spent.
#[derive(Default)]
struct Node {
    held: (u64, u64),
    spent: (u64, u64),
}

const NO_CAP: u64 = u64::MAX;

impl ControlPlane {
    fn new(tokens: u64, nanousd: u64) -> Arc<Self> {
        Arc::new(Self { cap: LeaseAmount { tokens, nanousd }, nodes: Default::default() })
    }

    /// Links a node: its asks are answered 50 ms later.
    fn join(self: &Arc<Self>, leases: Arc<TreeLeases>, root: &SessionId) {
        let i = {
            let mut nodes = self.nodes.lock().unwrap();
            nodes.push(Default::default());
            nodes.len() - 1
        };
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        leases.attach(tx, true);
        let (cp, root) = (self.clone(), root.clone());
        tokio::spawn(async move {
            while let Some(f) = rx.recv().await {
                let v: Value = serde_json::from_str(&f).unwrap();
                let pair = |k: &str| (v[k]["tokens"].as_u64().unwrap(), v[k]["nanousd"].as_u64().unwrap());
                tokio::time::sleep(Duration::from_millis(50)).await;
                leases.on_grant(&root, &cp.lease(i, pair("want"), pair("spent")));
            }
        });
    }

    fn lease(&self, i: usize, want: (u64, u64), spent: (u64, u64)) -> BudgetLease {
        let mut nodes = self.nodes.lock().unwrap();
        nodes[i].spent = (nodes[i].spent.0.max(spent.0), nodes[i].spent.1.max(spent.1));
        if want == (0, 0) {
            nodes[i].held = nodes[i].spent;
        }
        let held = nodes.iter().fold((0, 0), |a, n| (a.0 + n.held.0, a.1 + n.held.1));
        let grant = |cap: u64, held: u64, want: u64| if cap == NO_CAP { want } else { want.min(cap.saturating_sub(held) / 2) };
        let g = (grant(self.cap.tokens, held.0, want.0), grant(self.cap.nanousd, held.1, want.1));
        let total = (nodes[i].held.0 + g.0, nodes[i].held.1 + g.1);
        nodes[i].held = total;
        BudgetLease { grant: LeaseAmount { tokens: g.0, nanousd: g.1 }, total_granted: LeaseAmount { tokens: total.0, nanousd: total.1 }, lease_id: format!("lease-{}", ulid::Ulid::generate()) }
    }
}

/// A machine with one session of the tree, its first lease answered.
async fn machine(cp: &Arc<ControlPlane>, root: &SessionId, g: Budgeted, want: LeaseAmount) -> Arc<Budgeted> {
    let leases = g.gateway.leases();
    leases.set_refill_wait(Duration::from_secs(4));
    cp.join(leases.clone(), root);
    g.gateway.set_tree(&g.session, root);
    leases.session_started(root, want);
    tokio::time::sleep(Duration::from_millis(100)).await;
    Arc::new(g)
}

/// Two sessions of machine A each make `rounds` calls in a row, overlapping each other, that name
/// far more output than they use; then machine B calls.
async fn two_loops_then_another_machine(cap: LeaseAmount, price: Option<&str>, rounds: usize) {
    let (cp, r) = (ControlPlane::new(cap.tokens, cap.nanousd), root());
    let want = LeaseAmount { tokens: cap.tokens.min(1_000_000), nanousd: cap.nanousd.min(1_000_000_000) };
    let a = machine(&cp, &r, gateway_priced(Duration::from_millis(100), vec![], 500, price).await, want).await;
    let body = big(384_000, 3000);
    let loops: Vec<_> = (0..2u64)
        .map(|i| {
            let (session, token) = a.other();
            a.gateway.set_tree(&session, &r);
            let (a, body) = (a.clone(), body.clone());
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(i * 30)).await;
                let mut statuses = Vec::new();
                for _ in 0..rounds {
                    statuses.push(a.send_as(&token, &body).await);
                }
                statuses
            })
        })
        .collect();
    for l in loops {
        assert_eq!(l.await.unwrap(), vec![200; rounds]);
    }
    let held = a.gateway.leases().held(&r).unwrap();
    let b = machine(&cp, &r, gateway_priced(Duration::from_millis(100), vec![], 500, price).await, want).await;
    for _ in 0..3 {
        assert_eq!(b.send(&body).await, 200, "A holds {held:?} of {cap:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn overlapping_loops_on_one_machine_leave_a_token_cap_for_another() {
    two_loops_then_another_machine(LeaseAmount { tokens: 357_000, nanousd: NO_CAP }, None, 12).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn overlapping_loops_on_one_machine_leave_a_dollar_cap_for_another() {
    two_loops_then_another_machine(LeaseAmount { tokens: NO_CAP, nanousd: 50_000_000 }, Some("deepseek-flash"), 8).await;
}

#[tokio::test]
async fn a_machine_alone_keeps_the_harnesses_max_tokens_while_the_tree_has_plenty() {
    let (cp, r) = (ControlPlane::new(1_000_000, NO_CAP), root());
    let want = LeaseAmount { tokens: 1_000_000, nanousd: 1_000_000_000 };
    let a = machine(&cp, &r, gateway_priced(Duration::ZERO, vec![], u64::MAX, None).await, want).await;
    // Each call spends its whole output, so the first lease, half the cap, runs out along the way.
    for _ in 0..45 {
        assert_eq!(a.send(&big(16_000, 3000)).await, 200);
    }
    let spent = a.gateway.leases().held(&r).unwrap().spent_tokens;
    assert!((600_000..900_000).contains(&spent), "spent {spent}");
    assert_eq!(outputs(&a.calls(45).await), [16_000; 45]);
}

/// Machine B, with a lease it has not spent from.
async fn idle_machine(cp: &Arc<ControlPlane>, root: &SessionId, want: u64) -> Arc<TreeLeases> {
    let leases = Arc::new(TreeLeases::default());
    cp.join(leases.clone(), root);
    leases.session_started(root, LeaseAmount { tokens: want, nanousd: 0 });
    tokio::time::sleep(Duration::from_millis(100)).await;
    leases
}

#[tokio::test(flavor = "multi_thread")]
async fn a_waiting_call_runs_on_what_another_machine_returns_meanwhile() {
    let (cp, r) = (ControlPlane::new(24_000, NO_CAP), root());
    let want = LeaseAmount { tokens: 24_000, nanousd: 0 };
    let a = machine(&cp, &r, gateway_spending(Duration::from_secs(6), vec![], 500).await, want).await;
    let b = idle_machine(&cp, &r, 24_000).await;
    let (body, _) = asking_for(384_000);
    let send = |token: String| {
        let (a, body) = (a.clone(), body.clone());
        tokio::spawn(async move { a.send_as(&token, &body).await })
    };
    // The first call takes the whole lease, so the second waits for it.
    let first = send(a.token.clone());
    tokio::time::sleep(Duration::from_millis(200)).await;
    let (session, token) = a.other();
    a.gateway.set_tree(&session, &r);
    let second = send(token);
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(*a.upstream_seen.lock().unwrap(), 1, "the second call waits");
    b.session_ended(&r);
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(*a.upstream_seen.lock().unwrap(), 2, "it ran while the first was still running");
    assert_eq!((first.await.unwrap(), second.await.unwrap()), (200, 200));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_waiting_api_helper_runs_on_what_another_machine_returns_meanwhile() {
    let (cp, r) = (ControlPlane::new(100_000, NO_CAP), root());
    let a = idle_machine(&cp, &r, 100_000).await;
    let b = idle_machine(&cp, &r, 100_000).await;
    let wait = Duration::from_secs(4);
    assert_eq!(a.reserve_required(&r, 40_000, 0, wait).await, LeaseCheck::Fits);
    let second = tokio::spawn({
        let (a, r) = (a.clone(), r.clone());
        async move { a.reserve_required(&r, 40_000, 0, wait).await }
    });
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(!second.is_finished(), "the second call waits for the first");
    b.session_ended(&r);
    assert_eq!(second.await.unwrap(), LeaseCheck::Fits);
}
