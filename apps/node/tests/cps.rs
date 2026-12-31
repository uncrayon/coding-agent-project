//! The node link across the user's deployments (M4 §1.10): `moved`, 4503 `not_yet`, the URL map
//! fed by `welcome.endpoints`, an M3-era replica's bare 4409, and failover when the primary is
//! gone for good. Two fake deployments share one log, as a primary and its replica do.

mod common;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alethio_node::connector::{self, JobHandler, Link, Opts};
use alethio_node::cps::CpUrls;
use alethio_node::outbox::{Draft, Store};
use alethio_protocol::*;
use common::{FakeCp, OnConnect, Script, temp_dir};
use futures::FutureExt;
use serde_json::{Value, json};

const TOKEN: &str = "tok-cps";

fn ep(cp: &str, index: u64, url: &str) -> Value {
    json!({ "cp": cp, "index": index, "url": url })
}

fn script(cp: &str, endpoints: Vec<Value>, on_connect: OnConnect) -> Script {
    Script { cp: Some(cp.into()), endpoints, on_connect, ..Script::default() }
}

struct Node {
    store: Arc<Store>,
    cps: Arc<CpUrls>,
    session: SessionId,
    moved: Arc<Mutex<Vec<MovedReason>>>,
    task: tokio::task::JoinHandle<connector::Stop>,
}

impl Drop for Node {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn node(enrolled: &FakeCp, failover: Duration, handoff: Duration) -> Node {
    let dir = temp_dir("cps");
    let node = NodeId::parse(enrolled.node.clone()).unwrap();
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node).unwrap());
    let cps = Arc::new(CpUrls::open(&dir.join("node.sqlite"), &enrolled.url()).unwrap());
    let link = Link {
        coord: None,
        cp_url: enrolled.url(),
        token: TOKEN.into(),
        name: "n".into(),
        version: "0".into(),
        capabilities: NodeCapabilities { os: "linux-x86_64".into(), harnesses: vec![], gateway: GatewayInfo { models: vec![] }, workspaces: None, features: Some(vec!["endpoints".into()]), max_live_sessions: None },
        ping_every: Duration::from_millis(200),
    };
    let jobs: JobHandler = Arc::new(|_, _, _| async { JobResult::Ok }.boxed());
    let moved: Arc<Mutex<Vec<MovedReason>>> = Arc::default();
    let mut opts = Opts::new(Some(cps.clone()));
    opts.failover = failover;
    opts.handoff_timeout = handoff;
    opts.env = Arc::new(|_: &str| None);
    let m = moved.clone();
    opts.on_moved = Some(Arc::new(move |r| m.lock().unwrap().push(r)));
    let task = tokio::spawn(connector::run_with(store.clone(), link, jobs, opts));
    Node { store, cps, session: SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap(), moved, task }
}

impl Node {
    fn append(&self, n: usize) {
        let drafts = (0..n).map(|i| Draft { eid: self.store.mint_eid(), actor: Actor::Node { node: self.store.node().clone() }, causation_id: None, body: EventBody::Error(ErrorPayload { location: "test".into(), message: format!("e{i}"), raw: None }) }).collect();
        self.store.append(&self.session, drafts).unwrap();
    }

    fn logged(&self, cp: &FakeCp) -> usize {
        cp.log.lock().unwrap().events.get(self.session.as_str()).map_or(0, Vec::len)
    }
}

async fn until(what: &str, within: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while !f() {
        assert!(t.elapsed() < within, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Deployment `local` (the node enrolled here) and `cf`, its replica, sharing the log.
async fn pair() -> (FakeCp, FakeCp) {
    let a = FakeCp::start(TOKEN).await;
    let b = FakeCp::start_with_log(TOKEN, a.node.clone(), a.log.clone()).await;
    let eps = vec![ep("local", 1, &a.url()), ep("cf", 2, &b.url())];
    a.set_script(script("local", eps.clone(), OnConnect::Accept));
    b.set_script(script("cf", eps, OnConnect::Accept));
    (a, b)
}

#[tokio::test(flavor = "multi_thread")]
async fn moved_reconnects_to_the_named_deployment_and_acks_resume() {
    let (mut a, b) = pair().await;
    let n = node(&a, Duration::from_secs(60), Duration::from_secs(30));
    n.append(3);
    until("3 events at local", Duration::from_secs(10), || n.logged(&a) == 3).await;
    let eps = vec![ep("local", 1, &a.url()), ep("cf", 2, &b.url())];
    a.set_script(script("local", eps, OnConnect::Moved { to: "cf".into(), reason: "handoff".into() }));
    a.restart().await;
    until("a hello at cf", Duration::from_secs(10), || b.connect_count() >= 1 && a.log.lock().unwrap().hellos >= 2).await;
    n.append(2);
    until("5 events acked", Duration::from_secs(10), || n.logged(&b) == 5 && n.store.pending_count().unwrap() == 0).await;
    assert_eq!(*n.moved.lock().unwrap(), vec![MovedReason::Handoff]);
    let ns: Vec<u64> = a.log.lock().unwrap().events[n.session.as_str()].iter().map(|e| e["node_seq"].as_u64().unwrap()).collect();
    assert_eq!(ns, [1, 2, 3, 4, 5], "acks resumed where local left off");
}

#[tokio::test(flavor = "multi_thread")]
async fn moved_with_a_url_reaches_a_deployment_no_welcome_named() {
    let (mut a, b) = pair().await;
    a.set_script(script("local", vec![ep("local", 1, &a.url())], OnConnect::Accept));
    let n = node(&a, Duration::from_secs(60), Duration::from_secs(30));
    n.append(2);
    until("2 events at local", Duration::from_secs(10), || n.logged(&a) == 2).await;
    assert!(n.cps.url(&CpId::parse("cf").unwrap()).is_none(), "no welcome named cf");
    a.set_script(script("local", vec![ep("local", 1, &a.url())], OnConnect::MovedWithUrl { to: "cf".into(), reason: "handoff".into(), url: b.url() }));
    a.restart().await;
    until("a hello at cf", Duration::from_secs(10), || b.connect_count() >= 1).await;
    n.append(1);
    until("3 events acked at cf", Duration::from_secs(10), || n.logged(&b) == 3 && n.store.pending_count().unwrap() == 0).await;
    assert_eq!(n.cps.url(&CpId::parse("cf").unwrap()), Some(b.url()));
}

#[tokio::test(flavor = "multi_thread")]
async fn not_yet_4503_retries_the_same_target_then_falls_back_after_the_hand_off_timeout() {
    let (mut a, b) = pair().await;
    let n = node(&a, Duration::from_secs(60), Duration::from_millis(1500));
    until("a welcome", Duration::from_secs(10), || n.cps.url(&CpId::parse("cf").unwrap()).is_some()).await;
    let eps = vec![ep("local", 1, &a.url()), ep("cf", 2, &b.url())];
    b.set_script(script("cf", eps.clone(), OnConnect::Close(4503)));
    a.set_script(script("local", eps.clone(), OnConnect::Moved { to: "cf".into(), reason: "handoff".into() }));
    let hellos = a.log.lock().unwrap().hellos;
    a.restart().await;
    let t = Instant::now();
    until("cf tried", Duration::from_secs(5), || b.connect_count() >= 1).await;
    a.set_script(script("local", eps, OnConnect::Accept));
    until("back at local", Duration::from_secs(10), || a.log.lock().unwrap().hellos > hellos).await;
    assert!(t.elapsed() >= Duration::from_millis(1400), "cf was retried for the hand-off timeout first ({:?})", t.elapsed());
    assert!(b.connect_count() >= 4, "cf retried every 250 ms: {} attempts", b.connect_count());
}

#[tokio::test(flavor = "multi_thread")]
async fn welcome_endpoints_never_overwrite_the_enrollment_url() {
    let (mut a, b) = pair().await;
    a.set_script(script("local", vec![ep("local", 1, "http://public.example:8787"), ep("cf", 2, &b.url())], OnConnect::Accept));
    let n = node(&a, Duration::from_secs(60), Duration::from_secs(30));
    let (local, cf) = (CpId::parse("local").unwrap(), CpId::parse("cf").unwrap());
    until("welcome", Duration::from_secs(10), || n.cps.url(&cf).is_some()).await;
    assert_eq!(n.cps.url(&local), Some(a.url()), "the enrollment URL stays");
    a.set_script(script("local", vec![ep("cf", 2, "http://elsewhere.example:1")], OnConnect::Accept));
    let hellos = a.log.lock().unwrap().hellos;
    a.restart().await;
    until("a second welcome", Duration::from_secs(10), || a.log.lock().unwrap().hellos > hellos).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(n.cps.url(&cf), Some(b.url()), "a known deployment keeps its URL");
    let rows = n.cps.rows();
    assert!(rows.contains(&("local".into(), a.url(), "enroll".into())), "{rows:?}");
    assert!(rows.contains(&("cf".into(), b.url(), "welcome".into())), "{rows:?}");
    n.cps.set(&cf, "http://manual.example:2");
    assert_eq!(n.cps.url(&cf).as_deref(), Some("http://manual.example:2"), "endpoints set overwrites");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_replicas_close_4409_without_a_frame_falls_back_to_the_next_url() {
    let (mut a, b) = pair().await;
    let n = node(&a, Duration::from_secs(60), Duration::from_secs(30));
    until("welcome", Duration::from_secs(10), || n.cps.url(&CpId::parse("cf").unwrap()).is_some()).await;
    a.set_script(Script { cp: None, endpoints: vec![], on_connect: OnConnect::Close(4409), capability_updates: false, own_events_only: false });
    a.restart().await;
    until("a connect to cf", Duration::from_secs(10), || b.connect_count() >= 1).await;
    n.append(1);
    until("the event acked by cf", Duration::from_secs(10), || n.store.pending_count().unwrap() == 0 && n.logged(&b) == 1).await;
    assert!(n.moved.lock().unwrap().is_empty(), "no moved frame came");
}

#[tokio::test(flavor = "multi_thread")]
async fn primary_sigkilled_for_good_and_a_force_promoted_replica_the_node_switches_after_cp_failover_ms_and_resends() {
    let (mut a, b) = pair().await;
    let eps = vec![ep("local", 1, &a.url()), ep("cf", 2, &b.url())];
    b.set_script(script("cf", eps.clone(), OnConnect::Moved { to: "local".into(), reason: "replica".into() }));
    let n = node(&a, Duration::from_millis(1000), Duration::from_secs(30));
    n.append(2);
    until("2 events at local", Duration::from_secs(10), || n.logged(&a) == 2).await;
    a.kill();
    let dead = Instant::now();
    n.append(3);
    until("the replica tried", Duration::from_secs(10), || b.connect_count() >= 1).await;
    assert!(dead.elapsed() >= Duration::from_millis(900), "the node stayed on local for cp-failover-ms ({:?})", dead.elapsed());
    until("sent back with moved replica", Duration::from_secs(5), || n.moved.lock().unwrap().contains(&MovedReason::Replica)).await;
    assert_eq!(n.store.pending_count().unwrap(), 3, "a replica acks nothing");
    b.set_script(script("cf", eps, OnConnect::Accept));
    until("outbox resent to the promoted replica", Duration::from_secs(15), || n.store.pending_count().unwrap() == 0).await;
    assert_eq!(n.logged(&b), 5);
}

#[tokio::test(flavor = "multi_thread")]
async fn gap_after_a_promotion_resends_from_expected_node_seq() {
    let (mut a, b) = pair().await;
    let n = node(&a, Duration::from_secs(60), Duration::from_secs(30));
    n.append(5);
    until("5 events at local", Duration::from_secs(10), || n.logged(&a) == 5).await;
    b.lose_tail(n.session.as_str(), 2);
    let eps = vec![ep("local", 1, &a.url()), ep("cf", 2, &b.url())];
    a.set_script(script("local", eps, OnConnect::Moved { to: "cf".into(), reason: "force".into() }));
    a.restart().await;
    n.append(1);
    until("6 events at cf", Duration::from_secs(10), || n.logged(&b) == 6 && n.store.pending_count().unwrap() == 0).await;
    assert!(a.log.lock().unwrap().gaps_rejected >= 1, "the promoted log rejected a gap first");
    assert_eq!(*n.moved.lock().unwrap(), vec![MovedReason::Force]);
}

/// The URL map writes node.sqlite through its own connection; an outbox append that meets that
/// connection's write must wait for it, not fail with `database is locked`.
#[test]
fn an_append_waits_for_another_connections_write() {
    let dir = temp_dir("cps-busy");
    let db = dir.join("node.sqlite");
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let store = Store::open(&db, node.clone()).unwrap();
    let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
    let other = alethio_node::outbox::open_db(&db).unwrap();
    other.execute_batch("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS held(x); INSERT INTO held VALUES (1);").unwrap();
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        other.execute_batch("COMMIT").unwrap();
    });
    let draft = Draft { eid: store.mint_eid(), actor: Actor::Node { node }, causation_id: None, body: EventBody::Error(ErrorPayload { location: "test".into(), message: "e".into(), raw: None }) };
    let appended = store.append(&session, vec![draft]);
    release.join().unwrap();
    assert!(appended.is_ok(), "append while another connection wrote: {:?}", appended.err().map(|e| e.to_string()));
    let _ = std::fs::remove_dir_all(&dir);
}
