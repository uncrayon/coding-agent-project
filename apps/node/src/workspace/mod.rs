//! The session workspace (§1.8): one git worktree per session on branch `alethio/<ulid>`,
//! every git call hardened against the repo's own config and hooks, and the end-of-turn
//! checkpoint whose `Causation-Id` trailer is the `eid` of the turn's terminal `status`.

use std::io::{BufRead as _, BufReader};
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use alethio_protocol::*;
use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;

use crate::outbox::{Draft, Store};

pub mod anchors;
pub mod container;
pub mod dolt;
pub mod git_worktree;
pub mod repo;
pub mod provider;

pub use anchors::Anchors;
pub use git_worktree::Workspace;

pub const AUTHOR_NAME: &str = "Alethio Agent";
pub const AUTHOR_EMAIL: &str = "agent@localhost";

/// The `-c` overrides on every node git call: no hooks, fsmonitor, external diff or attribute
/// file, and no descent into a nested repo, whose own config the audit does not read.
const OVERRIDES: [&str; 7] = [
    "core.hooksPath=/dev/null",
    "core.fsmonitor=false",
    "diff.external=",
    "core.attributesFile=/dev/null",
    "diff.ignoreSubmodules=all",
    "submodule.recurse=false",
    "status.submoduleSummary=false",
];

/// The fixed keys the node's own `git init`, `git clone` and `git worktree add` write.
/// `remote.<name>.url`, `remote.<name>.fetch`, `branch.<name>.remote` and `branch.<name>.merge`
/// are matched in [`allowed`].
const ALLOWED_KEYS: [&str; 7] = [
    "core.repositoryformatversion",
    "core.filemode",
    "core.bare",
    "core.logallrefupdates",
    "core.ignorecase",
    "core.precomposeunicode",
    "extensions.worktreeconfig",
];

/// Whether a config key (section and variable lowercased, subsection as written) is one the node
/// itself writes.
fn allowed(key: &str) -> bool {
    if ALLOWED_KEYS.contains(&key) {
        return true;
    }
    let mut parts = key.splitn(3, '.');
    match (parts.next(), parts.next(), parts.next()) {
        (Some("remote"), Some(_), Some(var)) => matches!(var, "url" | "fetch"),
        (Some("branch"), Some(_), Some(var)) => matches!(var, "remote" | "merge"),
        _ => false,
    }
}

/// `section.subsection.variable` with the section and variable lowercased, as git prints it.
fn normal_key(key: &str) -> String {
    let sub_and_var = key.split_once('.').and_then(|(section, rest)| Some((section, rest.rsplit_once('.')?)));
    match sub_and_var {
        Some((section, (sub, var))) => format!("{}.{sub}.{}", section.to_ascii_lowercase(), var.to_ascii_lowercase()),
        None => key.to_ascii_lowercase(),
    }
}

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
    /// Compiler output as `(path, sha256)`: a file still holding it is never committed, never dirty.
    pub generated: Vec<(String, String)>,
    /// A `share` child: the worktree belongs to its owner, so no checkpoint here (M3 §1.12).
    pub share: bool,
}

/// A generated file that changed stays in the checkpoint, and is reported: read in `wt` as it is
/// returned.
pub fn report_changed_generated(store: &Store, session: &SessionId, wt: &Path, generated: &[(String, String)]) {
    let changed: Vec<Draft> = generated
        .iter()
        .filter(|(path, sha)| std::fs::read(wt.join(path)).is_ok_and(|bytes| &crate::hub::trust::sha256_hex(&bytes) != sha))
        .map(|(path, _)| Draft {
            eid: store.mint_eid(),
            actor: Actor::Node { node: store.node().clone() },
            causation_id: None,
            body: EventBody::Error(ErrorPayload { location: "compiler".into(), message: format!("generated_file_changed {path}"), raw: None }),
        })
        .collect();
    if !changed.is_empty() && let Err(e) = store.append(session, changed) {
        eprintln!("workspace: outbox append failed for {session}: {e}");
    }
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
/// are off, so git reads nothing there and the node creates nothing for it), and the
/// [`OVERRIDES`]. On a session's worktree it also sets `GIT_DIR`, `GIT_WORK_TREE` and
/// `GIT_COMMON_DIR` from the [`Anchors`] recorded at creation.
pub struct Git {
    home: PathBuf,
    /// The work root, when worktrees under it have recorded anchors.
    root: Option<PathBuf>,
}

impl Drop for Git {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

impl Git {
    pub fn new() -> Git {
        // Unique per Git and never created; the drop removes it should anything make it.
        Git { home: std::env::temp_dir().join(format!("alethio-git-home-{}", ulid::Ulid::generate())), root: None }
    }

    pub fn rooted(root: &Path) -> Git {
        let mut git = Git::new();
        git.root = Some(root.to_path_buf());
        git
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

    /// The anchors recorded for the session worktree `dir`. `None` for any other dir. A worktree
    /// with no record is an error: the node never falls back to the paths its `.git` names.
    pub fn anchors(&self, dir: &Path) -> Result<Option<Anchors>, String> {
        let Some(record) = self.root.as_deref().and_then(|r| Anchors::record_path(r, dir)) else { return Ok(None) };
        Anchors::load(&record)?.map(Some).ok_or_else(|| format!("{} has no recorded git anchors", dir.display()))
    }

    /// Records the anchors of the worktree `wt` just after the node created it, from the paths git
    /// itself reports then. A record already there is returned unchanged, never re-read from `wt`.
    pub fn record_anchors(&self, wt: &Path, origin: Option<&str>) -> Result<Anchors, String> {
        let root = self.root.as_deref().ok_or("no work root")?;
        let record = Anchors::record_path(root, wt).ok_or_else(|| format!("{} is not a session worktree", wt.display()))?;
        if let Some(a) = Anchors::load(&record)? {
            return Ok(a);
        }
        let path = |flag: &str| self.output(self.plain(wt, &["rev-parse", "--path-format=absolute", flag])).map(PathBuf::from);
        let anchors = Anchors { work_tree: wt.to_path_buf(), git_dir: path("--absolute-git-dir")?, common_dir: path("--git-common-dir")?, origin: origin.map(str::to_string) };
        anchors.store(&record)?;
        Ok(anchors)
    }

    fn plain(&self, dir: &Path, args: &[&str]) -> Command {
        let mut c = Command::new("git");
        c.current_dir(dir).env_clear().envs(self.env());
        for o in OVERRIDES {
            c.args(["-c", o]);
        }
        c.args(args);
        c
    }

    /// The command for `git <args>` in `dir`. Every node git call is built here, the raw ones
    /// that read stdout bytes or pipe stdin included.
    pub fn command(&self, dir: &Path, args: &[&str]) -> Result<Command, String> {
        let mut c = self.plain(dir, args);
        if let Some(a) = self.anchors(dir)? {
            c.envs(a.env());
        }
        Ok(c)
    }

    fn failure(cmd: &Command, why: &str) -> String {
        let args: Vec<_> = cmd.get_args().skip(OVERRIDES.len() * 2).map(|a| a.to_string_lossy().into_owned()).collect();
        format!("git {} failed: {}", args.join(" "), why.trim())
    }

    fn output(&self, mut cmd: Command) -> Result<String, String> {
        let out = cmd.output().map_err(|e| format!("git: {e}"))?;
        if !out.status.success() {
            return Err(Git::failure(&cmd, &String::from_utf8_lossy(&out.stderr)));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
    }

    pub fn run(&self, dir: &Path, args: &[&str]) -> Result<String, String> {
        self.run_env(dir, args, &[])
    }

    pub fn run_env(&self, dir: &Path, args: &[&str], extra: &[(&str, &str)]) -> Result<String, String> {
        let mut cmd = self.command(dir, args)?;
        cmd.envs(extra.iter().copied());
        self.output(cmd)
    }

    /// [`Self::run_env`] for a call that talks to an http(s) remote: at `deadline`, or once a
    /// connection has taken `connect` without a request going out on it, its whole process group
    /// is killed, so the transport helper git started goes with it. git's low-speed limit does not
    /// act while curl resolves, connects or shakes hands. Stdout is discarded.
    pub fn run_deadline(&self, dir: &Path, args: &[&str], extra: &[(&str, &str)], deadline: Instant, connect: Duration) -> Result<(), String> {
        let mut cmd = self.command(dir, args)?;
        // The trace on stderr is how this sees a request go out. git redacts credentials in it.
        cmd.envs(extra.iter().copied()).envs([("GIT_TRACE_CURL", "1"), ("GIT_TRACE_CURL_NO_DATA", "1")]).process_group(0).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| format!("git: {e}"))?;
        let mut pipe = BufReader::new(child.stderr.take().expect("piped"));
        let connecting = Arc::new(AtomicBool::new(true));
        let seen = connecting.clone();
        let reader = std::thread::spawn(move || {
            let (mut err, mut line) = (Vec::new(), Vec::new());
            while matches!(pipe.read_until(b'\n', &mut line), Ok(1..)) {
                let text = String::from_utf8_lossy(&line);
                if text.contains(" == Info:   Trying ") {
                    seen.store(true, Ordering::Relaxed);
                } else if text.contains(" => Send header: GET ") || text.contains(" => Send header: POST ") {
                    seen.store(false, Ordering::Relaxed);
                }
                if ![" == Info:", " => Send ", " <= Recv "].iter().any(|t| text.contains(t)) {
                    err.extend_from_slice(&line);
                }
                line.clear();
            }
            err
        });
        let mut connecting_since = None;
        let status = loop {
            match child.try_wait().map_err(|e| format!("git: {e}"))? {
                Some(status) => break Ok(status),
                None if Instant::now() >= deadline => break Err("it did not finish in time and was stopped"),
                None if !connecting.load(Ordering::Relaxed) => connecting_since = None,
                None if connecting_since.get_or_insert_with(Instant::now).elapsed() >= connect => break Err("the remote did not answer the connection in time and it was stopped"),
                None => {}
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        if status.is_err() {
            let _ = killpg(Pid::from_raw(child.id() as i32), Signal::SIGKILL);
            let _ = child.wait();
        }
        let err = reader.join().unwrap_or_default();
        match status {
            Ok(s) if s.success() => Ok(()),
            Ok(_) => Err(Git::failure(&cmd, &String::from_utf8_lossy(&err))),
            Err(why) => Err(Git::failure(&cmd, why)),
        }
    }

    /// The first key in `dir`'s repo or worktree config that is not one the node itself writes.
    /// A worktree recorded with an origin (the `repo` provider's clone) also carries the node's
    /// credential helper for that origin and its author, with exactly the node's values.
    pub fn audit(&self, dir: &Path) -> Result<Option<String>, String> {
        let anchors = self.anchors(dir)?;
        if let Some(file) = anchors.as_ref().and_then(Anchors::commondir_problem) {
            return Ok(Some(file.display().to_string()));
        }
        let origin = anchors.and_then(|a| a.origin);
        let helper_key = origin.as_ref().map(|o| format!("credential.{o}.helper"));
        let list = self.run(dir, &["config", "--list", "--show-scope", "-z"])?;
        let mut helpers = Vec::new();
        let fields: Vec<&str> = list.split('\0').collect();
        for pair in fields.chunks_exact(2) {
            let (scope, kv) = (pair[0], pair[1]);
            let (raw, value) = kv.split_once('\n').unwrap_or((kv, ""));
            let key = normal_key(raw);
            if scope == "command" {
                continue;
            }
            match key.as_str() {
                _ if Some(&key) == helper_key.as_ref() => helpers.push(value.to_string()),
                "user.name" if origin.is_some() && value == AUTHOR_NAME => {}
                "user.email" if origin.is_some() && value == AUTHOR_EMAIL => {}
                _ if allowed(&key) => {}
                _ => return Ok(Some(key)),
            }
        }
        if helpers.is_empty() || helpers == ["", repo::HELPER] || helpers == ["", repo::HELPER_BEFORE_RENAME] {
            return Ok(None);
        }
        Ok(helper_key)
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
