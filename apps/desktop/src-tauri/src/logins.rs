//! The setup window's logins (docs/M5.2-PLAN.md §1.11, §4): every command runs the node's own
//! `alethio-node logins …` CLI, so the shell holds no token and no grant. The one thing it keeps
//! is the sign-in URL of an attempt that is waiting in the browser, in memory only: it is never
//! written to `run/state.json` or a log. The window never opens a URL itself. It names a link
//! (`manage` or `sign_in`) and the shell opens it, after checking it against the allowlist.

use std::io::{self, BufRead, BufReader, Read};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use alethio_protocol::{ChatgptSignInRequest, ChatgptSignOutRequest, HarnessInfo, HarnessState, LoginAction, LoginDetail, LoginProvider, LoginState, LoginView, SetLoginOutcome, SignIn};
use serde::{Deserialize, Serialize};

use crate::dirs::AppDirs;
use crate::stack::{self, HostEnv, Paths};

/// `labels.openai.manage_url`, read from `login-policy.json` by `build.rs`.
pub const MANAGE_URL: &str = env!("ALETHIO_MANAGE_URL");

const SIGN_IN_HOST: &str = "auth.openai.com";
/// What the CLI says when no node holds the data directory's lock.
const NODE_DOWN: &str = "node not running";
const STATUS_TTL: Duration = Duration::from_secs(3);
const STDERR_KEEP: u64 = 4096;

/// A sign-in URL is opened only on `https://auth.openai.com`, with no credentials or port in it.
pub fn sign_in_url_allowed(url: &str) -> bool {
    let Ok(u) = url::Url::parse(url) else { return false };
    u.scheme() == "https" && u.host_str() == Some(SIGN_IN_HOST) && u.port().is_none() && u.username().is_empty() && u.password().is_none()
}

/// What the shell opens for the window: a sign-in URL as above, exactly `manage`, or exactly the
/// Claude login's manage URL.
pub fn link_allowed(url: &str, manage: &str) -> bool {
    url == manage || url == claude_manage_url() || sign_in_url_allowed(url)
}

/// `labels.anthropic.manage_url` from the bundled policy, or none.
pub fn claude_manage_url() -> String {
    let policy = alethio_protocol::login_policy::login_policy();
    policy.labels.get(&LoginProvider::Anthropic).and_then(|l| l.get("manage_url")).and_then(|v| v.as_str()).filter(|u| u.starts_with("https://")).unwrap_or("https://invalid.invalid/").to_string()
}

/// The window names a link; it never supplies a URL.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Link {
    Manage,
    SignIn,
    /// The Claude login's manage URL.
    ManageClaude,
}

#[derive(Debug, Deserialize)]
pub struct OpenLinkRequest {
    pub link: Link,
}

/// How a `chatgpt_sign_in` ended. `why` is a short key the window maps to words.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum SignInReply {
    Done,
    /// The node, or the shell, refused before a browser opened.
    Refused { why: String },
    Failed { why: String, revoke_failed: bool },
    NodeNotRunning,
}

pub type Opener = Box<dyn Fn(&str) -> io::Result<()> + Send + Sync>;

/// Opens `url` with the system opener, as `open_folder` opens the data folder.
pub fn open_external(url: &str) -> io::Result<()> {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    crate::session_bus::as_launched(Command::new(opener).arg(url)).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map(|_| ())
}

#[derive(Clone, Debug, Deserialize)]
struct RawLogin {
    provider: LoginProvider,
    state: LoginState,
    #[serde(default)]
    detail: Option<LoginDetail>,
    #[serde(default)]
    sign_out_offered: bool,
    #[serde(default)]
    unsandboxed_live: u32,
}

#[derive(Deserialize)]
struct RawStatus {
    logins: Vec<RawLogin>,
}

struct Out {
    stdout: String,
    stderr: String,
}

impl Out {
    fn node_down(&self) -> bool {
        self.stderr.contains(NODE_DOWN)
    }
}

#[derive(Default)]
struct Inner {
    /// An attempt is running; `url` once the node printed `open_browser`.
    attempt: Option<Option<String>>,
    fetched: Option<Instant>,
}

pub struct Logins {
    node_bin: PathBuf,
    data: PathBuf,
    env: Vec<(String, String)>,
    opener: Mutex<Opener>,
    inner: Mutex<Inner>,
}

impl Logins {
    /// The opener starts as one that refuses; `main.rs` sets the real one.
    pub fn new(paths: &Paths, dirs: &AppDirs, host: &HostEnv) -> Self {
        Logins {
            node_bin: paths.alethio_node.clone(),
            data: dirs.node.clone(),
            env: stack::node_env(host, dirs, paths),
            opener: Mutex::new(Box::new(|_| Err(io::Error::other("no opener")))),
            inner: Mutex::default(),
        }
    }

    pub fn set_opener(&self, opener: Opener) {
        *self.opener.lock().unwrap() = opener;
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut c = Command::new(&self.node_bin);
        c.arg("logins").args(args).arg("--data").arg(&self.data).env_clear().envs(self.env.iter().map(|(k, v)| (k, v))).stdin(Stdio::null());
        c
    }

    fn run(&self, args: &[&str]) -> io::Result<Out> {
        let o = self.command(args).output()?;
        Ok(Out { stdout: String::from_utf8_lossy(&o.stdout).into_owned(), stderr: String::from_utf8_lossy(&o.stderr).into_owned() })
    }

    fn invalidate(&self) {
        self.inner.lock().unwrap().fetched = None;
    }

    /// The node's login states, from `logins status --json`; at most one process per
    /// `STATUS_TTL`. `None` means keep what the caller has: the cache is fresh, or the node is down.
    fn fetch(&self) -> Option<Vec<RawLogin>> {
        {
            let mut inner = self.inner.lock().unwrap();
            if inner.fetched.is_some_and(|t| t.elapsed() < STATUS_TTL) {
                return None;
            }
            inner.fetched = Some(Instant::now());
        }
        let out = self.run(&["status", "--json"]).ok()?;
        serde_json::from_str::<RawStatus>(&out.stdout).ok().map(|s| s.logins)
    }

    /// The views for the setup window, without a sign-in URL (`with_attempt` adds it). `None`: unchanged.
    pub fn refresh(&self, harnesses: &[HarnessInfo]) -> Option<Vec<LoginView>> {
        let raw = self.fetch()?;
        let policy = alethio_protocol::login_policy::login_policy();
        Some(
            raw.into_iter()
                .map(|l| {
                    let used_by = policy
                        .providers
                        .get(&l.provider)
                        .into_iter()
                        .flat_map(|p| p.harnesses.iter())
                        .filter_map(|name| harnesses.iter().find(|h| h.id.as_str() == name && h.state != HarnessState::NotInstalled).map(|h| h.id.clone()))
                        .collect();
                    LoginView { provider: l.provider, state: l.state, sign_in: SignIn::Idle, used_by, unsandboxed_live: l.unsandboxed_live, detail: l.detail, sign_out_offered: l.sign_out_offered }
                })
                .collect(),
        )
    }

    /// Puts the waiting attempt's URL on the OpenAI row.
    pub fn with_attempt(&self, mut views: Vec<LoginView>) -> Vec<LoginView> {
        if let Some(url) = self.sign_in_url() {
            for v in views.iter_mut().filter(|v| v.provider == LoginProvider::Openai) {
                v.sign_in = SignIn::Browser { url: url.clone() };
            }
        }
        views
    }

    fn sign_in_url(&self) -> Option<String> {
        self.inner.lock().unwrap().attempt.clone().flatten()
    }

    /// Opens the link the window named: the waiting sign-in URL, or the manage URL.
    pub fn open_link(&self, link: Link) -> Result<(), String> {
        let url = match link {
            Link::Manage => MANAGE_URL.to_string(),
            Link::ManageClaude => claude_manage_url(),
            Link::SignIn => self.sign_in_url().ok_or("no sign-in is waiting")?,
        };
        self.open(&url)
    }

    fn open(&self, url: &str) -> Result<(), String> {
        if !link_allowed(url, MANAGE_URL) {
            return Err("refused: that address is not one this window opens".into());
        }
        (self.opener.lock().unwrap())(url).map_err(|e| format!("could not open the browser: {e}"))
    }

    /// Runs `logins chatgpt sign-in` and returns when the attempt ends. Blocks for minutes.
    pub fn sign_in(&self, req: &ChatgptSignInRequest) -> SignInReply {
        if !req.consent_background_use {
            return SignInReply::Refused { why: "consent_required".into() };
        }
        {
            let mut inner = self.inner.lock().unwrap();
            if inner.attempt.is_some() {
                return SignInReply::Refused { why: "already_signing_in".into() };
            }
            inner.attempt = Some(None);
        }
        let reply = self.attempt();
        let mut inner = self.inner.lock().unwrap();
        inner.attempt = None;
        inner.fetched = None;
        reply
    }

    fn attempt(&self) -> SignInReply {
        let mut child = match self.command(&["chatgpt", "sign-in", "--consent-background-use"]).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() {
            Ok(c) => c,
            Err(_) => return SignInReply::Failed { why: "could_not_start".into(), revoke_failed: false },
        };
        let stderr = child.stderr.take().map(|s| std::thread::spawn(move || read_some(s)));
        let (mut reply, mut off_address) = (None, false);
        for line in BufReader::new(child.stdout.take().expect("piped stdout")).lines().map_while(Result::ok) {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
            if let Some(refused) = v.get("refused") {
                reply = Some(SignInReply::Refused { why: key_of(refused) });
                continue;
            }
            match v["step"].as_str() {
                Some("open_browser") => {
                    let url = v["url"].as_str().unwrap_or_default();
                    if !sign_in_url_allowed(url) {
                        let _ = self.cancel();
                        off_address = true;
                        continue;
                    }
                    self.inner.lock().unwrap().attempt = Some(Some(url.to_string()));
                    let _ = self.open(url);
                }
                Some("done") => reply = Some(SignInReply::Done),
                Some("failed") => reply = Some(SignInReply::Failed { why: key_of(&v["why"]), revoke_failed: v["revoke_failed"].as_bool().unwrap_or(false) }),
                _ => {}
            }
        }
        let _ = child.wait();
        if off_address {
            return SignInReply::Failed { why: "unexpected_address".into(), revoke_failed: false };
        }
        let stderr = stderr.and_then(|t| t.join().ok()).unwrap_or_default();
        reply.unwrap_or_else(|| if stderr.contains(NODE_DOWN) { SignInReply::NodeNotRunning } else { SignInReply::Failed { why: "ended".into(), revoke_failed: false } })
    }

    pub fn cancel(&self) -> Result<(), String> {
        let out = self.run(&["chatgpt", "cancel"]).map_err(|e| e.to_string())?;
        self.invalidate();
        if out.node_down() { Err("the node is not running".into()) } else { Ok(()) }
    }

    /// `logins check chatgpt`: the node reads the login again.
    pub fn check(&self) -> Result<(), String> {
        let out = self.run(&["check", "chatgpt"]).map_err(|e| e.to_string())?;
        self.invalidate();
        if out.node_down() { Err("the node is not running".into()) } else { Ok(()) }
    }

    /// `logins stop-unsandboxed`: "Stop them" for the sessions that block a sign-in.
    pub fn stop_unsandboxed(&self) -> Result<(), String> {
        let out = self.run(&["stop-unsandboxed"]).map_err(|e| e.to_string())?;
        self.invalidate();
        if out.node_down() {
            return Err("the node is not running".into());
        }
        let answer: serde_json::Value = serde_json::from_str(out.stdout.trim()).map_err(|_| format!("stop-unsandboxed: {}", out.stderr.lines().next().unwrap_or("no answer").trim()))?;
        answer["stopped"].as_u64().map(|_| ()).ok_or_else(|| "stop-unsandboxed: no count in the answer".into())
    }

    /// Online when a node holds the data directory, else `--offline`, which runs the same
    /// sign-out on the broker in this process's child.
    pub fn sign_out(&self, req: &ChatgptSignOutRequest) -> Result<SetLoginOutcome, String> {
        let mut args = vec!["chatgpt", "sign-out"];
        if req.forget_registration {
            args.push("--forget-registration");
        }
        if req.without_revoking {
            args.push("--without-revoking");
        }
        let mut out = self.run(&args).map_err(|e| e.to_string())?;
        if out.node_down() {
            args.push("--offline");
            out = self.run(&args).map_err(|e| e.to_string())?;
        }
        self.invalidate();
        let first = out.stdout.lines().find(|l| l.starts_with('{')).ok_or_else(|| format!("sign-out: {}", out.stderr.lines().next().unwrap_or("no answer").trim()))?;
        serde_json::from_str(first).map_err(|e| format!("sign-out: {e}"))
    }

    /// The phone's `SetLogin` route, as the setup window's `set_login`.
    pub fn set_login(&self, provider: LoginProvider, action: LoginAction) -> Result<SetLoginOutcome, String> {
        match (provider, action) {
            (LoginProvider::Openai, LoginAction::Check) => self.check().map(|()| SetLoginOutcome::Ok { revoke_failed: false }),
            (LoginProvider::Openai, LoginAction::SignOut) => self.sign_out(&ChatgptSignOutRequest { forget_registration: false, without_revoking: false }),
            (LoginProvider::Anthropic, LoginAction::Check) => self.claude_check().map(|()| SetLoginOutcome::Ok { revoke_failed: false }),
            (LoginProvider::Anthropic, LoginAction::SignOut) => self.claude_sign_out(),
        }
    }

    /// `logins check claude`: the node reads Claude Code's status again.
    pub fn claude_check(&self) -> Result<(), String> {
        let out = self.run(&["check", "claude"]).map_err(|e| e.to_string())?;
        self.invalidate();
        if out.node_down() { Err("the node is not running".into()) } else { Ok(()) }
    }

    /// `logins claude sign-in`: the node opens Terminal on the user's own `claude auth login`.
    /// `Done` means Terminal opened; the sign-in itself finishes there, and the status poll
    /// shows it.
    pub fn claude_sign_in(&self) -> SignInReply {
        let out = match self.run(&["claude", "sign-in"]) {
            Ok(o) => o,
            Err(_) => return SignInReply::Failed { why: "could_not_start".into(), revoke_failed: false },
        };
        self.invalidate();
        if out.node_down() {
            return SignInReply::NodeNotRunning;
        }
        let v: serde_json::Value = serde_json::from_str(out.stdout.trim()).unwrap_or_default();
        match (v.get("refused"), v["step"].as_str()) {
            (Some(refused), _) => SignInReply::Refused { why: key_of(&serde_json::json!({ "refused": refused })) },
            (None, Some("terminal_opened")) => SignInReply::Done,
            _ => SignInReply::Failed { why: "ended".into(), revoke_failed: false },
        }
    }

    /// `logins claude sign-out`: the user's own `claude auth logout`, run by the node.
    pub fn claude_sign_out(&self) -> Result<SetLoginOutcome, String> {
        let out = self.run(&["claude", "sign-out"]).map_err(|e| e.to_string())?;
        self.invalidate();
        if out.node_down() {
            return Err("the node is not running".into());
        }
        let first = out.stdout.lines().find(|l| l.starts_with('{')).ok_or_else(|| format!("sign-out: {}", out.stderr.lines().next().unwrap_or("no answer").trim()))?;
        serde_json::from_str(first).map_err(|e| format!("sign-out: {e}"))
    }
}

/// The first `STDERR_KEEP` bytes of a child's stderr, for classifying a failure. Never logged.
fn read_some(r: impl Read) -> String {
    let mut s = String::new();
    let _ = r.take(STDERR_KEEP).read_to_string(&mut s);
    s
}

/// `"port_busy"` is itself; `{"refused": "x"}` is `x`; `{"exchange": {"code": "c"}}` is `exchange:c`.
fn key_of(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Object(m) => match m.iter().next() {
            Some((k, serde_json::Value::String(s))) if k == "refused" => s.clone(),
            Some((k, inner)) if k == "exchange" => format!("exchange:{}", inner["code"].as_str().unwrap_or_default()),
            Some((k, _)) => k.clone(),
            None => "unknown".into(),
        },
        _ => "unknown".into(),
    }
}

/// Each provider's labels, for the window; the strings live only in `login-policy.json`.
pub fn labels() -> serde_json::Value {
    let policy = alethio_protocol::login_policy::login_policy();
    serde_json::json!({ "openai": policy.labels.get(&LoginProvider::Openai), "anthropic": policy.labels.get(&LoginProvider::Anthropic) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_auth_openai_com_and_the_manage_url_are_opened() {
        for ok in ["https://auth.openai.com/oauth/authorize?client_id=x&state=y", "https://auth.openai.com/"] {
            assert!(link_allowed(ok, MANAGE_URL), "{ok}");
        }
        assert!(link_allowed(MANAGE_URL, MANAGE_URL));
        for bad in [
            "http://auth.openai.com/oauth",
            "https://auth.openai.com.evil.example/",
            "https://evil.example/https://auth.openai.com/",
            "https://auth.openai.com:8443/",
            "https://user@auth.openai.com/",
            "https://openai.com/",
            "https://chatgpt.com/",
            "https://chatgpt.com/settings/usage?x=1",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "tauri://localhost/",
            "",
        ] {
            assert!(!link_allowed(bad, MANAGE_URL), "{bad}");
        }
    }

    #[test]
    fn failure_keys_read_the_nodes_words() {
        let k = |s: &str| key_of(&serde_json::from_str(s).unwrap());
        assert_eq!(k(r#""port_busy""#), "port_busy");
        assert_eq!(k(r#"{"refused":"unsandboxed_sessions_live"}"#), "unsandboxed_sessions_live");
        assert_eq!(k(r#"{"exchange":{"code":"invalid_client"}}"#), "exchange:invalid_client");
    }
}
