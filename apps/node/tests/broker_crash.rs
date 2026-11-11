//! The broker across a crash (M5.2 §1.7, B1c): a child process runs a broker on a data dir and
//! is killed at a chosen point of a refresh or a sign-out, then a new broker starts on that dir.
//! Each test runs again as its own child, the way `tests/broker.rs` captures the node log.
#![cfg(feature = "test-fake-upstream")]

mod common;

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use alethio_node::gateway::plan::{PlanConfig, RefreshBackoff};
use alethio_node::logins::chatgpt::{BrokerStore, ChatgptBroker, KeyError, KeyStore, StorageKind};
use alethio_node::logins::{Consent, LaunchGuard, SignInStep, SignOutError, SignOutOpts};
use alethio_node::test_hooks::TestOpenai;
use alethio_protocol::{LoginDetail, LoginState};
use common::fake_oauth::*;
use common::seams::RecordingAdmission;
use futures::StreamExt;
use rusqlite::types::Value::{self, Integer, Null, Text};
use tokio::sync::Semaphore;

const DIR: &str = "BROKER_CRASH_DIR";
const OPENAI: &str = "BROKER_CRASH_OPENAI";

fn config(wrapped: bool) -> &'static PlanConfig {
    let mut c = PlanConfig::bundled();
    c.refresh_backoff = RefreshBackoff { first_s: 0, max_s: 0 };
    c.unknown_retry_after_s = 1;
    if wrapped {
        c.refresh_token_storage = StorageKind::Wrapped;
    }
    Box::leak(Box::new(c))
}

/// One key for the test's life, and a switch that answers `Locked` instead.
#[derive(Default)]
struct Keys {
    key: std::sync::Mutex<Option<[u8; 32]>>,
    locked: AtomicBool,
}

struct SharedKeys(Arc<Keys>);

impl KeyStore for SharedKeys {
    fn key(&self, _create: bool) -> Result<zeroize::Zeroizing<[u8; 32]>, KeyError> {
        if self.0.locked.load(Ordering::SeqCst) {
            return Err(KeyError::Locked);
        }
        let mut key = self.0.key.lock().unwrap();
        let k = *key.get_or_insert_with(|| {
            let mut k = [0u8; 32];
            getrandom::fill(&mut k).unwrap();
            k
        });
        Ok(zeroize::Zeroizing::new(k))
    }
}

async fn broker(dir: &Path, openai: &str, cfg: &'static PlanConfig, keys: &Arc<Keys>) -> ChatgptBroker {
    let test = TestOpenai { openai: Some(openai.to_string()), registration: None };
    let broker = ChatgptBroker::new(BrokerStore { dir: dir.into() }, Box::new(SharedKeys(keys.clone())), cfg, Arc::default(), Some(test));
    broker.start().await;
    broker
}

async fn sign_in(broker: &ChatgptBroker, fake: &FakeOauth) {
    let mut steps = Box::pin(broker.sign_in(Consent { background_use: true }, RecordingAdmission::new()).await.unwrap());
    let Some(SignInStep::OpenBrowser { url }) = steps.next().await else { panic!("OpenBrowser first") };
    fake.approve(&url).await;
    assert!(matches!(steps.next().await, Some(SignInStep::Done)));
}

fn column(dir: &Path, name: &str) -> Value {
    let conn = rusqlite::Connection::open_with_flags(dir.join("login.sqlite"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    conn.query_row(&format!("SELECT {name} FROM chatgpt_login WHERE id = 1"), [], |r| r.get(0)).unwrap()
}

fn blob(token: &str) -> Value {
    Value::Blob(token.as_bytes().to_vec())
}

async fn until(what: &str, mut f: impl FnMut() -> bool) {
    for _ in 0..1000 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("{what} never happened");
}

/// The child's side: its data dir and the fake's URL, when this test runs as the child.
fn child() -> Option<(std::path::PathBuf, String)> {
    Some((std::env::var_os(DIR)?.into(), std::env::var(OPENAI).ok()?))
}

/// The parent's side: a node on `dir`, running `test` as a child process, killed by the caller.
fn spawn_child(test: &str, dir: &Path, fake: &FakeOauth) -> std::process::Child {
    std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test, "--nocapture", "--test-threads", "1"])
        .env(DIR, dir)
        .env(OPENAI, &fake.url)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap()
}

fn kill(mut child: std::process::Child) {
    child.kill().unwrap();
    child.wait().unwrap();
}

/// The child stays up until the parent kills it.
async fn wait_for_the_kill() {
    tokio::time::sleep(Duration::from_secs(120)).await;
    panic!("the parent never killed this child");
}

/// A grant signed in by one node that then stopped, and a fake that holds the next refresh
/// answer until the gate opens.
async fn signed_in_and_stopped(fake: &FakeOauth, dir: &Path) -> Arc<Semaphore> {
    let first = broker(dir, &fake.url, config(false), &Arc::default()).await;
    sign_in(&first, fake).await;
    drop(first);
    let gate = Arc::new(Semaphore::new(0));
    fake.script(|s| s.refresh.push_back(RefreshAnswer::Hold(gate.clone())));
    gate
}

#[tokio::test(flavor = "multi_thread")]
async fn a_crash_after_refresh_in_flight_is_written_restarts_pending_with_one_retry() {
    let test = "a_crash_after_refresh_in_flight_is_written_restarts_pending_with_one_retry";
    if let Some((dir, openai)) = child() {
        broker(&dir, &openai, config(false), &Arc::default()).await.check().await;
        return wait_for_the_kill().await;
    }
    let (fake, dir) = (FakeOauth::start().await, tempfile::tempdir().unwrap());
    let _held = signed_in_and_stopped(&fake, dir.path()).await;
    let old = fake.refresh_tokens()[0].clone();
    let node = spawn_child(test, dir.path(), &fake);
    until("the child's refresh request", || fake.refreshes().len() == 1).await;
    kill(node);
    assert!(matches!(column(dir.path(), "refresh_in_flight"), Text(t) if t.starts_with("1 ")));
    let b = broker(dir.path(), &fake.url, config(false), &Arc::default()).await;
    assert_eq!((b.login_state(), b.detail(), column(dir.path(), "refresh")), (LoginState::Unavailable, None, blob(&old)), "pending, no access token");
    until("the one retry", || fake.refreshes().len() == 2).await;
    assert_eq!(fake.refreshes()[1].params["refresh_token"], old, "with the same token");
    until("its commit", || column(dir.path(), "generation") == Integer(2)).await;
    assert_eq!((column(dir.path(), "refresh"), column(dir.path(), "refresh_in_flight")), (blob(fake.refresh_tokens().last().unwrap()), Null));
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(fake.refreshes().len(), 2, "one retry");
    assert_eq!(b.check().await, LoginState::SignedIn);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_crash_before_commit_then_restart_reads_expired_not_a_loop() {
    let test = "a_crash_before_commit_then_restart_reads_expired_not_a_loop";
    if let Some((dir, openai)) = child() {
        broker(&dir, &openai, config(false), &Arc::default()).await.check().await;
        return wait_for_the_kill().await;
    }
    let (fake, dir) = (FakeOauth::start().await, tempfile::tempdir().unwrap());
    let gate = signed_in_and_stopped(&fake, dir.path()).await;
    let old = fake.refresh_tokens()[0].clone();
    let node = spawn_child(test, dir.path(), &fake);
    until("the child's refresh request", || fake.refreshes().len() == 1).await;
    let lock = rusqlite::Connection::open(dir.path().join("login.sqlite")).unwrap();
    lock.execute_batch("BEGIN EXCLUSIVE").unwrap();
    gate.add_permits(1);
    until("the answer", || fake.refresh_tokens().len() == 2).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    kill(node);
    drop(lock);
    let new = fake.refresh_tokens()[1].clone();
    assert_eq!((column(dir.path(), "refresh"), column(dir.path(), "generation")), (blob(&old), Integer(1)), "the answer was never committed");
    let b = broker(dir.path(), &fake.url, config(false), &Arc::default()).await;
    until("the retry", || fake.refreshes().len() == 2).await;
    until("the expiry", || b.login_state() == LoginState::Expired).await;
    assert_eq!(fake.refreshes()[1].params["refresh_token"], old, "the old token, which OpenAI had replaced");
    assert_eq!((column(dir.path(), "refresh"), column(dir.path(), "status"), column(dir.path(), "refresh_in_flight")), (Null, Text("expired".into()), Null));
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!((fake.refreshes().len(), b.check().await), (2, LoginState::Expired), "not a loop");
    assert!(!fake.state.lock().unwrap().seen.iter().any(|s| s.params.values().any(|v| *v == new)), "the unsaved token is never sent");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_crash_after_commit_restarts_signed_in() {
    let test = "a_crash_after_commit_restarts_signed_in";
    if let Some((dir, openai)) = child() {
        broker(&dir, &openai, config(false), &Arc::default()).await.check().await;
        return wait_for_the_kill().await;
    }
    let (fake, dir) = (FakeOauth::start().await, tempfile::tempdir().unwrap());
    let gate = signed_in_and_stopped(&fake, dir.path()).await;
    gate.add_permits(1);
    let node = spawn_child(test, dir.path(), &fake);
    until("the child's commit", || column(dir.path(), "generation") == Integer(2)).await;
    kill(node);
    let new = fake.refresh_tokens()[1].clone();
    assert_eq!((column(dir.path(), "refresh"), column(dir.path(), "refresh_in_flight")), (blob(&new), Null));
    let b = broker(dir.path(), &fake.url, config(false), &Arc::default()).await;
    assert_eq!((b.login_state(), b.detail()), (LoginState::Unavailable, None), "signed in, before its first models fetch");
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(fake.refreshes().len(), 1, "no retry: the commit cleared refresh_in_flight");
    assert_eq!(b.check().await, LoginState::SignedIn);
    assert_eq!(fake.refreshes()[1].params["refresh_token"], new, "the committed token works");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_crash_during_a_sign_out_whose_refresh_was_in_flight_finishes_unproven_at_the_next_start_and_reports_revoke_failed() {
    let test = "a_crash_during_a_sign_out_whose_refresh_was_in_flight_finishes_unproven_at_the_next_start_and_reports_revoke_failed";
    if let Some((dir, openai)) = child() {
        let b = broker(&dir, &openai, config(false), &Arc::default()).await;
        let checking = b.check();
        let signing_out = async {
            until("the refresh in flight", || column(&dir, "refresh_in_flight") != Null).await;
            let gate = tokio::sync::Mutex::new(());
            let ticket = b.begin_sign_out(SignOutOpts::default(), &LaunchGuard(gate.lock().await)).await.ok().unwrap();
            let _ = b.finish_sign_out(ticket).await;
        };
        tokio::join!(checking, signing_out);
        return wait_for_the_kill().await;
    }
    let (fake, dir) = (FakeOauth::start().await, tempfile::tempdir().unwrap());
    let _held = signed_in_and_stopped(&fake, dir.path()).await;
    let old = fake.refresh_tokens()[0].clone();
    let node = spawn_child(test, dir.path(), &fake);
    until("the child's marked sign-out", || column(dir.path(), "pending_sign_out") == Integer(1)).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    kill(node);
    assert!(fake.seen("/oauth/revoke").is_empty(), "the child was waiting on its refresh");
    assert!(column(dir.path(), "refresh_in_flight") != Null);
    let b = broker(dir.path(), &fake.url, config(false), &Arc::default()).await;
    assert_eq!((b.login_state(), b.on(), b.detail()), (LoginState::SignedOut, false, Some(LoginDetail::RevokeFailed)), "unproven");
    let revoked = fake.seen("/oauth/revoke");
    assert_eq!((revoked.len(), revoked[0].params["token"].as_str()), (1, old.as_str()), "one revocation attempt, of the token held");
    assert_eq!((column(dir.path(), "refresh"), column(dir.path(), "pending_sign_out")), (Null, Integer(0)));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pending_sign_out_with_a_locked_key_at_boot_keeps_the_marker_any_on_and_the_locked_path() {
    let (fake, dir, keys) = (FakeOauth::start().await, tempfile::tempdir().unwrap(), Arc::<Keys>::default());
    let first = broker(dir.path(), &fake.url, config(true), &keys).await;
    sign_in(&first, &fake).await;
    let gate = tokio::sync::Mutex::new(());
    assert!(first.begin_sign_out(SignOutOpts::default(), &LaunchGuard(gate.lock().await)).await.is_ok(), "marked, then the node stops");
    drop(first);
    keys.locked.store(true, Ordering::SeqCst);
    let b = broker(dir.path(), &fake.url, config(true), &keys).await;
    assert_eq!((b.login_state(), b.detail(), b.on()), (LoginState::Unavailable, Some(LoginDetail::Locked), true));
    assert_eq!((column(dir.path(), "pending_sign_out"), fake.seen("/oauth/revoke").len()), (Integer(1), 0), "the marker stays");
    assert_eq!(b.check().await, LoginState::Unavailable, "a check that cannot read the key");
    let gate = tokio::sync::Mutex::new(());
    assert_eq!(b.begin_sign_out(SignOutOpts::default(), &LaunchGuard(gate.lock().await)).await.err(), Some(SignOutError::Locked));
    assert_eq!((column(dir.path(), "pending_sign_out"), b.on()), (Integer(1), true));
    let anyway = SignOutOpts { forget_registration: false, without_revoking: true };
    let ticket = b.begin_sign_out(anyway, &LaunchGuard(gate.lock().await)).await.ok().unwrap();
    assert_eq!(b.finish_sign_out(ticket).await, Err(SignOutError::RevokeFailed), "Sign out anyway");
    assert_eq!((b.login_state(), b.on(), column(dir.path(), "refresh"), column(dir.path(), "pending_sign_out")), (LoginState::SignedOut, false, Null, Integer(0)));
}
