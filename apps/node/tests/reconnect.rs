mod common;

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use alethio_node::connector::{self, JobHandler, Link, Stop};
use alethio_node::outbox::{Draft, Store};
use alethio_protocol::*;
use common::{FakeCp, temp_dir};
use futures::FutureExt;
use serde_json::json;

const TOKEN: &str = "node-token-for-tests";

fn node_id() -> NodeId {
    NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap()
}

fn session_id() -> SessionId {
    SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap()
}

fn link(cp: &FakeCp, token: &str) -> Link {
    Link {
        coord: None,
        cp_url: cp.url(),
        token: token.into(),
        name: "test-node".into(),
        version: "0.0.0".into(),
        capabilities: NodeCapabilities { os: "linux-x86_64".into(), harnesses: vec![], gateway: GatewayInfo { models: vec![] }, workspaces: None, features: None, max_live_sessions: None },
        ping_every: Duration::from_millis(200),
    }
}

fn chunk(store: &Store, i: usize) -> Draft {
    Draft {
        eid: store.mint_eid(),
        actor: Actor::Agent { harness: HarnessId::parse("claude-code").unwrap() },
        causation_id: None,
        body: EventBody::MessageChunk(MessageChunk { channel: Channel::Answer, text: format!("part {i} "), parts: 1, meta: vec![json!(null)] }),
    }
}

fn accept_all() -> JobHandler {
    Arc::new(|_, _, _| async { JobResult::Ok }.boxed())
}

async fn wait_until(what: &str, limit: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while !f() {
        assert!(t.elapsed() < limit, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// 200 events over 4 s; the control plane dies at event 50 and comes back 2 s later.
#[tokio::test(flavor = "multi_thread")]
async fn reconnect_resends_in_order_without_loss_or_duplicates() {
    let dir = temp_dir("reconnect");
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node_id()).unwrap());
    let session = session_id();
    let mut cp = FakeCp::start(TOKEN).await;
    let link = link(&cp, TOKEN);
    let conn = tokio::spawn(connector::run(store.clone(), link, accept_all()));

    let mut emitted = Vec::new();
    let mut buffered_while_down = 0;
    let mut down_since: Option<Instant> = None;
    for i in 1..=200 {
        let ev = store.append(&session, vec![chunk(&store, i)]).unwrap();
        emitted.push(ev[0].eid.to_string());
        if down_since.is_some() {
            buffered_while_down += 1;
        }
        if i == 50 {
            cp.kill();
            down_since = Some(Instant::now());
        }
        if down_since.is_some_and(|t| t.elapsed() >= Duration::from_secs(2)) {
            cp.restart().await;
            down_since = None;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    wait_until("every event acked", Duration::from_secs(30), || store.pending_count().unwrap() == 0).await;
    conn.abort();

    let log = cp.log.lock().unwrap();
    let logged: Vec<String> = log.events[session.as_str()].iter().map(|e| e["eid"].as_str().unwrap().to_string()).collect();
    let unique: HashSet<&String> = logged.iter().collect();
    let node_seqs: Vec<u64> = log.events[session.as_str()].iter().map(|e| e["node_seq"].as_u64().unwrap()).collect();
    let gaps = node_seqs.iter().enumerate().filter(|(i, n)| **n != *i as u64 + 1).count();
    println!(
        "OBSERVE emitted={} logged={} duplicates={} gaps={} buffered_while_down={} resends_deduped={} hellos={}",
        emitted.len(),
        logged.len(),
        logged.len() - unique.len(),
        gaps,
        buffered_while_down,
        log.deduped,
        log.hellos
    );
    assert_eq!(logged, emitted, "log holds every emitted eid once, in emission order");
    assert_eq!(gaps, 0);
    assert!(buffered_while_down >= 1);
    assert!(log.hellos >= 2, "node reconnected");
}

#[tokio::test(flavor = "multi_thread")]
async fn job_dedupe_by_eid_runs_each_job_once() {
    let dir = temp_dir("jobs");
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node_id()).unwrap());
    let cp = FakeCp::start(TOKEN).await;
    let session = session_id();
    let eid = format!("cp/{}/cancel/r1", &session.as_str()[8..]);
    cp.push_job(session.as_str(), 4, &eid, json!({"kind": "cancel"}));
    cp.push_job(session.as_str(), 4, &eid, json!({"kind": "cancel"}));
    let runs = Arc::new(AtomicUsize::new(0));
    let r = runs.clone();
    let jobs: JobHandler = Arc::new(move |_, _, _| {
        r.fetch_add(1, Ordering::SeqCst);
        async { JobResult::Ok }.boxed()
    });
    let conn = tokio::spawn(connector::run(store.clone(), link(&cp, TOKEN), jobs));
    wait_until("two job acks", Duration::from_secs(10), || cp.log.lock().unwrap().job_acks.len() == 2).await;
    conn.abort();
    assert_eq!(runs.load(Ordering::SeqCst), 1, "second delivery of the same eid is acked without running");
    for ack in &cp.log.lock().unwrap().job_acks {
        assert_eq!(ack["result"], json!({"ok": true}));
    }
}

/// The ack of a refusal can be lost with its link: the control plane sends the job again.
#[tokio::test(flavor = "multi_thread")]
async fn a_redelivered_refused_job_is_refused_again() {
    let dir = temp_dir("refused");
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node_id()).unwrap());
    let cp = FakeCp::start(TOKEN).await;
    let session = session_id();
    let eid = format!("cp/{}/prompt/r1", &session.as_str()[8..]);
    let body = json!({"kind": "prompt", "text": "go", "turn": 2});
    cp.push_job(session.as_str(), 4, &eid, body.clone());
    cp.push_job(session.as_str(), 4, &eid, body);
    let jobs: JobHandler = Arc::new(|_, _, _| async { JobResult::Failed { reason: "turn_mismatch: a turn is running".into() } }.boxed());
    let conn = tokio::spawn(connector::run(store.clone(), link(&cp, TOKEN), jobs));
    wait_until("two job acks", Duration::from_secs(10), || cp.log.lock().unwrap().job_acks.len() == 2).await;
    conn.abort();
    for ack in &cp.log.lock().unwrap().job_acks {
        assert_eq!(ack["result"], json!({"ok": false, "reason": "turn_mismatch: a turn is running"}));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn bad_token_stops_without_retry() {
    let dir = temp_dir("badtoken");
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node_id()).unwrap());
    let cp = FakeCp::start(TOKEN).await;
    let stop = tokio::time::timeout(Duration::from_secs(5), connector::run(store, link(&cp, "wrong"), accept_all())).await;
    assert_eq!(stop.expect("run returns instead of retrying"), Stop::Fatal(4001));
    assert_eq!(cp.log.lock().unwrap().hellos, 0);
}

#[test]
fn connect_url_maps_scheme() {
    assert_eq!(connector::connect_url("http://127.0.0.1:8790").unwrap(), "ws://127.0.0.1:8790/node/connect");
    assert_eq!(connector::connect_url("https://cp.example/").unwrap(), "wss://cp.example/node/connect");
}

fn outbox(db: &std::path::Path, session: &str) -> Vec<(String, u64, Option<i64>)> {
    let conn = rusqlite::Connection::open(db).unwrap();
    let mut stmt = conn.prepare("SELECT eid, node_seq, acked_seq FROM outbox WHERE session = ? ORDER BY node_seq").unwrap();
    stmt.query_map([session], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64, r.get(2)?))).unwrap().map(Result::unwrap).collect()
}

/// The real binary end to end: `enroll`, then `serve` runs a session whose scripted agent
/// streams 200 updates over 4 s; the control plane dies after 50 logged events and returns
/// 2 s later, and the approval decision reaches the node over its new socket.
#[tokio::test(flavor = "multi_thread")]
async fn serve_streams_200_updates_through_a_cp_restart() {
    let dir = temp_dir("serve");
    let mut cp = FakeCp::start(TOKEN).await;
    let bin = env!("CARGO_BIN_EXE_alethio-node");
    let harness = common::fake_harness_dir(&dir);
    let (data, work) = (dir.join("data"), dir.join("work"));
    let enroll = std::process::Command::new(bin)
        .args(["enroll", "--cp", &cp.url(), "--code", "12345-67890", "--claude-bin", "/bin/false"])
        .arg("--data").arg(&data).arg("--work-root").arg(&work).arg("--harness-dir").arg(&harness).arg("--node-bin").arg(common::node_bin())
        .output()
        .unwrap();
    assert!(enroll.status.success(), "{}", String::from_utf8_lossy(&enroll.stderr));
    assert_eq!(cp.log.lock().unwrap().claims[0], json!({"code": "12345-67890", "kind": "node", "name": "laptop"}));

    let ulid = ulid::Ulid::generate().to_string();
    let session = format!("session:{ulid}");
    let repo = json!({"provider": "node_local", "node": cp.node, "name": "scratch"});
    let start = json!({"kind": "start_session", "prompt": "updates=200 ms=20 create hello.txt", "harness": "claude-code", "model": "deepseek-flash", "repo": repo, "registry": {"version": 0, "sha256": "", "items": []}});
    cp.push_job(&session, 2, &format!("cp/{ulid}/prompt"), start);
    let mut serve = tokio::process::Command::new(bin)
        .arg("serve").arg("--data").arg(&data)
        .env_clear().env("PATH", std::env::var("PATH").unwrap())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let logged = |cp: &FakeCp| cp.log.lock().unwrap().events.get(&session).map(|v| v.len()).unwrap_or(0);
    wait_until("50 logged events", Duration::from_secs(20), || logged(&cp) >= 50).await;
    cp.kill();
    let logged_at_kill = logged(&cp);
    tokio::time::sleep(Duration::from_secs(2)).await;
    let db = data.join("node.sqlite");
    let buffered_while_down = outbox(&db, &session).len() - logged_at_kill;
    cp.restart().await;

    let find = |cp: &FakeCp, ty: &str| cp.log.lock().unwrap().events.get(&session).and_then(|v| v.iter().find(|e| e["type"] == ty).cloned());
    wait_until("approval request logged", Duration::from_secs(20), || find(&cp, "approval_request").is_some()).await;
    let rid = find(&cp, "approval_request").unwrap()["payload"]["request_id"].as_str().unwrap().to_string();
    let decision = json!({"kind": "approval_decision", "decision": {"request_id": rid, "outcome": "selected", "option_id": "allow"}});
    cp.push_job(&session, 4, &format!("cp/{ulid}/approval/{rid}"), decision);
    let done = |cp: &FakeCp| cp.log.lock().unwrap().events.get(&session).and_then(|v| v.last().cloned()).is_some_and(|e| e["type"] == "status" && e["payload"]["state"] == "done");
    wait_until("status done logged", Duration::from_secs(30), || done(&cp)).await;
    wait_until("outbox fully acked", Duration::from_secs(5), || outbox(&db, &session).iter().all(|r| r.2.is_some())).await;
    serve.kill().await.unwrap();

    let rows = outbox(&db, &session);
    let log = cp.log.lock().unwrap();
    let events = &log.events[&session];
    let log_eids: Vec<&str> = events.iter().map(|e| e["eid"].as_str().unwrap()).collect();
    let unique: HashSet<&&str> = log_eids.iter().collect();
    let gaps = events.iter().enumerate().filter(|(i, e)| e["node_seq"].as_u64() != Some(*i as u64 + 1)).count();
    let plans = events.iter().filter(|e| e["type"] == "harness_update" && e["payload"]["acp_kind"] == "plan").count();
    println!(
        "OBSERVE emitted={} logged={} duplicates={} gaps={} buffered_while_down={} plan_updates={} resends_deduped={} hellos={}",
        rows.len(), events.len(), log_eids.len() - unique.len(), gaps, buffered_while_down, plans, log.deduped, log.hellos
    );
    assert_eq!(log_eids, rows.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(), "log equals outbox, in node_seq order");
    assert_eq!(gaps, 0);
    assert_eq!(plans, 200);
    assert!(buffered_while_down >= 1);
    assert!(log.hellos >= 2);
    assert!(log.job_acks.iter().all(|a| a["result"] == json!({"ok": true})) && log.job_acks.len() == 2);
    let last = events.last().unwrap();
    let ws = &events[events.len() - 2];
    assert_eq!((ws["type"].as_str(), ws["causation_id"].as_str()), (Some("workspace"), last["eid"].as_str()));
    assert_eq!(std::fs::read_to_string(work.join("worktrees").join(&ulid).join("hello.txt")).unwrap(), "hi\n");
}

#[test]
fn serve_build_has_no_run_once() {
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_alethio-node")).arg("run-once").output().unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    if cfg!(feature = "test-auto-allow") {
        assert!(!stderr.contains("unknown command"));
    } else {
        assert!(!out.status.success() && stderr.contains("unknown command \"run-once\""), "{stderr}");
    }
}

/// `kill -9` of `serve` while an approval is pending: the adapter dies with it (PDEATHSIG),
/// and the restarted node ends the session `failed` instead of leaving it running.
#[tokio::test(flavor = "multi_thread")]
async fn serve_killed_mid_turn_fails_the_session_on_restart() {
    let dir = temp_dir("serve-crash");
    let cp = FakeCp::start(TOKEN).await;
    let bin = env!("CARGO_BIN_EXE_alethio-node");
    let harness = common::fake_harness_dir(&dir);
    let (data, work) = (dir.join("data"), dir.join("work"));
    let enroll = std::process::Command::new(bin)
        .args(["enroll", "--cp", &cp.url(), "--code", "1", "--claude-bin", "/bin/false"])
        .arg("--data").arg(&data).arg("--work-root").arg(&work).arg("--harness-dir").arg(&harness).arg("--node-bin").arg(common::node_bin())
        .output()
        .unwrap();
    assert!(enroll.status.success());
    let ulid = ulid::Ulid::generate().to_string();
    let session = format!("session:{ulid}");
    let repo = json!({"provider": "node_local", "node": cp.node, "name": "scratch"});
    cp.push_job(&session, 2, &format!("cp/{ulid}/prompt"), json!({"kind": "start_session", "prompt": "hi", "harness": "claude-code", "model": "deepseek-flash", "repo": repo, "registry": {"version": 0, "sha256": "", "items": []}}));
    let serve = || {
        tokio::process::Command::new(bin).arg("serve").arg("--data").arg(&data).env_clear().env("PATH", std::env::var("PATH").unwrap()).kill_on_drop(true).spawn().unwrap()
    };
    let mut first = serve();
    let has = |ty: &str| cp.log.lock().unwrap().events.get(&session).is_some_and(|v| v.iter().any(|e| e["type"] == ty));
    wait_until("approval request logged", Duration::from_secs(20), || has("approval_request")).await;
    let db = rusqlite::Connection::open(data.join("node.sqlite")).unwrap();
    let pgid: i64 = db.query_row("SELECT adapter_pgid FROM sessions WHERE session = ?", [&session], |r| r.get(0)).unwrap();
    first.start_kill().unwrap();
    first.wait().await.unwrap();
    wait_until("adapter died with the node", Duration::from_secs(5), || !alethio_node::process::is_alive(pgid as i32)).await;

    let mut second = serve();
    let failed = || {
        cp.log.lock().unwrap().events.get(&session).and_then(|v| v.last().cloned()).filter(|e| e["type"] == "status" && e["payload"]["state"] == "failed")
    };
    wait_until("status failed logged", Duration::from_secs(10), || failed().is_some()).await;
    second.kill().await.unwrap();
    assert_eq!(failed().unwrap()["payload"]["detail"], "node restarted mid-turn");
    let state: String = db.query_row("SELECT state FROM sessions WHERE session = ?", [&session], |r| r.get(0)).unwrap();
    assert_eq!(state, "failed");
}

/// A control plane that lost acked events answers the next batch with `gap`; the node resends
/// from the expected `node_seq` instead of parking the session.
#[tokio::test(flavor = "multi_thread")]
async fn gap_reject_resends_from_expected_node_seq() {
    let dir = temp_dir("gap");
    let store = Arc::new(Store::open(&dir.join("node.sqlite"), node_id()).unwrap());
    let session = session_id();
    let cp = FakeCp::start(TOKEN).await;
    let conn = tokio::spawn(connector::run(store.clone(), link(&cp, TOKEN), accept_all()));
    for i in 1..=10 {
        store.append(&session, vec![chunk(&store, i)]).unwrap();
    }
    wait_until("10 acked", Duration::from_secs(10), || store.pending_count().unwrap() == 0).await;
    cp.lose_tail(session.as_str(), 4);
    store.append(&session, vec![chunk(&store, 11)]).unwrap();
    wait_until("11 logged", Duration::from_secs(10), || cp.log.lock().unwrap().events[session.as_str()].len() == 11).await;
    conn.abort();
    let log = cp.log.lock().unwrap();
    let ns: Vec<u64> = log.events[session.as_str()].iter().map(|e| e["node_seq"].as_u64().unwrap()).collect();
    assert_eq!(ns, (1..=11).collect::<Vec<_>>());
    assert_eq!(log.gaps_rejected, 1);
}
