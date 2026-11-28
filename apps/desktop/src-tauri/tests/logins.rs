//! The setup window's logins against the fake `alethio-node`'s `logins` commands.

mod common;

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use alethio_desktop::app::App;
use alethio_desktop::logins::{Link, SignInReply};
use alethio_protocol::{ChatgptSignInRequest, ChatgptSignOutRequest, HarnessInfo, LoginAction, LoginDetail, LoginProvider, LoginState, ProductInfo, SetLoginOutcome, SignIn};
use common::*;

const URL: &str = "https://auth.openai.com/oauth/authorize?client_id=app_test&state=s3cr3t-state&code_challenge=abc";
const STATUS: &str = r#"{"storage":"keychain","any_on":true,"logins":[{"provider":"openai","state":"signed_in","off":false,"sign_out_offered":true,"unsandboxed_live":0}]}"#;
const CONSENT: ChatgptSignInRequest = ChatgptSignInRequest { consent_background_use: true };

fn product() -> ProductInfo {
    ProductInfo { name: "n".into(), identifier: "i".into(), version: "0".into() }
}

fn harness(id: &str, state: &str) -> HarnessInfo {
    serde_json::from_value(serde_json::json!({
        "id": id, "version": "1", "adapter_version": "1", "models": [], "efforts": [], "state": state, "detail": null,
        "approval_model": "per_tool", "auth": "gateway_api_key"
    }))
    .unwrap()
}

fn argv(f: &Fixture) -> Vec<String> {
    std::fs::read_to_string(f.fake("logins-argv")).unwrap_or_default().lines().map(str::to_string).collect()
}

fn with_opener(app: &App) -> Arc<Mutex<Vec<String>>> {
    let opened = Arc::new(Mutex::new(Vec::new()));
    let o = opened.clone();
    app.logins().set_opener(Box::new(move |u| {
        o.lock().unwrap().push(u.to_string());
        Ok(())
    }));
    opened
}

fn files_under(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        if p.is_dir() {
            files_under(&p, out)
        } else {
            out.push(p)
        }
    }
}

fn fixture() -> Fixture {
    let f = Fixture::new();
    std::fs::write(f.fake("logins-status"), STATUS).unwrap();
    std::fs::write(f.fake("sign-in-url"), URL).unwrap();
    f
}

fn sign_in_in_background(app: &Arc<App>) -> std::thread::JoinHandle<SignInReply> {
    let app = app.clone();
    std::thread::spawn(move || app.logins().sign_in(&CONSENT))
}

#[test]
fn sign_in_opens_the_url_from_the_nodes_json_lines_in_the_browser() {
    let f = fixture();
    std::fs::write(f.fake("sign-in-end"), "{\"step\":\"done\"}\n").unwrap();
    let app = f.app();
    let opened = with_opener(&app);
    let h = sign_in_in_background(&app);
    wait_for("the browser to open", Duration::from_secs(5), || !opened.lock().unwrap().is_empty());
    assert_eq!(*opened.lock().unwrap(), [URL]);
    let waiting = app.desktop_status(product()).logins;
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].sign_in, SignIn::Browser { url: URL.into() }, "the row holds the URL for Open again");
    app.logins().open_link(Link::SignIn).unwrap();
    assert_eq!(opened.lock().unwrap().len(), 2, "Open again opens the same URL");
    std::fs::write(f.fake("sign-in-release"), "").unwrap();
    assert_eq!(h.join().unwrap(), SignInReply::Done);
    assert_eq!(argv(&f).iter().find(|l| l.contains("sign-in")).unwrap(), &format!("chatgpt sign-in --consent-background-use --data {}", app.dirs.node.display()));
    assert_eq!(app.desktop_status(product()).logins[0].sign_in, SignIn::Idle, "the URL leaves with the attempt");
}

#[test]
fn the_url_is_never_in_run_state_json() {
    let f = fixture();
    std::fs::write(f.fake("sign-in-end"), "{\"step\":\"done\"}\n").unwrap();
    let app = f.app();
    app.boot(&Recorder::default()).unwrap();
    wait_for("both sidecars", Duration::from_secs(10), || both_healthy(&app));
    let opened = with_opener(&app);
    let h = sign_in_in_background(&app);
    wait_for("the browser to open", Duration::from_secs(5), || !opened.lock().unwrap().is_empty());
    let status = app.desktop_status(product());
    assert!(matches!(&status.logins[0].sign_in, SignIn::Browser { url } if url == URL));
    app.status.write_now();
    let waiting = std::fs::read_to_string(app.dirs.state_file()).unwrap();
    assert!(!waiting.contains("auth.openai.com") && !waiting.contains("s3cr3t-state") && !waiting.contains("logins"), "{waiting}");
    std::fs::write(f.fake("sign-in-release"), "").unwrap();
    assert_eq!(h.join().unwrap(), SignInReply::Done);
    app.status.write_now();
    let mut files = Vec::new();
    files_under(&app.dirs.root, &mut files);
    assert!(files.iter().any(|p| p.ends_with("run/state.json")), "{files:?}");
    for p in files {
        let text = String::from_utf8_lossy(&std::fs::read(&p).unwrap()).into_owned();
        assert!(!text.contains("s3cr3t-state"), "the sign-in URL reached {}", p.display());
    }
    quit_and_check(&app);
}

#[test]
fn an_address_off_auth_openai_com_is_never_opened_and_cancels_the_attempt() {
    let f = fixture();
    std::fs::write(f.fake("sign-in-url"), "https://evil.example/https://auth.openai.com/").unwrap();
    std::fs::write(f.fake("sign-in-end"), "").unwrap();
    let app = f.app();
    let opened = with_opener(&app);
    let reply = app.logins().sign_in(&CONSENT);
    assert_eq!(reply, SignInReply::Failed { why: "unexpected_address".into(), revoke_failed: false });
    assert!(opened.lock().unwrap().is_empty());
    assert!(argv(&f).iter().any(|l| l.starts_with("chatgpt cancel ")), "{:?}", argv(&f));
    assert!(app.logins().open_link(Link::SignIn).is_err(), "no sign-in is waiting");
}

#[test]
fn sign_in_without_consent_does_not_start_the_node() {
    let f = fixture();
    let app = f.app();
    let reply = app.logins().sign_in(&ChatgptSignInRequest { consent_background_use: false });
    assert_eq!(reply, SignInReply::Refused { why: "consent_required".into() });
    assert!(argv(&f).is_empty());
}

#[test]
fn a_refusal_a_failure_and_a_node_that_is_down_each_reach_the_window() {
    let f = fixture();
    let app = f.app();
    with_opener(&app);
    std::fs::write(f.fake("sign-in-refused"), "{\"refused\":\"unsandboxed_sessions_live\"}\n").unwrap();
    assert_eq!(app.logins().sign_in(&CONSENT), SignInReply::Refused { why: "unsandboxed_sessions_live".into() });
    std::fs::remove_file(f.fake("sign-in-refused")).unwrap();
    std::fs::write(f.fake("sign-in-release"), "").unwrap();
    for (line, want) in [
        ("{\"step\":\"failed\",\"why\":\"port_busy\",\"revoke_failed\":false}", SignInReply::Failed { why: "port_busy".into(), revoke_failed: false }),
        ("{\"step\":\"failed\",\"why\":\"other_account\",\"revoke_failed\":true}", SignInReply::Failed { why: "other_account".into(), revoke_failed: true }),
        (
            "{\"step\":\"failed\",\"why\":{\"exchange\":{\"code\":\"invalid_client\"}},\"revoke_failed\":false}",
            SignInReply::Failed { why: "exchange:invalid_client".into(), revoke_failed: false },
        ),
    ] {
        std::fs::write(f.fake("sign-in-end"), format!("{line}\n")).unwrap();
        assert_eq!(app.logins().sign_in(&CONSENT), want);
    }
    std::fs::write(f.fake("node-down"), "").unwrap();
    assert_eq!(app.logins().sign_in(&CONSENT), SignInReply::NodeNotRunning);
}

#[test]
fn cancel_runs_logins_chatgpt_cancel() {
    let f = fixture();
    let app = f.app();
    app.logins().cancel().unwrap();
    assert_eq!(argv(&f), [format!("chatgpt cancel --data {}", app.dirs.node.display())]);
}

#[test]
fn stop_them_runs_logins_stop_unsandboxed() {
    let f = fixture();
    let app = f.app();
    assert_eq!(app.logins().stop_unsandboxed(), Ok(()));
    assert_eq!(argv(&f), [format!("stop-unsandboxed --data {}", app.dirs.node.display())]);
    std::fs::write(f.fake("node-down"), "").unwrap();
    assert_eq!(app.logins().stop_unsandboxed(), Err("the node is not running".to_string()));
}

#[test]
fn sign_out_runs_logins_chatgpt_sign_out_with_the_flags_it_was_given() {
    let f = fixture();
    let app = f.app();
    let out = app.logins().sign_out(&ChatgptSignOutRequest { forget_registration: true, without_revoking: true }).unwrap();
    assert_eq!(out, SetLoginOutcome::Ok { revoke_failed: false });
    let data = app.dirs.node.display();
    assert_eq!(argv(&f), [format!("chatgpt sign-out --forget-registration --without-revoking --data {data}")]);
    std::fs::write(f.fake("sign-out-outcome"), "{\"kind\":\"refused\",\"why\":\"locked\"}\n").unwrap();
    let refused = app.logins().sign_out(&ChatgptSignOutRequest { forget_registration: false, without_revoking: false }).unwrap();
    assert_eq!(serde_json::to_value(&refused).unwrap(), serde_json::json!({"kind":"refused","why":"locked"}));
}

#[test]
fn sign_out_with_the_node_down_runs_offline() {
    let f = fixture();
    std::fs::write(f.fake("node-down"), "").unwrap();
    std::fs::write(f.fake("sign-out-outcome"), "{\"kind\":\"ok\",\"revoke_failed\":true}\n").unwrap();
    let app = f.app();
    let out = app.logins().sign_out(&ChatgptSignOutRequest { forget_registration: false, without_revoking: false }).unwrap();
    assert_eq!(out, SetLoginOutcome::Ok { revoke_failed: true });
    let data = app.dirs.node.display();
    assert_eq!(argv(&f), [format!("chatgpt sign-out --data {data}"), format!("chatgpt sign-out --offline --data {data}")]);
}

#[test]
fn set_login_check_and_sign_out_go_through_the_same_commands() {
    let f = fixture();
    let app = f.app();
    assert_eq!(app.logins().set_login(LoginProvider::Openai, LoginAction::Check).unwrap(), SetLoginOutcome::Ok { revoke_failed: false });
    app.logins().set_login(LoginProvider::Openai, LoginAction::SignOut).unwrap();
    let data = app.dirs.node.display();
    assert_eq!(argv(&f), [format!("check chatgpt --data {data}"), format!("chatgpt sign-out --data {data}")]);
    std::fs::write(f.fake("node-down"), "").unwrap();
    assert!(app.logins().check().is_err());
    assert!(app.logins().cancel().is_err());
}

#[test]
fn login_views_reach_desktop_status() {
    let f = fixture();
    std::fs::write(
        f.fake("logins-status"),
        r#"{"storage":"keychain","any_on":false,"logins":[{"provider":"openai","state":"unavailable","off":false,"detail":"locked","sign_out_offered":true,"unsandboxed_live":2}]}"#,
    )
    .unwrap();
    let app = f.app();
    app.status.update(|s| s.harnesses = vec![harness("codex", "ready"), harness("pi", "not_installed"), harness("dsh", "broken"), harness("claude-code", "ready")]);
    let l = app.desktop_status(product()).logins;
    assert_eq!(l.len(), 1);
    assert_eq!((l[0].provider, l[0].state, l[0].detail, l[0].sign_out_offered, l[0].unsandboxed_live), (LoginProvider::Openai, LoginState::Unavailable, Some(LoginDetail::Locked), true, 2));
    assert_eq!(l[0].used_by.iter().map(|h| h.as_str()).collect::<Vec<_>>(), ["codex", "dsh"], "the policy's harnesses that are installed");
    assert_eq!(l[0].sign_in, SignIn::Idle);
    std::fs::write(f.fake("node-down"), "").unwrap();
    std::thread::sleep(Duration::from_millis(3200));
    assert_eq!(app.desktop_status(product()).logins.len(), 1, "a node that is down keeps the last known row, so sign-out stays reachable");
}

#[test]
fn manage_opens_the_manage_url_and_nothing_else() {
    let f = fixture();
    let app = f.app();
    let opened = with_opener(&app);
    app.logins().open_link(Link::Manage).unwrap();
    assert_eq!(*opened.lock().unwrap(), ["https://chatgpt.com/settings/usage"]);
}

#[test]
fn the_labels_the_window_gets_are_the_policys_and_include_the_manage_url() {
    let l = alethio_desktop::logins::labels();
    assert_eq!(l["openai"]["manage_url"], "https://chatgpt.com/settings/usage");
    assert_eq!(l["openai"]["button"], "Continue with ChatGPT");
}

/// docs/CLAUDE-PLAN-LOGIN.md §7.3: the shell only asks the node, which runs the user's `claude`.
#[test]
fn the_claude_login_goes_through_the_nodes_claude_commands_and_opens_no_browser() {
    let f = fixture();
    let app = f.app();
    let opened = with_opener(&app);
    assert_eq!(app.logins().claude_sign_in(), SignInReply::Done, "Terminal opened");
    assert_eq!(app.logins().set_login(LoginProvider::Anthropic, LoginAction::Check).unwrap(), SetLoginOutcome::Ok { revoke_failed: false });
    assert_eq!(app.logins().set_login(LoginProvider::Anthropic, LoginAction::SignOut).unwrap(), SetLoginOutcome::Ok { revoke_failed: false });
    let data = app.dirs.node.display();
    assert_eq!(argv(&f), [format!("claude sign-in --data {data}"), format!("check claude --data {data}"), format!("claude sign-out --data {data}")]);
    assert!(opened.lock().unwrap().is_empty(), "the shell opens no URL for it");
    std::fs::write(f.fake("claude-sign-in-refused"), "{\"refused\":\"no_sandbox\"}\n").unwrap();
    assert_eq!(app.logins().claude_sign_in(), SignInReply::Refused { why: "no_sandbox".into() });
    std::fs::write(f.fake("node-down"), "").unwrap();
    assert_eq!(app.logins().claude_sign_in(), SignInReply::NodeNotRunning);
}

#[test]
fn the_claude_row_lists_only_claude_code() {
    let f = fixture();
    std::fs::write(
        f.fake("logins-status"),
        r#"{"storage":"none","any_on":false,"logins":[{"provider":"openai","state":"signed_out","off":false,"sign_out_offered":false,"unsandboxed_live":0},{"provider":"anthropic","state":"signed_in","off":false,"sign_out_offered":true,"unsandboxed_live":0}]}"#,
    )
    .unwrap();
    let app = f.app();
    app.status.update(|s| s.harnesses = vec![harness("codex", "ready"), harness("pi", "ready"), harness("dsh", "ready"), harness("claude-code", "ready")]);
    let l = app.desktop_status(product()).logins;
    let claude = l.iter().find(|v| v.provider == LoginProvider::Anthropic).expect("a Claude row");
    assert_eq!(claude.used_by.iter().map(|h| h.as_str()).collect::<Vec<_>>(), ["claude-code"]);
    let chatgpt = l.iter().find(|v| v.provider == LoginProvider::Openai).unwrap();
    assert!(!chatgpt.used_by.iter().any(|h| h.as_str() == "claude-code"));
    assert_eq!(alethio_desktop::logins::labels()["anthropic"]["group"], "Your Claude plan");
}

#[test]
fn manage_claude_opens_the_policys_claude_usage_page_and_nothing_else() {
    let f = fixture();
    let app = f.app();
    let opened = with_opener(&app);
    app.logins().open_link(Link::ManageClaude).unwrap();
    assert_eq!(*opened.lock().unwrap(), ["https://claude.ai/settings/usage"]);
    assert!(!alethio_desktop::logins::link_allowed("https://claude.ai/login", alethio_desktop::logins::MANAGE_URL));
}
