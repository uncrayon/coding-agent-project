//! The Claude login (docs/CLAUDE-PLAN-LOGIN.md §7.2, §7.3) against a stub `claude`: Alethio
//! runs only `claude auth status|login|logout`, with the user's home and none of the variables
//! that would point Claude Code elsewhere, and keeps only the state.

use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use alethio_node::logins::claude::ClaudeLogin;
use alethio_protocol::{LoginRefusal, LoginState};

/// A stub `claude` in `dir`: `auth status --json` prints `$HOME/status.json`, `auth logout`
/// writes a signed-out status, and every call appends its args and env to `$HOME/calls.log`.
fn stub(dir: &Path) -> PathBuf {
    let bin = dir.join("claude");
    let script = r#"#!/bin/sh
{ echo "ARGS $*"; env | sort | sed 's/^/ENV /'; } >> "$HOME/calls.log"
case "$*" in
  "auth status --json") cat "$HOME/status.json" ;;
  "auth logout") echo '{"loggedIn":false}' > "$HOME/status.json" ;;
  *) exit 2 ;;
esac
"#;
    std::fs::write(&bin, script).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    bin
}

struct Rig {
    home: tempfile::TempDir,
    login: Arc<ClaudeLogin>,
    opened: Arc<Mutex<Vec<PathBuf>>>,
}

fn rig(status: &str) -> Rig {
    let home = tempfile::tempdir().unwrap();
    let bin = stub(home.path());
    std::fs::write(home.path().join("status.json"), status).unwrap();
    let h = home.path().display().to_string();
    let node_env = move |k: &str| match k {
        "HOME" => Some(h.clone()),
        "PATH" => Some("/usr/bin:/bin".into()),
        "ANTHROPIC_API_KEY" | "ANTHROPIC_AUTH_TOKEN" | "ANTHROPIC_BASE_URL" | "CLAUDE_CONFIG_DIR" | "ALETHIO_NODE_TOKEN" => Some("leak".into()),
        _ => None,
    };
    let opened = Arc::new(Mutex::new(Vec::new()));
    let o = opened.clone();
    let terminal = Box::new(move |p: &Path| {
        o.lock().unwrap().push(p.to_path_buf());
        Ok(())
    });
    let login = ClaudeLogin::new(Some(bin), &node_env, &home.path().join("run"), terminal);
    Rig { home, login, opened }
}

impl Rig {
    fn calls(&self) -> String {
        std::fs::read_to_string(self.home.path().join("calls.log")).unwrap_or_default()
    }

    fn set_status(&self, s: &str) {
        std::fs::write(self.home.path().join("status.json"), s).unwrap();
    }
}

const MAX: &str = r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"someone@example.com","orgName":"Org","subscriptionType":"max"}"#;
const OUT: &str = r#"{"loggedIn":false,"apiProvider":"firstParty"}"#;

#[tokio::test]
async fn the_status_comes_from_the_users_claude_with_the_home_and_no_override() {
    let r = rig(MAX);
    assert_eq!(r.login.state(), LoginState::Unavailable, "unread until the first check");
    assert_eq!(r.login.check().await, LoginState::SignedIn);
    let calls = r.calls();
    assert!(calls.contains("ARGS auth status --json"), "{calls}");
    assert!(calls.contains(&format!("ENV HOME={}", r.home.path().display())), "{calls}");
    for k in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "ALETHIO_NODE_TOKEN"] {
        assert!(!calls.contains(&format!("ENV {k}=")), "{k} reached claude: {calls}");
    }
    r.set_status(OUT);
    assert_eq!(r.login.check().await, LoginState::SignedOut);
    r.set_status(r#"{"loggedIn":true,"subscriptionType":"max","apiKeySource":"apiKeyHelper"}"#);
    assert_eq!(r.login.check().await, LoginState::NotEligible, "an API key would pay first");
    r.set_status("garbage");
    assert_eq!(r.login.check().await, LoginState::Unavailable);
}

#[tokio::test]
async fn sign_in_opens_terminal_on_the_users_claude_auth_login_and_follows_the_status() {
    let r = rig(OUT);
    let mut changes = r.login.changes();
    assert_eq!(r.login.sign_in().await, Ok(()));
    let opened = r.opened.lock().unwrap().clone();
    assert_eq!(opened, [r.home.path().join("run/claude-sign-in.command")], "Terminal opened on the script");
    let script = std::fs::read_to_string(&opened[0]).unwrap();
    assert!(script.contains(&format!("'{}' auth login --claudeai", r.home.path().join("claude").display())), "{script}");
    assert_eq!(std::fs::metadata(&opened[0]).unwrap().permissions().mode() & 0o777, 0o700);
    assert!(!r.calls().contains("auth login"), "Alethio never runs the login itself; Terminal does");
    r.set_status(MAX);
    tokio::time::timeout(Duration::from_secs(10), async {
        while *changes.borrow_and_update() != LoginState::SignedIn {
            changes.changed().await.unwrap();
        }
    })
    .await
    .expect("the node reads the sign-in Terminal finished");
    assert_eq!(r.login.sign_in().await, Err(LoginRefusal::AlreadySignedIn));
    assert_eq!(r.opened.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn sign_out_runs_the_users_claude_auth_logout() {
    let r = rig(MAX);
    assert_eq!(r.login.check().await, LoginState::SignedIn);
    assert_eq!(r.login.sign_out().await, Ok(()));
    assert!(r.calls().contains("ARGS auth logout"));
    assert_eq!(r.login.state(), LoginState::SignedOut);
}

#[tokio::test]
async fn the_plan_models_are_claude_codes_own_aliases() {
    let r = rig(MAX);
    let slugs: Vec<String> = r.login.models().into_iter().map(|m| m.slug).collect();
    assert_eq!(slugs, ["opus", "sonnet", "haiku"]);
}
