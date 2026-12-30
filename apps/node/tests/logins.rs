//! Login state and commands (M5.2 §1.6, unit L1a): `Logins` over the real broker and the fake
//! OAuth (`state`), and the node binary's boot, lock and temp dir.
#![cfg(feature = "test-fake-upstream")]

mod common;

use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
use alethio_node::logins::chatgpt::GrantPresence;
#[cfg(target_os = "macos")]
use alethio_node::logins::{Consent, SignInAdmission, SignInError, SignOutOpts};
#[cfg(target_os = "macos")]
use alethio_node::process::sandbox::{LaunchGate, SandboxHealth};
#[cfg(target_os = "macos")]
use alethio_protocol::LoginFailure;
use alethio_protocol::{LoginProvider::Openai, LoginRefusal, LoginState};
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

#[cfg(target_os = "macos")]
fn login_column(data: &Path, sql: &str) -> rusqlite::types::Value {
    rusqlite::Connection::open(data.join("login.sqlite")).unwrap().query_row(sql, [], |r| r.get(0)).unwrap()
}

#[cfg(target_os = "macos")]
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

/// The CLI against the running node it finds through `node.lock`.
async fn cli(data: &Path, args: &[&str], env: &[(&str, &str)]) -> (bool, String, String) {
    let mut c = tokio::process::Command::new(env!("CARGO_BIN_EXE_alethio-node"));
    c.args(args).arg("--data").arg(data).env_clear().env("PATH", std::env::var("PATH").unwrap());
    for (k, v) in env {
        c.env(k, v);
    }
    let out = tokio::time::timeout(Duration::from_secs(60), c.output()).await.expect("the command ends").unwrap();
    (out.status.success(), String::from_utf8_lossy(&out.stdout).trim().to_string(), String::from_utf8_lossy(&out.stderr).to_string())
}

/// This process as the running node: the rig's `Logins` behind the loopback server, the node
/// token in `node.sqlite`, and `node.lock` held with the server's port, so the CLI finds it.
#[cfg(target_os = "macos")]
async fn in_process(r: &LoginsRig) -> std::fs::File {
    use std::io::Write as _;
    let conn = alethio_node::outbox::open_db(&r.node_db()).unwrap();
    let id = alethio_node::outbox::Identity {
        node: alethio_protocol::NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap(),
        token: TOKEN.into(),
        cp_url: "http://127.0.0.1:9".into(),
        name: "test".into(),
        work_root: "/w".into(),
        node_bin: "/n".into(),
        harness_dir: "/h".into(),
        claude_bin: "none".into(),
        models: "deepseek-flash".into(),
    };
    alethio_node::outbox::write_identity(&conn, &id).unwrap();
    let (addr, _) = r.admin_server(TOKEN, None).await;
    let mut lock = std::fs::OpenOptions::new().create(true).truncate(true).write(true).open(r.data.join("node.lock")).unwrap();
    lock.try_lock().unwrap();
    write!(lock, "{}", addr.port()).unwrap();
    lock
}

#[cfg(target_os = "macos")]
fn files_holding(root: &Path, needle: &str) -> Vec<PathBuf> {
    let mut found = vec![];
    for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() && !path.is_symlink() {
            found.extend(files_holding(&path, needle));
        } else if std::fs::read(&path).is_ok_and(|b| b.windows(needle.len()).any(|w| w == needle.as_bytes())) {
            found.push(path);
        }
    }
    found
}

#[cfg(target_os = "macos")]
fn param(url: &str, key: &str) -> String {
    url::Url::parse(url).unwrap().query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.to_string()).unwrap()
}

mod cli {
    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn the_cli_fails_when_no_node_runs() {
        let data = temp_dir("l-nonode");
        for args in [&["logins", "status", "--json"][..], &["logins", "check"], &["logins", "chatgpt", "sign-in", "--consent-background-use"], &["logins", "chatgpt", "sign-out"]] {
            let (ok, _, stderr) = cli(&data, args, &[]).await;
            assert!(!ok && stderr.contains("node not running"), "{args:?}: {stderr}");
        }
        std::fs::write(data.join("node.lock"), "4242").unwrap();
        let (ok, _, stderr) = cli(&data, &["logins", "status", "--json"], &[]).await;
        assert!(!ok && stderr.contains("node not running"), "a lock file nobody holds: {stderr}");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn offline_sign_out_works_with_the_node_down_and_is_refused_while_it_runs() {
        let mut r = LoginsRig::new("l-offline", Host::Sandboxed).await;
        assert_eq!(r.sign_in().await, Ok(()));
        let url = r.fake.url.clone();
        let fake = [("ALETHIO_TEST_OPENAI", url.as_str())];
        let offline = ["logins", "chatgpt", "sign-out", "--offline"];
        let (ok, stdout, stderr) = cli(&r.data, &offline, &fake).await;
        assert!(ok, "{stderr}");
        assert_eq!(stdout, r#"{"kind":"ok","revoke_failed":false}"#);
        assert_eq!(r.fake.seen("/oauth/revoke").last().unwrap().params.get("token"), r.fake.refresh_tokens().last());
        assert_eq!(login_column(&r.data, "SELECT refresh IS NULL FROM chatgpt_login"), rusqlite::types::Value::Integer(1));

        r.restart().await;
        assert_eq!(r.sign_in().await, Ok(()));
        let _node = in_process(&r).await;
        let (ok, _, stderr) = cli(&r.data, &offline, &fake).await;
        assert!(!ok && stderr.contains("another node runs on this data dir"), "{stderr}");
        assert_eq!(login_column(&r.data, "SELECT refresh IS NOT NULL FROM chatgpt_login"), rusqlite::types::Value::Integer(1), "the grant stays");
        assert_eq!(r.fake.seen("/oauth/revoke").len(), 1);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn sign_out_without_revoking_reaches_the_broker_only_from_the_setup_window_and_the_cli() {
        use alethio_node::logins::chatgpt::KeyError;
        let mut r = LoginsRig::with("l-anyway", Host::Sandboxed, wrapped()).await;
        assert_eq!(r.sign_in().await, Ok(()));
        *r.keys.answer.lock().unwrap() = Some(KeyError::Locked);
        r.restart().await;
        assert_eq!(r.broker.detail(), Some(alethio_protocol::LoginDetail::Locked));
        let _node = in_process(&r).await;
        let (cp, _link) = setlogin::linked(&r).await;

        assert_eq!(setlogin::set_login(&cp, "sign_out").await, serde_json::json!({"kind": "refused", "why": "locked"}), "the phone cannot sign out anyway");
        let (ok, stdout, _) = cli(&r.data, &["logins", "chatgpt", "sign-out"], &[]).await;
        assert_eq!((ok, stdout.as_str()), (false, r#"{"kind":"refused","why":"locked"}"#));
        assert!(matches!(r.broker.grant(), GrantPresence::Stored(_)), "the grant stays");

        let (ok, stdout, stderr) = cli(&r.data, &["logins", "chatgpt", "sign-out", "--without-revoking"], &[]).await;
        assert!(ok, "{stderr}");
        assert_eq!(stdout, r#"{"kind":"ok","revoke_failed":true}"#);
        assert!(stderr.contains("ChatGPT settings"), "the revoke_failed label: {stderr}");
        assert_eq!((r.broker.grant(), r.logins.state(Openai)), (GrantPresence::None, LoginState::SignedOut));
        assert!(r.fake.seen("/oauth/revoke").is_empty(), "nothing could be revoked");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn the_sign_in_url_is_not_in_run_state_json_the_log_or_any_child_argv() {
        use tokio::io::AsyncBufReadExt;
        let root = std::fs::canonicalize(temp_dir("l-url")).unwrap();
        let (data, home) = (root.join("data"), root.join("home"));
        std::fs::create_dir_all(&home).unwrap();
        let cp = FakeCp::start(TOKEN).await;
        enroll(&cp, &root, &data);
        let fake = common::fake_oauth::FakeOauth::start().await;
        let log = std::fs::File::create(root.join("node.log")).unwrap();
        let mut node = serve(&data, Some(&fake.url)).env("HOME", &home).stderr(log).spawn().unwrap();
        until("the node serves", Duration::from_secs(30), || !lock_text(&data).is_empty()).await;
        let (ok, stdout, _) = cli(&data, &["logins", "status", "--json"], &[]).await;
        let status: serde_json::Value = serde_json::from_str(&stdout).unwrap();
        assert!(ok && status["logins"][0]["state"] == "signed_out", "{stdout}");

        let mut sign_in = tokio::process::Command::new(env!("CARGO_BIN_EXE_alethio-node"))
            .args(["logins", "chatgpt", "sign-in", "--consent-background-use", "--data"])
            .arg(&data)
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut lines = tokio::io::BufReader::new(sign_in.stdout.take().unwrap()).lines();
        let first: serde_json::Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(first["step"], "open_browser", "{first}");
        let url = first["url"].as_str().unwrap().to_string();
        let state = param(&url, "state");
        let ps = std::process::Command::new("ps").args(["-A", "-ww", "-o", "command="]).output().unwrap();
        assert!(!String::from_utf8_lossy(&ps.stdout).contains(&state), "no process's argv holds the attempt's state");
        assert_eq!(fake.approve(&url).await, 200);
        let last: serde_json::Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(last, serde_json::json!({"step": "done"}));
        assert!(sign_in.wait().await.unwrap().success());

        let (_, stdout, _) = cli(&data, &["logins", "status", "--json"], &[]).await;
        let status: serde_json::Value = serde_json::from_str(&stdout).unwrap();
        assert_eq!((status["storage"].as_str(), status["logins"][0]["state"].as_str(), status["any_on"].as_bool()), (Some("plain"), Some("signed_in"), Some(true)));
        let (ok, stdout, _) = cli(&data, &["logins", "check", "chatgpt"], &[]).await;
        assert!(ok && stdout.contains("\"state\":\"signed_in\""), "{stdout}");
        node.kill().await.unwrap();
        assert_eq!(files_holding(&root, &state), Vec::<PathBuf>::new(), "no file under the node's dirs or its log holds the URL's state");
    }
}

mod setlogin {
    use super::*;
    use alethio_node::connector::{self, Link};
    use alethio_protocol::{GatewayInfo, JobResult, NodeCapabilities};
    use futures::FutureExt as _;
    #[cfg(target_os = "macos")]
    use serde_json::Value;
    use serde_json::json;

    /// The rig's `Logins` on a node link to a fake control plane.
    pub(super) async fn linked(r: &LoginsRig) -> (FakeCp, tokio::task::JoinHandle<connector::Stop>) {
        let cp = FakeCp::start(TOKEN).await;
        let store = std::sync::Arc::new(alethio_node::outbox::Store::open(&r.node_db(), alethio_protocol::NodeId::parse(cp.node.clone()).unwrap()).unwrap());
        let capabilities = NodeCapabilities { os: "test".into(), harnesses: vec![], gateway: GatewayInfo { models: vec![] }, workspaces: None, features: None, max_live_sessions: None };
        let link = Link { coord: None, cp_url: cp.url(), token: TOKEN.into(), name: "t".into(), version: "0".into(), capabilities, ping_every: Duration::from_millis(100) };
        let mut opts = connector::Opts::new(None);
        opts.logins = Some(r.logins.clone());
        let jobs: connector::JobHandler = std::sync::Arc::new(|_, _, _| async { JobResult::Ok }.boxed());
        let h = tokio::spawn(connector::run_with(store, link, jobs, opts));
        until("hello", Duration::from_secs(10), || cp.log.lock().unwrap().hellos > 0).await;
        (cp, h)
    }

    /// One `SetLogin`; its `SetLoginResult`'s outcome.
    #[cfg(target_os = "macos")]
    pub(super) async fn set_login(cp: &FakeCp, action: &str) -> Value {
        let call = ulid::Ulid::generate().to_string();
        cp.send_node(json!({"t": "set_login", "call": call, "provider": "openai", "action": {"kind": action}}));
        let answered = |cp: &FakeCp| cp.log.lock().unwrap().login_results.iter().find(|f| f["call"] == call.as_str()).cloned();
        until("set_login_result", Duration::from_secs(20), || answered(cp).is_some()).await;
        answered(cp).unwrap()["outcome"].clone()
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_cp_to_node_set_login_calls_the_same_function_as_the_cli_and_answers_set_login_result_with_its_refusal() {
        let r = LoginsRig::new("l-setlogin", Host::Sandboxed).await;
        assert_eq!(r.sign_in().await, Ok(()));
        let _node = in_process(&r).await;
        let (cp, _link) = linked(&r).await;
        r.fake.script(|s| s.revoke_hold_ms = 1500);
        let data = r.data.clone();
        let by_cli = tokio::spawn(async move { cli(&data, &["logins", "chatgpt", "sign-out"], &[]).await });
        until("the CLI's revocation", Duration::from_secs(20), || !r.fake.seen("/oauth/revoke").is_empty()).await;
        assert_eq!(set_login(&cp, "sign_out").await, json!({"kind": "refused", "why": "busy"}), "the phone's sign-out while the CLI's runs");
        let (ok, stdout, _) = by_cli.await.unwrap();
        assert_eq!((ok, stdout.as_str()), (true, r#"{"kind":"ok","revoke_failed":false}"#));
        assert_eq!(r.sessions.stops.lock().unwrap().len(), 1, "the CLI's chatgpt_sign_out stopped the plan sessions; the refused one stopped none");
        assert_eq!(set_login(&cp, "sign_out").await, json!({"kind": "ok", "revoke_failed": false}));
        assert_eq!(r.sessions.stops.lock().unwrap().len(), 2, "SetLogin runs the same chatgpt_sign_out");
        assert_eq!((r.logins.state(Openai), r.fake.seen("/oauth/revoke").len()), (LoginState::SignedOut, 1));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_repeated_set_login_answers_ok() {
        let r = LoginsRig::new("l-repeat", Host::Sandboxed).await;
        assert_eq!(r.sign_in().await, Ok(()));
        let (cp, _link) = linked(&r).await;
        for _ in 0..2 {
            assert_eq!(set_login(&cp, "sign_out").await, json!({"kind": "ok", "revoke_failed": false}));
        }
        assert_eq!(r.fake.seen("/oauth/revoke").len(), 1, "one revocation");
        assert_eq!(set_login(&cp, "check").await, json!({"kind": "ok", "revoke_failed": false}));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_set_login_sign_out_whose_revocation_failed_answers_ok_with_revoke_failed_and_one_with_a_locked_key_is_refused_locked() {
        use alethio_node::logins::chatgpt::KeyError;
        let r = LoginsRig::new("l-revokefail", Host::Sandboxed).await;
        assert_eq!(r.sign_in().await, Ok(()));
        r.fake.script(|s| s.revoke_status = 503);
        let (cp, _link) = linked(&r).await;
        assert_eq!(set_login(&cp, "sign_out").await, json!({"kind": "ok", "revoke_failed": true}));
        assert_eq!(r.broker.grant(), GrantPresence::None, "deleted whatever the revocation returned");

        let mut r = LoginsRig::with("l-locked", Host::Sandboxed, wrapped()).await;
        assert_eq!(r.sign_in().await, Ok(()));
        *r.keys.answer.lock().unwrap() = Some(KeyError::Locked);
        r.restart().await;
        let (cp, _link) = linked(&r).await;
        assert_eq!(set_login(&cp, "sign_out").await, json!({"kind": "refused", "why": "locked"}));
        assert!(matches!(r.broker.grant(), GrantPresence::Stored(_)));
        assert!(r.fake.seen("/oauth/revoke").is_empty());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn set_login_check_runs_logins_check() {
        let r = LoginsRig::new("l-check", Host::Sandboxed).await;
        r.sandbox_works(false);
        r.sandbox.as_ref().unwrap().self_test().await;
        assert_eq!(r.logins.state(Openai), LoginState::SandboxFailed);
        r.sandbox_works(true);
        let (cp, _link) = linked(&r).await;
        assert_eq!(set_login(&cp, "check").await, json!({"kind": "ok", "revoke_failed": false}));
        assert_eq!(r.logins.state(Openai), LoginState::SignedOut, "the check reran the self-test");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_logins_off_frame_replaces_the_off_list() {
        let r = LoginsRig::new("l-offframe", Host::NoSandbox).await;
        let (cp, _link) = linked(&r).await;
        cp.send_node(json!({"t": "logins_off", "providers": ["openai"]}));
        until("the off list", Duration::from_secs(10), || r.logins.status().logins[0].off).await;
        cp.send_node(json!({"t": "logins_off", "providers": []}));
        until("an empty list", Duration::from_secs(10), || !r.logins.status().logins[0].off).await;
    }
}

mod gate {
    use super::*;
    use alethio_node::auth::LiveLogins;
    #[cfg(target_os = "macos")]
    use alethio_node::auth::Resolved;
    use alethio_node::supervisor::{Config, LoginGate, Policy, Start, Supervisor};
    use alethio_protocol::{HarnessId, ModelSource, RegistrySnapshot, RepoRef};
    #[cfg(target_os = "macos")]
    use serde_json::json;

    fn plan_start(harness: &str, model: &str) -> Start {
        let node = alethio_protocol::NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
        Start {
            prompt: "hi".into(),
            harness: HarnessId::parse(harness).unwrap(),
            model: model.into(),
            effort: None,
            repo: RepoRef::NodeLocal { node, name: "scratch".into() },
            registry: RegistrySnapshot::empty(),
            agent: None,
            source: ModelSource::Login { provider: Openai },
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_gate_reads_the_brokers_models_for_the_check_and_the_grant() {
        let r = LoginsRig::new("l-gate-models", Host::Sandboxed).await;
        r.fake.script(|s| {
            s.models = json!([
                {"slug": "gpt-5.5", "display_name": "GPT-5.5", "visibility": "list", "context_window": 272000, "max_output_tokens": 128000},
                {"slug": "gpt-5.6-luna", "display_name": "Luna", "visibility": "list", "context_window": 272000, "max_output_tokens": 128000},
            ])
        });
        let gate: &dyn LoginGate = &*r.logins;
        assert!(gate.models(Openai).is_empty(), "nothing is cached before a sign-in");
        assert_eq!(r.sign_in().await, Ok(()));
        let listed = gate.models(Openai);
        assert_eq!(listed.iter().map(|m| m.slug.as_str()).collect::<Vec<_>>(), ["gpt-5.5", "gpt-5.6-luna"]);

        let live = LiveLogins::default();
        let ok = gate.check(&plan_start("codex", "gpt-5.5"), &listed, &live);
        assert_eq!(ok, Ok(Resolved::Login(Openai)));
        let unlisted = gate.check(&plan_start("codex", "gpt-9"), &listed, &live);
        assert_eq!(unlisted, Err(LoginRefusal::Unavailable));

        let session = alethio_protocol::SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
        let grant = alethio_node::auth::grant(session, HarnessId::parse("codex").unwrap(), Resolved::Login(Openai), "gpt-5.5", &listed);
        assert_eq!(grant.models, ["gpt-5.5", "gpt-5.6-luna"]);
    }

    #[tokio::test]
    async fn an_off_provider_reads_forbidden_by_policy_before_no_sandbox() {
        let r = LoginsRig::new("l-gate-off", Host::NoSandbox).await;
        let gate: &dyn LoginGate = &*r.logins;
        let live = LiveLogins::default();
        let start = plan_start("codex", "gpt-5.5");
        assert_eq!(gate.check(&start, &[], &live), Err(LoginRefusal::NoSandbox));
        r.logins.set_off(vec![Openai]);
        assert!(r.logins.is_off(Openai));
        assert_eq!(gate.check(&start, &[], &live), Err(LoginRefusal::ForbiddenByPolicy));
        r.logins.set_off(vec![]);
        assert_eq!(gate.check(&start, &[], &live), Err(LoginRefusal::NoSandbox));
    }

    #[tokio::test]
    async fn the_supervisor_takes_the_turn_grace_it_is_given() {
        let dir = temp_dir("l-gate-grace");
        let node = alethio_protocol::NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
        let store = std::sync::Arc::new(alethio_node::outbox::Store::open(&dir.join("node.sqlite"), node).unwrap());
        let paths = alethio_node::launch::HarnessPaths { node_bin: common::node_bin(), harness_dir: dir.join("h"), claude_bin: "/bin/false".into() };
        let local = common::local(&dir, &store).await;
        let sup = Supervisor::new(store, Config { data_dir: dir.join("data"), work_root: dir.join("work"), paths, policy: Policy::AskUser, local });
        let bundled = alethio_node::gateway::plan::PlanConfig::bundled().after_turn_grace_s;
        assert_eq!(sup.turn_grace(), Duration::from_secs(bundled));
        sup.set_turn_grace_s(bundled + 7);
        assert_eq!(sup.turn_grace(), Duration::from_secs(bundled + 7));
    }
}

/// Offers into `hello` and `capabilities` (§1.3, unit L1b) through the real connector, on a
/// fake control plane that takes `capabilities` frames.
mod offers {
    #[cfg(target_os = "macos")]
    use super::*;
    #[cfg(target_os = "macos")]
    use alethio_node::connector::{self, Link};
    #[cfg(target_os = "macos")]
    use alethio_protocol::{GatewayInfo, HarnessInfo, JobResult, LoginDetail, NodeCapabilities};
    #[cfg(target_os = "macos")]
    use common::fake_oauth::{ApiAnswer, RefreshAnswer};
    #[cfg(target_os = "macos")]
    use futures::FutureExt as _;
    #[cfg(target_os = "macos")]
    use serde_json::{Value, json};

    #[cfg(target_os = "macos")]
    pub(super) fn harness(id: &str, state: &str) -> HarnessInfo {
        serde_json::from_value(json!({
            "id": id, "version": "1", "adapter_version": "1", "models": [], "efforts": [], "state": state, "detail": null,
            "approval_model": "per_tool", "auth": "gateway_api_key"
        }))
        .unwrap()
    }

    #[cfg(target_os = "macos")]
    pub(super) fn every_harness() -> Vec<HarnessInfo> {
        ["claude-code", "codex", "dsh", "pi"].map(|h| harness(h, "ready")).to_vec()
    }

    #[cfg(target_os = "macos")]
    fn listed(slugs: &[&str]) -> Value {
        let mut models: Vec<Value> = slugs.iter().map(|s| json!({"slug": s, "display_name": s, "visibility": "list", "context_window": 272000, "max_output_tokens": 128000})).collect();
        models.push(json!({"slug": "gpt-hidden-internal", "display_name": "Hidden", "visibility": "hide", "context_window": 8000, "max_output_tokens": 1000}));
        Value::Array(models)
    }

    /// The rig's `Logins` on a node link that names `logins` with `capabilities`, as `serve` does.
    #[cfg(target_os = "macos")]
    pub(super) async fn link(r: &LoginsRig, harnesses: Vec<HarnessInfo>) -> (FakeCp, tokio::task::JoinHandle<connector::Stop>) {
        let cp = FakeCp::start(TOKEN).await;
        cp.set_script(common::Script { capability_updates: true, ..common::Script::default() });
        let store = std::sync::Arc::new(alethio_node::outbox::Store::open(&r.node_db(), alethio_protocol::NodeId::parse(cp.node.clone()).unwrap()).unwrap());
        let features = Some(["capabilities", "logins"].map(String::from).to_vec());
        let capabilities = NodeCapabilities { os: "test".into(), harnesses, gateway: GatewayInfo { models: vec![] }, workspaces: None, features, max_live_sessions: None };
        let link = Link { coord: None, cp_url: cp.url(), token: TOKEN.into(), name: "t".into(), version: "0".into(), capabilities, ping_every: Duration::from_millis(100) };
        let mut opts = connector::Opts::new(None);
        opts.logins = Some(r.logins.clone());
        let jobs: connector::JobHandler = std::sync::Arc::new(|_, _, _| async { JobResult::Ok }.boxed());
        let h = tokio::spawn(connector::run_with(store, link, jobs, opts));
        until("hello", Duration::from_secs(10), || cp.log.lock().unwrap().hellos > 0).await;
        (cp, h)
    }

    /// Each harness's `logins` in a `hello` or `capabilities` frame; a harness with none has no key.
    #[cfg(target_os = "macos")]
    pub(super) fn offered(frame: &Value) -> Vec<(String, Value)> {
        frame["capabilities"]["harnesses"].as_array().unwrap().iter().map(|h| (h["id"].as_str().unwrap().to_string(), h["logins"].clone())).collect()
    }

    #[cfg(target_os = "macos")]
    pub(super) fn hello(cp: &FakeCp) -> Value {
        cp.log.lock().unwrap().last_hello.clone().unwrap()
    }

    #[cfg(target_os = "macos")]
    pub(super) fn last_capabilities(cp: &FakeCp) -> Option<Value> {
        cp.log.lock().unwrap().capabilities.last().cloned()
    }

    #[cfg(target_os = "macos")]
    pub(super) fn on_openai(state: &str, models: &[&str]) -> Value {
        json!([{"provider": "openai", "state": state, "models": models}])
    }

    #[cfg(target_os = "macos")]
    pub(super) fn each_openai_harness(offer: Value) -> Vec<(String, Value)> {
        vec![("claude-code".into(), Value::Null), ("codex".into(), offer.clone()), ("dsh".into(), offer.clone()), ("pi".into(), offer)]
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn the_chatgpt_offer_appears_on_codex_pi_and_dsh_with_the_same_models() {
        let r = LoginsRig::new("l-offers-same", Host::Sandboxed).await;
        r.fake.script(|s| s.models = listed(&["gpt-5.5", "gpt-5.6-luna"]));
        assert_eq!(r.sign_in().await, Ok(()));
        let (cp, _link) = link(&r, every_harness()).await;
        assert_eq!(hello(&cp)["capabilities"]["features"], json!(["capabilities", "logins"]));
        assert_eq!(offered(&hello(&cp)), each_openai_harness(on_openai("signed_in", &["gpt-5.5", "gpt-5.6-luna"])), "the hidden model is not offered");

        let installed = vec![harness("claude-code", "ready"), harness("codex", "broken"), harness("dsh", "ready"), harness("pi", "not_installed")];
        let (cp, _link) = link(&r, installed).await;
        let offer = on_openai("signed_in", &["gpt-5.5", "gpt-5.6-luna"]);
        assert_eq!(offered(&hello(&cp)), [("claude-code".into(), Value::Null), ("codex".into(), offer.clone()), ("dsh".into(), offer), ("pi".into(), Value::Null)], "only an installed harness carries it");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn zero_models_offers_unavailable() {
        let r = LoginsRig::new("l-offers-zero", Host::Sandboxed).await;
        r.fake.script(|s| s.models = listed(&[]));
        assert_eq!(r.sign_in().await, Ok(()));
        assert_eq!(r.logins.state(Openai), LoginState::Unavailable);
        let (cp, _link) = link(&r, every_harness()).await;
        assert_eq!(offered(&hello(&cp)), each_openai_harness(on_openai("unavailable", &[])));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_change_reaches_a_capabilities_frame() {
        let r = LoginsRig::new("l-offers-change", Host::Sandboxed).await;
        let (cp, _link) = link(&r, every_harness()).await;
        assert_eq!(offered(&hello(&cp)), each_openai_harness(on_openai("signed_out", &[])));
        assert_eq!(r.sign_in().await, Ok(()));
        until("a capabilities frame", Duration::from_secs(10), || last_capabilities(&cp).is_some()).await;
        assert_eq!(offered(&last_capabilities(&cp).unwrap()), each_openai_harness(on_openai("signed_in", &["gpt-5.5"])));

        r.logins.set_off(vec![Openai]);
        until("the offers dropped", Duration::from_secs(10), || cp.log.lock().unwrap().capabilities.len() == 2).await;
        assert_eq!(offered(&last_capabilities(&cp).unwrap()), each_openai_harness(Value::Null), "LoginsOff drops the offers");
        assert_eq!(cp.log.lock().unwrap().hellos, 1, "every change went out on the same link");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn hello_is_sent_before_the_first_models_fetch_and_a_capabilities_frame_follows_it() {
        let mut r = LoginsRig::new("l-offers-hello", Host::Sandboxed).await;
        assert_eq!(r.sign_in().await, Ok(()));
        r.restart().await;
        let fetched = r.fake.seen("/v1/models").len();
        let refreshed = r.fake.refreshes().len();
        let gate = std::sync::Arc::new(tokio::sync::Semaphore::new(0));
        r.fake.script(|s| s.refresh.push_back(RefreshAnswer::Hold(gate.clone())));
        let (cp, _link) = link(&r, every_harness()).await;
        assert_eq!(offered(&hello(&cp)), each_openai_harness(on_openai("unavailable", &[])), "from the state held at start");
        until("the hello's fetch reaches the token endpoint", Duration::from_secs(10), || r.fake.refreshes().len() == refreshed + 1).await;
        assert_eq!(r.fake.seen("/v1/models").len(), fetched, "no models fetch had answered when hello went out");
        gate.add_permits(1);
        until("a capabilities frame", Duration::from_secs(10), || last_capabilities(&cp).is_some()).await;
        assert_eq!(offered(&last_capabilities(&cp).unwrap()), each_openai_harness(on_openai("signed_in", &["gpt-5.5"])));
        assert_eq!(r.fake.seen("/v1/models").len(), fetched + 1);
    }

    /// When each `/v1/models` request reached the fake after `t0`, polled every 20 ms.
    #[cfg(target_os = "macos")]
    async fn models_times(r: &LoginsRig, t0: Instant, n: usize, limit: Duration) -> Vec<Duration> {
        let mut times = vec![];
        let mut seen = r.fake.seen("/v1/models").len();
        while times.len() < n {
            assert!(t0.elapsed() < limit, "only {} rechecks by {limit:?}", times.len());
            tokio::time::sleep(Duration::from_millis(20)).await;
            let now = r.fake.seen("/v1/models").len();
            times.extend(std::iter::repeat_n(t0.elapsed(), now - seen));
            seen = now;
        }
        times
    }

    #[cfg(target_os = "macos")]
    fn quick(c: &mut alethio_node::gateway::plan::PlanConfig) {
        (c.unavailable_recheck_s, c.unavailable_recheck_max_s) = (1, 2);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn an_unavailable_chatgpt_offer_is_rechecked_on_the_timer_with_backoff_and_a_locked_or_stopped_one_is_not() {
        let r = LoginsRig::with("l-offers-recheck", Host::Sandboxed, config(quick)).await;
        assert_eq!(r.sign_in().await, Ok(()));
        r.fake.script(|s| s.api.extend(std::iter::repeat_n(ApiAnswer::Status(503, json!({})), 4)));
        assert!(r.broker.refresh_models().await.is_err());
        let t0 = Instant::now();
        assert_eq!((r.logins.state(Openai), r.broker.detail()), (LoginState::Unavailable, None), "the models fetch failed");
        let times = models_times(&r, t0, 4, Duration::from_secs(15)).await;
        let gaps: Vec<u64> = [times[0], times[1] - times[0], times[2] - times[1], times[3] - times[2]].iter().map(|d| (d.as_millis() as u64 + 500) / 1000).collect();
        assert_eq!(gaps, [1, 2, 2, 2], "every 1 s, doubling to the 2 s cap: {times:?}");
        until("signed in again", Duration::from_secs(5), || r.logins.state(Openai) == LoginState::SignedIn).await;
        let after = r.fake.all_seen().len();
        tokio::time::sleep(Duration::from_millis(2500)).await;
        assert_eq!(r.fake.all_seen().len(), after, "a signed-in offer is not rechecked");

        let mut r = LoginsRig::with(
            "l-offers-locked",
            Host::Sandboxed,
            config(|c| {
                quick(c);
                c.refresh_token_storage = alethio_node::logins::chatgpt::StorageKind::Wrapped;
            }),
        )
        .await;
        assert_eq!(r.sign_in().await, Ok(()));
        *r.keys.answer.lock().unwrap() = Some(alethio_node::logins::chatgpt::KeyError::Locked);
        r.restart().await;
        assert_eq!((r.logins.state(Openai), r.broker.detail()), (LoginState::Unavailable, Some(LoginDetail::Locked)));
        let before = r.fake.all_seen().len();
        tokio::time::sleep(Duration::from_millis(2500)).await;
        assert_eq!((r.fake.all_seen().len(), r.broker.detail()), (before, Some(LoginDetail::Locked)), "a locked key waits for a Check");

        let mut r = LoginsRig::with("l-offers-stopped", Host::Sandboxed, config(quick)).await;
        assert_eq!(r.sign_in().await, Ok(()));
        login_exec(&r.data, "UPDATE chatgpt_login SET status = 'refresh_stopped'");
        r.restart().await;
        assert_eq!((r.logins.state(Openai), r.broker.detail()), (LoginState::Unavailable, Some(LoginDetail::RefreshStopped)));
        let before = r.fake.all_seen().len();
        tokio::time::sleep(Duration::from_millis(2500)).await;
        assert_eq!((r.fake.all_seen().len(), r.broker.detail()), (before, Some(LoginDetail::RefreshStopped)), "a stopped refresh waits for a Check");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread")]
    async fn logins_off_keeps_a_stored_grant_and_sign_out_stays_offered() {
        let mut r = LoginsRig::new("l-offers-off-grant", Host::Sandboxed).await;
        assert_eq!(r.sign_in().await, Ok(()));
        r.logins.set_off(vec![Openai]);
        let status = |r: &LoginsRig| serde_json::to_value(r.logins.status()).unwrap();
        let s = status(&r);
        assert_eq!((&s["storage"], &s["logins"][0]["off"], &s["logins"][0]["sign_out_offered"], &s["any_on"]), (&json!("plain"), &json!(true), &json!(true), &json!(true)));
        assert_eq!(r.logins.offers(), vec![], "no offer while off");
        assert!(r.fake.seen("/oauth/revoke").is_empty(), "nothing was signed out");
        r.restart().await;
        let s = status(&r);
        assert_eq!((&s["storage"], &s["logins"][0]["off"], &s["logins"][0]["sign_out_offered"]), (&json!("plain"), &json!(true), &json!(true)), "after a restart too");
        assert_eq!(r.logins.chatgpt_sign_out(SignOutOpts::default()).await, Ok(()), "Sign out still works while off");
        assert_eq!(r.broker.grant(), GrantPresence::None);
    }
}

/// The refusals and stops that need the real supervisor (§1.6, unit L1b): S2b's `Supervisor`
/// over the real `Logins`, broker and sandbox, against the fake OAuth.
#[cfg(target_os = "macos")]
mod stops {
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex, Weak};

    use alethio_node::auth::{LiveLogins, Resolved};
    use alethio_node::gateway::PlanDeps;
    use alethio_node::launch::HarnessPaths;
    use alethio_node::logins::LoginSessions;
    use alethio_node::logins::chatgpt::PlanModel;
    use alethio_node::outbox::Store;
    use alethio_node::process::sandbox::LaunchGate;
    use alethio_node::supervisor::{Config, Confine, Local, LoginGate, Policy, Start, Supervisor, TurnReport};
    use alethio_node::tokens::{TokenRoute, TokenState};
    use alethio_protocol::{
        AgentName, AgentSetup, ApprovalFloor, EventBody, HarnessId, Job, JobResult, LoginProvider, ModelSource, NodeId, RegistrySnapshot, RepoRef, SessionId, SessionLimits,
        StatusChange, StatusState,
    };
    use common::fake_oauth::{ApiAnswer, RefreshAnswer};
    use futures::future::BoxFuture;
    use serde_json::json;

    use super::*;

    const CODEX: &str = "codex";

    /// The real `Logins` as the supervisor's gate. A `test-panic` launch is checked as the next
    /// harness in `next` (Codex when it is empty): Codex's, Pi's and dsh's plan profiles land in
    /// S2d, and `test-panic` is the one profile that launches on a login before them.
    struct AsPair {
        logins: Arc<alethio_node::logins::Logins>,
        next: Mutex<VecDeque<&'static str>>,
        checked: Mutex<Vec<(String, Result<Resolved, LoginRefusal>)>>,
    }

    impl LaunchGate for AsPair {
        fn decide<'a>(&'a self, register: Box<dyn FnOnce(bool) + Send + 'a>) -> BoxFuture<'a, bool> {
            self.logins.decide(register)
        }
    }

    impl LoginGate for AsPair {
        fn check(&self, start: &Start, models: &[PlanModel], live: &LiveLogins) -> Result<Resolved, LoginRefusal> {
            let mut start = start.clone();
            if start.harness.as_str() == "test-panic" {
                start.harness = HarnessId::parse(self.next.lock().unwrap().pop_front().unwrap_or(CODEX)).unwrap();
            }
            let r = LoginGate::check(&*self.logins, &start, models, live);
            self.checked.lock().unwrap().push((start.harness.to_string(), r));
            r
        }

        fn models(&self, p: LoginProvider) -> Vec<PlanModel> {
            LoginGate::models(&*self.logins, p)
        }
    }

    struct Node {
        rig: LoginsRig,
        sup: Arc<Supervisor>,
        store: Arc<Store>,
        node: NodeId,
        root: PathBuf,
        gate: Arc<AsPair>,
        local: Local,
    }

    impl Node {
        async fn new(name: &str) -> Node {
            let rig = LoginsRig::unattached(name).await;
            let root = rig.data.parent().unwrap().to_path_buf();
            let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
            let store = Arc::new(Store::open(&rig.node_db(), node.clone()).unwrap());
            let paths = HarnessPaths { node_bin: common::node_bin(), harness_dir: common::fake_harness_dir(&root), claude_bin: "/bin/false".into() };
            let local = common::local(&root, &store).await;
            let cfg = Config { data_dir: rig.data.clone(), work_root: root.join("work"), paths, policy: Policy::AskUser, local: local.clone() };
            let sup = Supervisor::new(store.clone(), cfg);
            local.gateway.set_plan(PlanDeps { broker: rig.broker.clone(), plan: rig.cfg, turns: sup.clone() });
            let sessions: Weak<dyn LoginSessions> = Arc::downgrade(&sup) as _;
            rig.logins.attach(sessions);
            let gate = Arc::new(AsPair { logins: rig.logins.clone(), next: Mutex::default(), checked: Mutex::default() });
            sup.set_confine(Confine { logins: gate.clone(), sandbox: Ok(rig.sandbox.clone().unwrap()), no_sandbox: false, env_capture: Some(root.join("env")) });
            Node { rig, sup, store, node, root, gate, local }
        }

        fn scratch(&self) -> RepoRef {
            RepoRef::NodeLocal { node: self.node.clone(), name: "scratch".into() }
        }

        fn start(&self, s: Start) -> (SessionId, tokio::task::JoinHandle<TurnReport>) {
            let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
            let h = self.sup.start(session.clone(), s).unwrap().unwrap();
            (session, h)
        }

        /// A plan session that runs turn after turn until a close, as the PWA's are.
        fn plan(&self, prompt: &str) -> (SessionId, tokio::task::JoinHandle<TurnReport>) {
            let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
            let start = Start {
                prompt: prompt.into(),
                harness: HarnessId::parse("test-panic").unwrap(),
                model: "gpt-5.5".into(),
                effort: None,
                repo: self.scratch(),
                registry: RegistrySnapshot::empty(),
                agent: Some(setup(&session)),
                source: ModelSource::Login { provider: Openai },
            };
            let h = self.sup.start(session.clone(), start).unwrap().unwrap();
            (session, h)
        }

        /// A gateway session that waits on its approval.
        fn gateway(&self) -> (SessionId, tokio::task::JoinHandle<TurnReport>) {
            self.start(common::sandboxed::start("create hello.txt", self.scratch()))
        }

        fn statuses(&self, s: &SessionId) -> Vec<StatusChange> {
            self.store.events(s).unwrap().into_iter().filter_map(|e| if let EventBody::Status(st) = e.body { Some(st) } else { None }).collect()
        }

        fn last(&self, s: &SessionId) -> StatusChange {
            self.statuses(s).pop().expect("a status")
        }

        fn ended(&self, s: &SessionId) -> bool {
            self.statuses(s).iter().any(terminal)
        }

        fn waits_on_approval(&self, s: &SessionId) -> bool {
            self.store.events(s).unwrap().iter().any(|e| e.body.type_name() == "approval_request")
        }

        async fn approval(&self, s: &SessionId) {
            until("the session waits on its approval", Duration::from_secs(30), || self.waits_on_approval(s)).await;
        }

        async fn end(&self, s: &SessionId) {
            until("the session ends", Duration::from_secs(30), || self.ended(s)).await;
        }

        async fn close(&self, s: &SessionId) {
            let _ = self.sup.handle_job(s.clone(), Job::Close { reason: alethio_protocol::CloseReason::Done }).await;
            self.end(s).await;
        }

        /// Signs in, then makes the broker's next refresh end the grant: `expired`.
        async fn expire(&self) {
            self.rig.fake.script(|s| {
                s.api.push_back(ApiAnswer::Status(401, json!({})));
                s.refresh.push_back(RefreshAnswer::Status(400, json!({"error": "invalid_grant"})));
            });
            assert!(self.rig.broker.refresh_models().await.is_err());
            assert_eq!(self.rig.logins.state(Openai), LoginState::Expired);
        }

        fn checked(&self) -> Vec<(String, Result<Resolved, LoginRefusal>)> {
            self.gate.checked.lock().unwrap().clone()
        }
    }

    fn setup(root: &SessionId) -> AgentSetup {
        AgentSetup {
            required_api_lease: None,
            root: root.clone(),
            depth: 0,
            parent: None,
            name: AgentName::parse("root").unwrap(),
            profile: None,
            role: None,
            skills: None,
            brief_md: None,
            checks: vec![],
            limits: SessionLimits::default(),
            floor: ApprovalFloor::Escalation,
            deny: vec![],
            tools: vec![],
        }
    }

    fn terminal(st: &StatusChange) -> bool {
        matches!(st.state, StatusState::Done | StatusState::Failed | StatusState::Cancelled)
    }

    fn failed(login: LoginFailure) -> (StatusState, Option<LoginFailure>) {
        (StatusState::Failed, Some(login))
    }

    fn outcome_of(st: &StatusChange) -> (StatusState, Option<LoginFailure>) {
        (st.state, st.login.clone())
    }

    const OPENAI_PLAN: Resolved = Resolved::Login(Openai);

    #[tokio::test(flavor = "multi_thread")]
    async fn logins_off_stops_live_sessions_on_that_provider_drops_its_offers_and_refuses_its_starts_forbidden_by_policy_and_an_empty_list_restores_the_releases_pairs() {
        let n = Node::new("l-stops-off").await;
        assert_eq!(n.rig.sign_in().await, Ok(()));
        let (a, _) = n.plan("create hello.txt");
        n.approval(&a).await;
        let (g, hg) = n.gateway();
        n.approval(&g).await;
        assert_eq!(n.sup.login_live(Openai), 1);

        n.rig.logins.set_off(vec![Openai]);
        n.end(&a).await;
        assert_eq!(outcome_of(&n.last(&a)), failed(LoginFailure::Off));
        assert!(!n.ended(&g), "the gateway session runs on");
        assert_eq!(n.rig.logins.offers(), vec![], "no offer while off");

        let (b, hb) = n.plan("create hello.txt");
        hb.await.unwrap();
        assert_eq!((n.last(&b).state, n.last(&b).detail.as_deref()), (StatusState::Failed, Some("login_unavailable forbidden_by_policy")));

        n.rig.logins.set_off(vec![]);
        let offer = alethio_protocol::LoginOffer { provider: Openai, state: LoginState::SignedIn, models: vec!["gpt-5.5".into()] };
        assert_eq!(n.rig.logins.offers(), vec![offer], "the release's pairs are back");
        let (c, _) = n.plan("create hello.txt");
        n.approval(&c).await;
        assert_eq!(n.sup.login_live(Openai), 1);
        let checks: Vec<Result<Resolved, LoginRefusal>> = n.checked().into_iter().map(|(_, r)| r).collect();
        assert_eq!(checks, [Ok(OPENAI_PLAN), Ok(Resolved::Gateway), Err(LoginRefusal::ForbiddenByPolicy), Ok(OPENAI_PLAN)]);
        n.close(&c).await;
        n.sup.handle_job(g.clone(), Job::Cancel).await;
        hg.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sign_in_is_refused_after_a_failed_self_test_and_while_an_unsandboxed_session_is_live() {
        let n = Node::new("l-stops-refused").await;
        let (u, hu) = n.gateway();
        n.approval(&u).await;
        assert_eq!(n.sup.unsandboxed_live(), 1, "launched before any login was on");
        assert_eq!(n.rig.steps().await.err(), Some(LoginRefusal::UnsandboxedSessionsLive));
        n.sup.handle_job(u.clone(), Job::Cancel).await;
        hu.await.unwrap();
        assert_eq!(n.sup.unsandboxed_live(), 0);

        let (mut steps, _) = n.rig.begin().await;
        n.rig.sandbox_works(false);
        let (s, hs) = n.gateway();
        hs.await.unwrap();
        assert_eq!(outcome_of(&n.last(&s)), failed(LoginFailure::SandboxFailed), "the launch's self-test failed");
        assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Refused(LoginRefusal::SandboxFailed), false)), "and ended the waiting attempt");
        drop(steps);
        assert_eq!(n.rig.steps().await.err(), Some(LoginRefusal::SandboxFailed));
        assert!(n.rig.fake.seen("/oauth/token").is_empty(), "nothing was exchanged");

        n.rig.sandbox_works(true);
        assert_eq!(n.rig.logins.check(Openai).await, LoginState::SignedOut);
        assert_eq!(n.rig.sign_in().await, Ok(()), "a passing Check lifts the refusal");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sign_out_stops_plan_sessions_on_every_harness() {
        let n = Node::new("l-stops-signout").await;
        assert_eq!(n.rig.sign_in().await, Ok(()));
        n.gate.next.lock().unwrap().extend(["codex", "pi", "dsh"]);
        let mut plans = vec![];
        for _ in 0..3 {
            let (s, _) = n.plan("create hello.txt");
            n.approval(&s).await;
            plans.push(s);
        }
        let (g, hg) = n.gateway();
        n.approval(&g).await;
        let harnesses: Vec<(String, Result<Resolved, LoginRefusal>)> = n.checked();
        assert_eq!(harnesses[..3], [("codex".into(), Ok(OPENAI_PLAN)), ("pi".into(), Ok(OPENAI_PLAN)), ("dsh".into(), Ok(OPENAI_PLAN))]);
        assert_eq!(n.sup.login_live(Openai), 3);

        assert_eq!(n.rig.logins.chatgpt_sign_out(SignOutOpts::default()).await, Ok(()));
        for s in &plans {
            n.end(s).await;
            assert_eq!(outcome_of(&n.last(s)), failed(LoginFailure::SignedOut), "{s}");
        }
        assert!(!n.ended(&g), "the gateway session runs on");
        until("no plan session is live", Duration::from_secs(10), || n.sup.login_live(Openai) == 0).await;
        n.sup.handle_job(g.clone(), Job::Cancel).await;
        hg.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_edge_from_signed_in_to_expired_or_not_eligible_stops_every_plan_session_with_that_reason() {
        for (name, why) in [("l-stops-expired", LoginFailure::Expired), ("l-stops-noteligible", LoginFailure::NotEligible)] {
            let n = Node::new(name).await;
            assert_eq!(n.rig.sign_in().await, Ok(()));
            n.gate.next.lock().unwrap().extend(["codex", "pi"]);
            let (a, _) = n.plan("create hello.txt");
            n.approval(&a).await;
            let (b, _) = n.plan("noperm idle");
            until("the second plan session idles between turns", Duration::from_secs(30), || n.statuses(&b).iter().any(|st| st.state == StatusState::Idle)).await;
            let (g, hg) = n.gateway();
            n.approval(&g).await;

            match why {
                LoginFailure::Expired => n.expire().await,
                _ => {
                    n.rig.fake.script(|s| s.api.push_back(ApiAnswer::Status(403, json!({"error": {"code": "subscription_sharing_user_not_eligible"}}))));
                    assert!(n.rig.broker.refresh_models().await.is_err());
                    assert_eq!(n.rig.logins.state(Openai), LoginState::NotEligible);
                }
            }
            for s in [&a, &b] {
                n.end(s).await;
                assert_eq!(outcome_of(&n.last(s)), failed(why.clone()), "{name}: {s}, the idle one included");
            }
            assert!(!n.ended(&g), "{name}: the gateway session runs on");
            n.sup.handle_job(g.clone(), Job::Cancel).await;
            hg.await.unwrap();
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_session_launched_after_an_expiry_is_sandboxed_and_the_next_sign_in_is_not_refused_unsandboxed_sessions_live() {
        let n = Node::new("l-stops-after-expiry").await;
        assert_eq!(n.rig.sign_in().await, Ok(()));
        n.expire().await;
        assert!(n.rig.logins.any_on(), "an expired grant keeps every launch under the profile");
        let (g, hg) = n.gateway();
        n.approval(&g).await;
        assert_eq!(n.sup.unsandboxed_live(), 0, "sandboxed");
        assert_eq!(n.rig.sign_in().await, Ok(()), "not refused unsandboxed_sessions_live");
        assert_eq!(n.rig.logins.state(Openai), LoginState::SignedIn);
        n.sup.handle_job(g.clone(), Job::Cancel).await;
        hg.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_launch_racing_a_sign_out_in_a_forced_interleaving_is_stopped_by_it_or_sees_signed_out() {
        let n = Node::new("l-stops-race-a").await;
        assert_eq!(n.rig.sign_in().await, Ok(()));
        let held = n.rig.logins.launch_gate().await;
        let (p, _) = n.plan("create hello.txt");
        tokio::time::sleep(Duration::from_millis(300)).await;
        let logins = n.rig.logins.clone();
        let out = tokio::spawn(async move { logins.chatgpt_sign_out(SignOutOpts::default()).await });
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(n.rig.logins.state(Openai), LoginState::SignedIn, "both wait on the gate, the launch first");
        drop(held);
        assert_eq!(out.await.unwrap(), Ok(()));
        n.end(&p).await;
        assert_eq!(n.checked(), [(CODEX.to_string(), Ok(OPENAI_PLAN))], "the launch registered before the flip");
        assert_eq!(outcome_of(&n.last(&p)), failed(LoginFailure::SignedOut), "and the sign-out stopped it");

        let n = Node::new("l-stops-race-b").await;
        assert_eq!(n.rig.sign_in().await, Ok(()));
        let held = n.rig.logins.launch_gate().await;
        let logins = n.rig.logins.clone();
        let out = tokio::spawn(async move { logins.chatgpt_sign_out(SignOutOpts::default()).await });
        tokio::time::sleep(Duration::from_millis(300)).await;
        let (p, hp) = n.plan("create hello.txt");
        tokio::time::sleep(Duration::from_millis(300)).await;
        drop(held);
        assert_eq!(out.await.unwrap(), Ok(()));
        hp.await.unwrap();
        assert_eq!(n.checked(), [(CODEX.to_string(), Err(LoginRefusal::SignedOut))], "the flip came first: the launch saw signed_out");
        assert_eq!((n.last(&p).state, n.last(&p).detail.as_deref()), (StatusState::Failed, Some("login_unavailable signed_out")));
        assert_eq!(n.sup.login_live(Openai), 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn stop_unsandboxed_stops_only_the_unsandboxed_sessions() {
        let n = Node::new("l-stops-unsandboxed").await;
        let (mut steps, _) = n.rig.begin().await;
        let (sandboxed, hs) = n.gateway();
        n.approval(&sandboxed).await;
        n.rig.logins.chatgpt_cancel().await;
        assert_eq!(outcome(next(&mut steps).await), Err((SignInError::Cancelled, false)));
        drop(steps);
        let mut unsandboxed = vec![];
        for _ in 0..2 {
            let (u, _) = n.gateway();
            n.approval(&u).await;
            unsandboxed.push(u);
        }
        assert_eq!(n.sup.unsandboxed_live(), 2, "launched while no login was on");
        assert_eq!(n.rig.steps().await.err(), Some(LoginRefusal::UnsandboxedSessionsLive));

        let _node = in_process(&n.rig).await;
        let (ok, stdout, stderr) = cli(&n.rig.data, &["logins", "stop-unsandboxed"], &[]).await;
        assert!(ok, "{stderr}");
        assert_eq!(stdout, r#"{"stopped":2}"#);
        for u in &unsandboxed {
            n.end(u).await;
            assert_eq!(n.last(u).state, StatusState::Cancelled, "{u}");
        }
        assert!(!n.ended(&sandboxed), "the sandboxed session runs on");
        assert_eq!(n.sup.unsandboxed_live(), 0);
        assert_eq!(n.rig.sign_in().await, Ok(()), "the sign-in is no longer blocked");
        n.sup.handle_job(sandboxed.clone(), Job::Cancel).await;
        hs.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_rate_limit_ends_the_turn_and_not_the_session() {
        let n = Node::new("l-stops-rate-limit").await;
        assert_eq!(n.rig.sign_in().await, Ok(()));
        let (t, _) = n.plan("create hello.txt");
        n.approval(&t).await;
        let env = std::fs::read(n.root.join("env").join(format!("{}.env", &t.as_str()["session:".len()..]))).unwrap();
        let token = env
            .split(|b| *b == 0)
            .filter_map(|kv| String::from_utf8_lossy(kv).split_once('=').map(|(_, v)| v.to_string()))
            .find(|v| matches!(n.local.tokens.lookup(v), Some(TokenState::Live(g)) if g.route == TokenRoute::Plan))
            .expect("the session's plan token");

        n.rig.fake.script(|s| s.api.push_back(ApiAnswer::Status(429, json!({"error": {"message": "m", "type": "invalid_request_error", "code": "subscription_sharing_usage_limit_exceeded"}}))));
        let body = json!({"model": "gpt-5.5", "stream": true, "input": [{"type": "message", "role": "user", "content": "hi"}]});
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let resp = client.post(format!("{}/openai/v1/responses", n.local.url)).bearer_auth(&token).json(&body).send().await.unwrap();
        assert_eq!(resp.status().as_u16(), 429);
        until("turn 1 ends", Duration::from_secs(30), || n.statuses(&t).iter().any(|st| st.state == StatusState::Idle && st.turn == Some(1))).await;
        let ended = n.statuses(&t).into_iter().find(|st| st.state == StatusState::Idle && st.turn == Some(1)).unwrap();
        assert_eq!(ended.login, Some(LoginFailure::RateLimited { until: None }), "the turn failed rate_limited");
        assert!(!n.ended(&t), "the session stays open");

        assert_eq!(n.sup.handle_job(t.clone(), Job::Prompt { text: "noperm next".into(), turn: 2 }).await, JobResult::Ok);
        until("turn 2 ends", Duration::from_secs(30), || n.statuses(&t).iter().any(|st| st.state == StatusState::Idle && st.turn == Some(2))).await;
        let next = n.statuses(&t).into_iter().find(|st| st.state == StatusState::Idle && st.turn == Some(2)).unwrap();
        assert_eq!((next.stop_reason.as_deref(), next.login), (Some("end_turn"), None), "the next turn runs as usual");
        n.close(&t).await;
    }
}
