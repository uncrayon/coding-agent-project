//! The Claude login (docs/CLAUDE-PLAN-LOGIN.md §7): Claude Code's own sign-in, held by the
//! user's own `claude` in the user's login keychain. Alethio holds nothing. It runs only
//! `claude auth status --json`, `claude auth login` (in Terminal, so Anthropic's own flow
//! completes there) and `claude auth logout`, and keeps the state they report. It never reads
//! the email, the organization or any credential from them.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use alethio_protocol::{LoginRefusal, LoginState};
use serde::Deserialize;
use tokio::sync::{Mutex, watch};

use super::chatgpt::PlanModel;

/// How long one `claude auth` call may take before it reads as `unavailable`.
const CLI_TIMEOUT: Duration = Duration::from_secs(20);
/// After a sign-in opened Terminal, how often and how long the status is read again.
const SIGN_IN_POLL: Duration = Duration::from_secs(3);
const SIGN_IN_WAIT: Duration = Duration::from_secs(15 * 60);

/// The variables the node passes to `claude auth …` from its own env. No `ANTHROPIC_*` and no
/// config-dir override: the status must describe the plan login, and the plan login lives under
/// the user's real home, the only place `claude` and the keychain look for it.
const PASS: [&str; 6] = ["HOME", "PATH", "LANG", "USER", "LOGNAME", "TMPDIR"];

/// The models a Claude-plan session may name: Claude Code's own aliases, which it resolves to
/// the plan's current models.
const MODELS: [(&str, &str); 3] = [("opus", "Opus"), ("sonnet", "Sonnet"), ("haiku", "Haiku")];

/// Opens Terminal on a script. `main.rs` passes `open -a Terminal`; tests record the call.
pub type Terminal = Box<dyn Fn(&Path) -> io::Result<()> + Send + Sync>;

/// `open -a Terminal <script>`: Terminal runs a `.command` file, with no Apple Events.
pub fn open_terminal(script: &Path) -> io::Result<()> {
    let status = std::process::Command::new("/usr/bin/open").arg("-a").arg("Terminal").arg(script).status()?;
    if status.success() { Ok(()) } else { Err(io::Error::other(format!("open exited with {status}"))) }
}

pub struct ClaudeLogin {
    /// `None` when this node found no `claude`: the login is then always `unavailable`.
    bin: Option<PathBuf>,
    env: Vec<(String, String)>,
    run_dir: PathBuf,
    terminal: Terminal,
    state: watch::Sender<LoginState>,
    /// One `claude auth` call at a time.
    cli: Mutex<()>,
    /// A sign-in's status poll is running; a second click starts no second one.
    polling: std::sync::atomic::AtomicBool,
}

/// The fields of `claude auth status --json` the state needs. The rest is not read.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    logged_in: bool,
    #[serde(default)]
    api_provider: Option<String>,
    #[serde(default)]
    api_key_source: Option<String>,
    #[serde(default)]
    subscription_type: Option<String>,
}

/// The state a `claude auth status --json` output gives. Signed in only on a first-party login
/// with a paid plan and no API key in front of it: an API key, a cloud backend or a free plan
/// would mean the Claude plan does not pay, which reads as `not_eligible`.
pub fn parse_status(stdout: &str) -> LoginState {
    let Ok(s) = serde_json::from_str::<Status>(stdout.trim()) else { return LoginState::Unavailable };
    let api_key = s.api_key_source.as_deref().is_some_and(|k| !k.is_empty() && k != "none");
    if s.api_provider.as_deref().is_some_and(|p| p != "firstParty") || api_key {
        return LoginState::NotEligible;
    }
    if !s.logged_in {
        return LoginState::SignedOut;
    }
    match s.subscription_type.as_deref().map(str::to_ascii_lowercase) {
        Some(plan) if !plan.is_empty() && !plan.contains("free") => LoginState::SignedIn,
        _ => LoginState::NotEligible,
    }
}

/// The script Terminal runs: the user's own `claude auth login`, with nothing that would send
/// the sign-in anywhere but Claude Code's default place.
fn sign_in_script(bin: &Path) -> String {
    let quoted = format!("'{}'", bin.display().to_string().replace('\'', r"'\''"));
    format!(
        "#!/bin/sh\n\
         # Written by Alethio. It runs Claude Code's own sign-in; Alethio never sees the result.\n\
         unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CONFIG_DIR\n\
         echo 'Claude Code sign-in. Finish it in your browser, then return to Alethio.'\n\
         {quoted} auth login --claudeai\n\
         echo\n\
         echo 'You can close this window.'\n"
    )
}

impl ClaudeLogin {
    /// `node_env` is the node's own env, from which `PASS` is taken. `run_dir` holds the
    /// sign-in script. The state starts `unavailable` until the first `check`.
    pub fn new(bin: Option<PathBuf>, node_env: &dyn Fn(&str) -> Option<String>, run_dir: &Path, terminal: Terminal) -> Arc<Self> {
        let env = PASS.iter().filter_map(|k| node_env(k).map(|v| (k.to_string(), v))).collect();
        Arc::new(Self { bin, env, run_dir: run_dir.to_path_buf(), terminal, state: watch::channel(LoginState::Unavailable).0, cli: Mutex::new(()), polling: Default::default() })
    }

    /// A node with no `claude`: never signed in, and nothing to run.
    pub fn absent() -> Arc<Self> {
        Self::new(None, &|_| None, Path::new("/nonexistent"), Box::new(|_| Err(io::Error::other("no claude"))))
    }

    pub fn installed(&self) -> bool {
        self.bin.is_some()
    }

    pub fn state(&self) -> LoginState {
        *self.state.borrow()
    }

    pub fn changes(&self) -> watch::Receiver<LoginState> {
        self.state.subscribe()
    }

    pub fn models(&self) -> Vec<PlanModel> {
        MODELS.iter().map(|(slug, name)| PlanModel { slug: slug.to_string(), display_name: name.to_string(), context_window: 200_000, max_output: 32_000 }).collect()
    }

    async fn run(&self, args: &[&str]) -> Option<std::process::Output> {
        let bin = self.bin.as_ref()?;
        let _one = self.cli.lock().await;
        let mut c = tokio::process::Command::new(bin);
        c.args(args).env_clear().envs(self.env.iter().map(|(k, v)| (k, v))).stdin(std::process::Stdio::null()).kill_on_drop(true);
        match tokio::time::timeout(CLI_TIMEOUT, c.output()).await {
            Ok(Ok(out)) => Some(out),
            Ok(Err(e)) => {
                eprintln!("logins: claude auth {} could not run: {e}", args.get(1).unwrap_or(&""));
                None
            }
            Err(_) => {
                eprintln!("logins: claude auth {} timed out", args.get(1).unwrap_or(&""));
                None
            }
        }
    }

    /// Reads the status again from the user's `claude`.
    pub async fn check(&self) -> LoginState {
        let state = match self.run(&["auth", "status", "--json"]).await {
            Some(out) => parse_status(&String::from_utf8_lossy(&out.stdout)),
            None => LoginState::Unavailable,
        };
        self.state.send_if_modified(|s| std::mem::replace(s, state) != state);
        state
    }

    /// Opens Terminal on the user's own `claude auth login`, then rereads the status every few
    /// seconds until it reads signed in or the wait ends. Refused when already signed in.
    pub async fn sign_in(self: &Arc<Self>) -> Result<(), LoginRefusal> {
        let Some(bin) = &self.bin else { return Err(LoginRefusal::Unavailable) };
        if self.check().await == LoginState::SignedIn {
            return Err(LoginRefusal::AlreadySignedIn);
        }
        let script = self.run_dir.join("claude-sign-in.command");
        let write = || -> io::Result<()> {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::create_dir_all(&self.run_dir)?;
            std::fs::write(&script, sign_in_script(bin))?;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700))
        };
        if let Err(e) = write().and_then(|()| (self.terminal)(&script)) {
            eprintln!("logins: claude sign-in could not open Terminal: {e}");
            return Err(LoginRefusal::Unavailable);
        }
        eprintln!("logins: claude sign-in opened in Terminal");
        if self.polling.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return Ok(());
        }
        let me = Arc::downgrade(self);
        tokio::spawn(async move {
            let end = tokio::time::Instant::now() + SIGN_IN_WAIT;
            while tokio::time::Instant::now() < end {
                tokio::time::sleep(SIGN_IN_POLL).await;
                let Some(l) = me.upgrade() else { return };
                if l.check().await == LoginState::SignedIn {
                    eprintln!("logins: claude signed in");
                    break;
                }
            }
            if let Some(l) = me.upgrade() {
                l.polling.store(false, std::sync::atomic::Ordering::SeqCst);
            }
        });
        Ok(())
    }

    /// The user's own `claude auth logout`, which signs Claude Code out on this computer.
    pub async fn sign_out(&self) -> Result<(), LoginRefusal> {
        let ok = self.run(&["auth", "logout"]).await.is_some_and(|o| o.status.success());
        let state = self.check().await;
        match (ok, state) {
            (_, LoginState::SignedOut) => Ok(()),
            (true, _) => Ok(()),
            (false, _) => Err(LoginRefusal::Unavailable),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_first_party_paid_plan_with_no_api_key_reads_signed_in() {
        let cases = [
            (r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}"#, LoginState::SignedIn),
            (r#"{"loggedIn":true,"subscriptionType":"pro"}"#, LoginState::SignedIn),
            (r#"{"loggedIn":true,"subscriptionType":"Claude Max 20x"}"#, LoginState::SignedIn),
            (r#"{"loggedIn":false,"apiProvider":"firstParty"}"#, LoginState::SignedOut),
            (r#"{"loggedIn":false,"apiKeySource":"none"}"#, LoginState::SignedOut),
            (r#"{"loggedIn":true,"subscriptionType":"free"}"#, LoginState::NotEligible),
            (r#"{"loggedIn":true}"#, LoginState::NotEligible),
            (r#"{"loggedIn":true,"subscriptionType":"max","apiKeySource":"ANTHROPIC_API_KEY"}"#, LoginState::NotEligible),
            (r#"{"loggedIn":true,"subscriptionType":"max","apiKeySource":"apiKeyHelper"}"#, LoginState::NotEligible),
            (r#"{"loggedIn":false,"apiProvider":"bedrock"}"#, LoginState::NotEligible),
            (r#"{"loggedIn":true,"subscriptionType":"max","apiProvider":"vertex"}"#, LoginState::NotEligible),
            ("not json", LoginState::Unavailable),
            (r#"{"subscriptionType":"max"}"#, LoginState::Unavailable),
            ("", LoginState::Unavailable),
        ];
        for (out, want) in cases {
            assert_eq!(parse_status(out), want, "{out}");
        }
    }

    #[test]
    fn the_sign_in_script_runs_only_the_users_claude_and_clears_overrides() {
        let s = sign_in_script(Path::new("/Users/me/.local/bin/it's claude"));
        assert!(s.contains(r"'/Users/me/.local/bin/it'\''s claude' auth login --claudeai"), "{s}");
        assert!(s.contains("unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CONFIG_DIR"));
        assert!(s.starts_with("#!/bin/sh\n"));
    }

    #[tokio::test]
    async fn a_node_without_claude_is_unavailable_and_runs_nothing() {
        let l = ClaudeLogin::absent();
        assert!(!l.installed());
        assert_eq!(l.check().await, LoginState::Unavailable);
        assert_eq!(l.sign_in().await, Err(LoginRefusal::Unavailable));
    }
}
