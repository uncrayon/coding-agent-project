//! The session workspace (§1.8): one git worktree per session on branch `alethio/<ulid>`,
//! every git call hardened against the repo's own config and hooks, and the end-of-turn
//! checkpoint whose `Causation-Id` trailer is the `eid` of the turn's terminal `status`.

use std::path::{Path, PathBuf};
use std::process::Command;

use alethio_protocol::*;

use crate::outbox::{Draft, Store};

pub mod container;
pub mod dolt;
pub mod git_worktree;
pub mod repo;
pub mod provider;

pub use git_worktree::Workspace;

pub const AUTHOR_NAME: &str = "Alethio Agent";
pub const AUTHOR_EMAIL: &str = "agent@localhost";

/// Config keys that can run code or change what git reads, refused by the audit.
const DENY_PREFIXES: [&str; 6] = ["filter.", "include.", "includeif.", "diff.", "gpg.", "alias."];
const DENY_KEYS: [&str; 5] = ["core.fsmonitor", "core.hookspath", "core.sshcommand", "core.editor", "core.pager"];

pub fn branch_name(ulid: &str) -> String {
    format!("alethio/{ulid}")
}

/// How a turn ended, as the supervisor saw it.
pub struct TurnEnd {
    pub session: SessionId,
    pub harness: HarnessId,
    pub model: String,
    pub repo: RepoRef,
    pub state: StatusState,
    pub stop_reason: Option<String>,
    /// `Models`, when the session's calls named more than one served model.
    pub models: Option<String>,
    /// Compiler output still byte-equal to what was generated: never committed, never dirty.
    pub unchanged_generated: Vec<String>,
    /// A `share` child: the worktree belongs to its owner, so no checkpoint here (M3 §1.12).
    pub share: bool,
}

/// What a session's workspace is, once prepared.
#[derive(Clone, Debug, PartialEq)]
pub struct Prepared {
    pub worktree: PathBuf,
    /// The commit the worktree started from.
    pub base: String,
    /// A fork's snapshot commit and the paths left out of it.
    pub fork: Option<(String, Vec<String>)>,
    pub share: bool,
}

/// Runs git with an env built from empty, a `HOME` that does not exist (global and system config
/// are off, so git reads nothing there and the node creates nothing for it), and flags that
/// switch off hooks, fsmonitor, external diff and attribute files.
pub struct Git {
    home: PathBuf,
}

impl Drop for Git {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

impl Git {
    pub fn new() -> Git {
        // Unique per Git and never created; the drop removes it should anything make it.
        Git { home: std::env::temp_dir().join(format!("alethio-git-home-{}", ulid::Ulid::generate())) }
    }

    pub fn env(&self) -> Vec<(String, String)> {
        let path = std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into());
        [
            ("PATH", path),
            ("LANG", "C.UTF-8".into()),
            ("GIT_CONFIG_NOSYSTEM", "1".into()),
            ("GIT_CONFIG_GLOBAL", "/dev/null".into()),
            ("GIT_TERMINAL_PROMPT", "0".into()),
            ("HOME", self.home.display().to_string()),
            ("GIT_AUTHOR_NAME", AUTHOR_NAME.into()),
            ("GIT_AUTHOR_EMAIL", AUTHOR_EMAIL.into()),
            ("GIT_COMMITTER_NAME", AUTHOR_NAME.into()),
            ("GIT_COMMITTER_EMAIL", AUTHOR_EMAIL.into()),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect()
    }

    pub fn run(&self, dir: &Path, args: &[&str]) -> Result<String, String> {
        self.run_env(dir, args, &[])
    }

    pub fn run_env(&self, dir: &Path, args: &[&str], extra: &[(&str, &str)]) -> Result<String, String> {
        let out = Command::new("git")
            .current_dir(dir)
            .env_clear()
            .envs(self.env())
            .envs(extra.iter().copied())
            .args(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "diff.external=", "-c", "core.attributesFile=/dev/null"])
            .args(args)
            .output()
            .map_err(|e| format!("git {}: {e}", args.join(" ")))?;
        if !out.status.success() {
            return Err(format!("git {} failed: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
    }

    /// The first config key in `dir`'s repo or worktree config that the deny list refuses.
    pub fn audit(&self, dir: &Path) -> Result<Option<String>, String> {
        let list = self.run(dir, &["config", "--list", "--show-scope"])?;
        Ok(list.lines().find_map(|line| {
            let (scope, kv) = line.split_once('\t')?;
            let key = kv.split_once('=').map_or(kv, |(k, _)| k).to_ascii_lowercase();
            let denied = DENY_PREFIXES.iter().any(|p| key.starts_with(p)) || DENY_KEYS.contains(&key.as_str());
            (scope != "command" && denied).then_some(key)
        }))
    }
}

impl Default for Git {
    fn default() -> Self {
        Self::new()
    }
}

/// A trailer value from outside the node's own constants, kept only if it cannot start a
/// second trailer or fold into the next line (§1.9); anything else is the literal `invalid`.
pub fn trailer_value(v: &str) -> String {
    let safe = (1..=128).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:/@+-".contains(&b));
    if safe { v.to_string() } else { "invalid".to_string() }
}

/// `--trailer` arguments for `git commit`, every value through [`trailer_value`].
pub fn trailer_args(pairs: &[(&str, &str)]) -> Vec<String> {
    pairs.iter().flat_map(|(k, v)| ["--trailer".to_string(), format!("{k}: {}", trailer_value(v))]).collect()
}

pub(crate) fn state_name(s: StatusState) -> &'static str {
    match s {
        StatusState::Queued => "queued",
        StatusState::Starting => "starting",
        StatusState::Running => "running",
        StatusState::Idle => "idle",
        StatusState::Done => "done",
        StatusState::Failed => "failed",
        StatusState::Cancelled => "cancelled",
    }
}

/// Appends `before` then the terminal `status` under `status_eid`, clears the pending row and
/// records the session's new state (and checkpoint), all in one transaction.
pub(crate) fn finish(
    store: &Store,
    session: &SessionId,
    mut before: Vec<Draft>,
    status_eid: EventId,
    status: EventBody,
    state: &str,
    checkpoint: Option<&str>,
) -> Result<(), String> {
    before.push(Draft { eid: status_eid, actor: Actor::Node { node: store.node().clone() }, causation_id: None, body: status });
    store
        .append_with(session, before, |tx| {
            tx.execute("DELETE FROM pending_checkpoint WHERE session = ?", [session.as_str()])?;
            tx.execute("UPDATE sessions SET state = ? WHERE session = ?", [state, session.as_str()])?;
            if let Some(c) = checkpoint {
                tx.execute("UPDATE sessions SET last_checkpoint = ? WHERE session = ?", [c, session.as_str()])?;
            }
            Ok(())
        })
        .map(|_| ())
        .map_err(|e| e.to_string())
}


/// The brief's `file_*` criteria, read in `worktree` at a turn end (M3 §1.3): no symlink on the
/// path, at most 1 MiB read, as UTF-8.
pub fn file_checks(worktree: &Path, checks: &[FileCheck]) -> Vec<CheckResult> {
    use std::io::Read as _;
    use std::os::unix::fs::OpenOptionsExt as _;
    checks
        .iter()
        .map(|c| {
            let fail = |detail: String| CheckResult { criterion: c.criterion.clone(), ok: false, detail: Some(detail) };
            if alethio_protocol::skill_path_problem(&c.path).is_some() {
                return fail(format!("{} is not a worktree path", c.path));
            }
            let mut p = worktree.to_path_buf();
            for part in c.path.split('/') {
                p.push(part);
                if std::fs::symlink_metadata(&p).is_ok_and(|m| m.file_type().is_symlink()) {
                    return fail(format!("{} has a symlink on its path", c.path));
                }
            }
            let file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&p);
            let mut file = match file {
                Ok(f) => f,
                Err(_) => return fail(format!("{} does not exist", c.path)),
            };
            if c.kind == FileCheckKind::FileExists {
                return CheckResult { criterion: c.criterion.clone(), ok: true, detail: None };
            }
            let mut bytes = Vec::new();
            let _ = (&mut file).take(1 << 20).read_to_end(&mut bytes);
            let text = String::from_utf8_lossy(&bytes);
            let want = c.text.as_deref().unwrap_or_default();
            if text.contains(want) {
                CheckResult { criterion: c.criterion.clone(), ok: true, detail: None }
            } else {
                fail(format!("{} does not contain {want:?}", c.path))
            }
        })
        .collect()
}
