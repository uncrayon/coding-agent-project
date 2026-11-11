//! Login state and commands (M5.2 §1.6, unit L1a): `Logins` over the real broker and the fake
//! OAuth (`state`), and the node binary's boot, lock and temp dir.
#![cfg(feature = "test-fake-upstream")]

mod common;

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use alethio_node::logins::chatgpt::GrantPresence;
use alethio_node::logins::{Consent, SignInAdmission, SignInError, SignOutOpts};
use alethio_node::process::sandbox::{LaunchGate, SandboxHealth};
use alethio_protocol::{LoginFailure, LoginProvider::Openai, LoginRefusal, LoginState};
use common::logins::*;
use common::{FakeCp, temp_dir};

const TOKEN: &str = "node-token-for-tests";

async fn until(what: &str, limit: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while !f() {
        assert!(t.elapsed() < limit, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn login_column(data: &Path, sql: &str) -> rusqlite::types::Value {
    rusqlite::Connection::open(data.join("login.sqlite")).unwrap().query_row(sql, [], |r| r.get(0)).unwrap()
}

fn login_exec(data: &Path, sql: &str) {
    rusqlite::Connection::open(data.join("login.sqlite")).unwrap().execute(sql, []).unwrap();
}

/// `enroll` into `data` against `cp`, with the scripted fake agent as the only harness.
fn enroll(cp: &FakeCp, root: &Path, data: &Path) {
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_alethio-node"))
        .args(["enroll", "--cp", &cp.url(), "--code", "1", "--claude-bin", "/bin/false"])
        .arg("--data").arg(data).arg("--work-root").arg(root.join("work"))
        .arg("--harness-dir").arg(common::fake_harness_dir(root)).arg("--node-bin").arg(common::node_bin())
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

fn serve(data: &Path, openai: Option<&str>) -> tokio::process::Command {
    let mut c = tokio::process::Command::new(env!("CARGO_BIN_EXE_alethio-node"));
    c.arg("serve").arg("--data").arg(data).env_clear().env("PATH", std::env::var("PATH").unwrap()).kill_on_drop(true);
    if let Some(url) = openai {
        c.env("ALETHIO_TEST_OPENAI", url);
    }
    c
}

fn lock_text(data: &Path) -> String {
    std::fs::read_to_string(data.join("node.lock")).unwrap_or_default()
}

mod state {
    use super::*;

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn sign_in_without_consent_fails_denied() {
        let r = LoginsRig::new("l-denied", Host::Sandboxed).await;
        let mut steps: Steps = Box::pin(r.logins.chatgpt_sign_in(Consent { background_use: false }).await.unwrap());
        assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Denied, false)));
        assert!(r.fake.all_seen().is_empty(), "no request left the node");
        assert!(!r.logins.any_on());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn sign_in_streams_open_browser_then_reports_signed_in() {
        let r = LoginsRig::new("l-signin", Host::Sandboxed).await;
        let (mut steps, url) = r.begin().await;
        assert!(url.starts_with(&format!("{}/oauth/authorize?", r.fake.url)), "{url}");
        r.fake.approve(&url).await;
        assert_eq!(outcome(next(&mut steps).await), Ok(()));
        assert_eq!(r.logins.state(Openai), LoginState::SignedIn);
        assert_eq!(r.logins.offer(Openai), Some(LoginState::SignedIn));
        assert!(r.logins.any_on());
    }

    #[tokio::test]
    async fn sign_in_is_refused_on_linux() {
        let r = LoginsRig::new("l-linux", Host::NoSandbox).await;
        assert_eq!(r.steps().await.err(), Some(LoginRefusal::NoSandbox));
        assert_eq!(r.logins.offer(Openai), Some(LoginState::NoSandbox));
        r.logins.set_off(vec![Openai]);
        assert_eq!(r.logins.offer(Openai), Some(LoginState::NoSandbox), "no_sandbox comes before the off list");
        assert!(r.fake.all_seen().is_empty());
        assert!(!r.logins.any_on());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn any_on_is_true_from_the_start_of_a_sign_in_attempt_and_false_again_after_a_failed_one() {
        let r = LoginsRig::new("l-anyon", Host::Sandboxed).await;
        assert!(!r.logins.any_on());
        let (mut steps, _) = r.begin().await;
        assert!(r.logins.any_on(), "on before the URL reached the caller");
        r.logins.chatgpt_cancel().await;
        assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Cancelled, false)));
        assert!(!r.logins.any_on());

        r.fake.script(|s| s.token_error = Some("invalid_grant".into()));
        let (mut steps, url) = r.begin().await;
        assert!(r.logins.any_on());
        r.fake.approve(&url).await;
        assert!(matches!(outcome(next(&mut steps).await), Err((SignInError::Exchange { .. }, false))));
        assert!(!r.logins.any_on());
        assert_eq!(r.logins.state(Openai), LoginState::SignedOut);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn an_expired_grant_keeps_any_on_true() {
        let mut r = LoginsRig::new("l-expired", Host::Sandboxed).await;
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(r.logins.chatgpt_sign_out(SignOutOpts::default()).await, Ok(()));
        r.fake.script(|s| s.token_error = Some("invalid_client".into()));
        assert!(r.sign_in().await.is_err());
        r.fake.script(|s| s.token_error = None);
        assert_eq!(r.logins.state(Openai), LoginState::Expired);
        assert!(r.logins.any_on());
        r.restart().await;
        assert_eq!((r.logins.state(Openai), r.logins.any_on()), (LoginState::Expired, true), "read back after a restart");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_offer_state_follows_no_sandbox_the_off_list_sandbox_failed_then_the_broker() {
        let r = LoginsRig::new("l-order", Host::Sandboxed).await;
        assert_eq!(r.logins.offer(Openai), Some(LoginState::SignedOut));
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(r.logins.offer(Openai), Some(LoginState::SignedIn));
        r.sandbox_works(false);
        assert!(matches!(r.sandbox.as_ref().unwrap().self_test().await, SandboxHealth::Failed(_)));
        assert_eq!(r.logins.offer(Openai), Some(LoginState::SandboxFailed), "sandbox_failed over the broker");
        r.logins.set_off(vec![Openai]);
        assert_eq!(r.logins.offer(Openai), None, "the off list over sandbox_failed");
        assert!(r.logins.any_on(), "the grant stays");
        r.logins.set_off(vec![]);
        assert_eq!(r.logins.offer(Openai), Some(LoginState::SandboxFailed));
        r.sandbox_works(true);
        assert_eq!(r.logins.check(Openai).await, LoginState::SignedIn);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_failed_self_test_recovers_at_the_next_check_and_cancels_nothing() {
        let r = LoginsRig::new("l-recover", Host::Sandboxed).await;
        assert_eq!(r.sign_in().await, Ok(()));
        r.sandbox_works(false);
        assert!(matches!(r.sandbox.as_ref().unwrap().self_test().await, SandboxHealth::Failed(_)), "a launch's self-test fails");
        assert_eq!(r.logins.check(Openai).await, LoginState::SandboxFailed, "a check while it still fails");
        r.sandbox_works(true);
        assert_eq!(r.logins.check(Openai).await, LoginState::SignedIn);
        assert_eq!(r.sandbox.as_ref().unwrap().health(), SandboxHealth::Ok);
        assert!(r.sessions.stops.lock().unwrap().is_empty(), "no session was stopped");
        assert!(matches!(r.broker.grant(), GrantPresence::Stored(_)) && r.fake.seen("/oauth/revoke").is_empty(), "the grant stays");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_launch_gate_is_held_across_begin_sign_out_and_released_before_the_sessions_stop() {
        let r = LoginsRig::new("l-gate", Host::Sandboxed).await;
        assert_eq!(r.sign_in().await, Ok(()));
        let held = r.logins.launch_gate().await;
        let logins = r.logins.clone();
        let out = tokio::spawn(async move { logins.chatgpt_sign_out(SignOutOpts::default()).await });
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(r.broker.login_state(), LoginState::SignedIn, "begin_sign_out waits for the gate");
        drop(held);
        assert_eq!(out.await.unwrap(), Ok(()));
        let stops = r.sessions.stops.lock().unwrap().clone();
        assert_eq!(stops, [Stopped { why: LoginFailure::SignedOut, gate_free: true, state: LoginState::SignedOut, on: true }], "stopped after the flip, gate released");
        assert_eq!(r.fake.seen("/oauth/revoke").len(), 1, "revoked after the stop");
        assert!(!r.logins.any_on());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn admit_refuses_with_the_policy_the_off_list_a_failed_self_test_or_an_unsandboxed_session_live_holding_launch_gate() {
        let r = LoginsRig::new("l-admit", Host::Sandboxed).await;
        let admitted = r.logins.admit().await;
        assert!(admitted.is_ok());
        assert!(tokio::time::timeout(Duration::from_millis(50), r.logins.launch_gate()).await.is_err(), "the admission holds launch_gate");
        drop(admitted);
        let launch = r.logins.launch_gate().await;
        assert!(tokio::time::timeout(Duration::from_millis(100), r.logins.admit()).await.is_err(), "admit waits for a launch holding the gate");
        drop(launch);

        r.logins.set_off(vec![Openai]);
        assert_eq!(r.logins.admit().await.err(), Some(LoginRefusal::ForbiddenByPolicy));
        r.logins.set_off(vec![]);
        r.sessions.unsandboxed.store(1, Ordering::SeqCst);
        assert_eq!(r.logins.admit().await.err(), Some(LoginRefusal::UnsandboxedSessionsLive));
        r.sessions.unsandboxed.store(0, Ordering::SeqCst);
        r.sandbox_works(false);
        r.sandbox.as_ref().unwrap().self_test().await;
        assert_eq!(r.logins.admit().await.err(), Some(LoginRefusal::SandboxFailed));
        r.sandbox_works(true);
        r.sandbox.as_ref().unwrap().self_test().await;
        assert!(r.logins.admit().await.is_ok());
        assert!(tokio::time::timeout(Duration::from_millis(50), r.logins.launch_gate()).await.is_ok(), "a refusal or a dropped admission frees the gate");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_commit_refused_by_admit_leaves_nothing_stored() {
        let r = LoginsRig::new("l-commit", Host::Sandboxed).await;
        let (mut steps, url) = r.begin().await;
        r.sessions.unsandboxed.store(1, Ordering::SeqCst);
        r.fake.approve(&url).await;
        assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Refused(LoginRefusal::UnsandboxedSessionsLive), false)));
        assert_eq!(r.broker.grant(), GrantPresence::None);
        assert_eq!(login_column(&r.data, "SELECT refresh IS NULL FROM chatgpt_login"), rusqlite::types::Value::Integer(1));
        assert_eq!(r.fake.seen("/oauth/revoke").last().unwrap().params.get("token"), r.fake.refresh_tokens().last(), "the grant received was revoked");
        assert_eq!((r.logins.state(Openai), r.logins.any_on()), (LoginState::SignedOut, false));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_logins_off_naming_openai_or_a_failed_self_test_resolves_cancelled_and_ends_a_waiting_attempt() {
        let r = LoginsRig::new("l-cancelled", Host::Sandboxed).await;
        let (mut steps, _) = r.begin().await;
        r.logins.set_off(vec![Openai]);
        assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Refused(LoginRefusal::ForbiddenByPolicy), false)));
        assert!(!r.logins.any_on());
        r.logins.set_off(vec![]);

        let (mut steps, _) = r.begin().await;
        r.sandbox_works(false);
        r.sandbox.as_ref().unwrap().self_test().await;
        assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Refused(LoginRefusal::SandboxFailed), false)));
        assert!(r.fake.seen("/oauth/token").is_empty(), "nothing was exchanged");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn sign_in_is_forbidden_by_policy_while_openai_is_in_the_off_list() {
        let mut r = LoginsRig::new("l-off", Host::Sandboxed).await;
        r.logins.set_off(vec![Openai]);
        assert_eq!(r.steps().await.err(), Some(LoginRefusal::ForbiddenByPolicy));
        r.restart().await;
        assert_eq!(r.steps().await.err(), Some(LoginRefusal::ForbiddenByPolicy), "the list is kept in node.sqlite");
        assert_eq!(r.logins.offer(Openai), None);
        assert!(r.fake.all_seen().is_empty());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn an_unreadable_node_sqlite_or_a_corrupt_login_row_makes_any_on_true_and_the_offers_unavailable() {
        let mut r = LoginsRig::new("l-failclosed", Host::Sandboxed).await;
        let failed_closed = |r: &LoginsRig| (r.logins.any_on(), r.logins.offer(Openai));
        assert_eq!(failed_closed(&r), (false, Some(LoginState::SignedOut)));

        std::fs::write(r.node_db(), b"not a database, not at all, this file is garbage").unwrap();
        r.restart().await;
        assert_eq!(failed_closed(&r), (true, Some(LoginState::Unavailable)), "node.sqlite unreadable");
        assert_eq!(r.steps().await.err(), Some(LoginRefusal::Unavailable));
        std::fs::remove_file(r.node_db()).unwrap();

        let conn = alethio_node::outbox::open_db(&r.node_db()).unwrap();
        alethio_node::outbox::write_setting(&conn, "logins_off", "{not a list").unwrap();
        r.restart().await;
        assert_eq!(failed_closed(&r), (true, Some(LoginState::Unavailable)), "a corrupt settings row");
        r.logins.set_off(vec![]);
        assert_eq!(failed_closed(&r), (false, Some(LoginState::SignedOut)), "a list from the control plane replaces it");

        assert_eq!(r.sign_in().await, Ok(()));
        login_exec(&r.data, "UPDATE chatgpt_login SET host_id = 'not-a-urn'");
        r.restart().await;
        assert_eq!(failed_closed(&r), (true, Some(LoginState::Unavailable)), "a corrupt login row");
        assert_eq!(r.broker.grant(), GrantPresence::Unreadable);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_stored_grant_makes_any_on_true_before_the_first_launch() {
        let mut r = LoginsRig::new("l-stored", Host::Sandboxed).await;
        assert_eq!(r.sign_in().await, Ok(()));
        r.restart().await;
        assert!(r.logins.any_on());
        let decided = r.logins.decide(Box::new(|_| {})).await;
        assert!(decided, "the first launch after a restart takes the profile");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_second_node_on_the_same_data_dir_refuses_to_start() {
        let root = temp_dir("l-twonodes");
        let data = root.join("data");
        let cp = FakeCp::start(TOKEN).await;
        enroll(&cp, &root, &data);
        let mut first = serve(&data, None).spawn().unwrap();
        until("the first node serves", Duration::from_secs(30), || !lock_text(&data).is_empty()).await;
        let second = serve(&data, None).output().await.unwrap();
        let stderr = String::from_utf8_lossy(&second.stderr);
        assert!(!second.status.success() && stderr.contains("another node runs on this data dir"), "{stderr}");
        assert!(first.try_wait().unwrap().is_none(), "the first node still runs");
        first.kill().await.unwrap();
        let third = tokio::time::timeout(Duration::from_secs(30), async {
            let mut n = serve(&data, None).spawn().unwrap();
            until("a node serves again once the first is gone", Duration::from_secs(30), || !lock_text(&data).is_empty()).await;
            n.kill().await.unwrap();
        });
        third.await.unwrap();
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_pending_sign_out_finishes_at_boot_before_serving() {
        let r = LoginsRig::new("l-pending", Host::Sandboxed).await;
        assert_eq!(r.sign_in().await, Ok(()));
        login_exec(&r.data, "UPDATE chatgpt_login SET pending_sign_out = 1");
        let refresh = r.fake.refresh_tokens().last().unwrap().clone();
        let cp = FakeCp::start(TOKEN).await;
        enroll(&cp, r.data.parent().unwrap(), &r.data);
        r.fake.script(|s| s.revoke_hold_ms = 1500);
        let mut node = serve(&r.data, Some(&r.fake.url)).spawn().unwrap();
        until("the boot's revocation", Duration::from_secs(20), || !r.fake.seen("/oauth/revoke").is_empty()).await;
        assert_eq!((lock_text(&r.data), cp.log.lock().unwrap().hellos), (String::new(), 0), "nothing serves while the revocation is out");
        until("hello", Duration::from_secs(30), || cp.log.lock().unwrap().hellos > 0).await;
        node.kill().await.unwrap();
        let revoked = r.fake.seen("/oauth/revoke");
        assert_eq!((revoked.len(), revoked[0].params.get("token")), (1, Some(&refresh)));
        assert_eq!(login_column(&r.data, "SELECT refresh IS NULL AND pending_sign_out = 0 FROM chatgpt_login"), rusqlite::types::Value::Integer(1));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_nodes_tmpdir_is_under_its_data_dir() {
        use tokio::io::AsyncBufReadExt;
        let root = temp_dir("l-tmpdir");
        let data = root.join("data");
        let cp = FakeCp::start(TOKEN).await;
        enroll(&cp, &root, &data);
        let mut node = serve(&data, None).env("TMPDIR", root.join("elsewhere")).stderr(std::process::Stdio::piped()).spawn().unwrap();
        let mut lines = tokio::io::BufReader::new(node.stderr.take().unwrap()).lines();
        let line = tokio::time::timeout(Duration::from_secs(30), async {
            while let Some(l) = lines.next_line().await.unwrap() {
                if let Some(dir) = l.strip_prefix("serve: temp dir ") {
                    return PathBuf::from(dir);
                }
            }
            panic!("the node ended without naming its temp dir")
        });
        let tmp = line.await.unwrap();
        node.kill().await.unwrap();
        assert_eq!(tmp, std::fs::canonicalize(data.join("tmp")).unwrap());
    }
}
