//! The session workspace (§1.8): one git worktree per session on branch `alethio/<ulid>`,
//! every git call hardened against the repo's own config and hooks, and the end-of-turn
//! checkpoint whose `Causation-Id` trailer is the `eid` of the turn's terminal `status`.

use std::path::{Path, PathBuf};
use std::process::Command;

use alethio_protocol::*;

use crate::outbox::{Draft, PendingCheckpoint, Store};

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

/// Untracked files that look like secrets never enter a fork (M3 §1.12).
const FORK_EXCLUDE_GLOBS: [&str; 6] = [".env*", "*.pem", "*.key", "id_rsa*", "id_ed25519*", "*.p12"];

/// Runs git with an env built from empty, a throwaway `HOME`, and flags that switch off
/// hooks, fsmonitor, external diff and attribute files.
pub struct Git {
    home: PathBuf,
}

impl Git {
    pub fn new() -> Git {
        let home = std::env::temp_dir().join(format!("alethio-git-home-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&home);
        Git { home }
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

pub struct Workspace {
    root: PathBuf,
    node: NodeId,
    git: Git,
}

impl Workspace {
    pub fn new(root: &Path, node: NodeId) -> Workspace {
        Workspace { root: root.to_path_buf(), node, git: Git::new() }
    }

    pub fn git(&self) -> &Git {
        &self.git
    }

    pub fn worktree_path(&self, ulid: &str) -> PathBuf {
        self.root.join("worktrees").join(ulid)
    }

    pub fn repo_path(&self, repo: &RepoRef) -> Result<PathBuf, String> {
        let RepoRef::NodeLocal { node, name } = repo else { return Err("not a node_local repo".into()) };
        if node != &self.node {
            return Err(format!("repo belongs to {node}, not this node"));
        }
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') {
            return Err(format!("bad repo name {name:?}"));
        }
        Ok(self.root.join("repos").join(name))
    }

    /// Makes the repo (with an empty first commit) if missing, audits its config, and adds or
    /// reuses the session's worktree. Returns the commit the worktree started from.
    pub fn prepare(&self, repo: &RepoRef, ulid: &str) -> Result<String, String> {
        let repo_dir = self.repo_path(repo)?;
        if !repo_dir.join(".git").exists() {
            std::fs::create_dir_all(&repo_dir).map_err(|e| e.to_string())?;
            self.git.run(&repo_dir, &["init", "-q", "-b", "main"])?;
            self.git.run(&repo_dir, &["commit", "-q", "--no-verify", "--no-gpg-sign", "--allow-empty", "-m", "Initial commit"])?;
        }
        if let Some(key) = self.git.audit(&repo_dir)? {
            return Err(format!("repo config sets {key}; refusing to use it"));
        }
        let wt = self.worktree_path(ulid);
        let branch = branch_name(ulid);
        if wt.exists() {
            let head = self.git.run(&wt, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_default();
            if head != format!("refs/heads/{branch}") {
                return Err(format!("{} exists but is on {head:?}", wt.display()));
            }
        } else {
            std::fs::create_dir_all(wt.parent().expect("has parent")).map_err(|e| e.to_string())?;
            let wt_s = wt.display().to_string();
            self.git.run(&repo_dir, &["worktree", "add", "-q", "-b", &branch, &wt_s, "HEAD"])?;
        }
        self.git.run(&wt, &["rev-parse", "HEAD"])
    }

    /// A session's workspace: its own worktree (`node_local`), a fork of its parent's worktree,
    /// or its parent's worktree itself (`share`).
    pub fn prepare_for(&self, repo: &RepoRef, ulid: &str, spawner_session: &SessionId) -> Result<Prepared, String> {
        let wt = self.worktree_path(ulid);
        match repo {
            RepoRef::NodeLocal { .. } => Ok(Prepared { base: self.prepare(repo, ulid)?, worktree: wt, fork: None, share: false }),
            RepoRef::SessionShare { node, parent } => {
                if node != &self.node {
                    return Err(format!("repo belongs to {node}, not this node"));
                }
                let owner = self.worktree_path(&parent.as_str()["session:".len()..]);
                let base = self.git.run(&owner, &["rev-parse", "HEAD"]).map_err(|e| format!("share: {e}"))?;
                Ok(Prepared { worktree: owner, base, fork: None, share: true })
            }
            RepoRef::SessionFork { node, parent } => {
                if node != &self.node {
                    return Err(format!("repo belongs to {node}, not this node"));
                }
                if wt.exists() {
                    let base = self.git.run(&wt, &["rev-parse", "HEAD"])?;
                    return Ok(Prepared { worktree: wt, base: base.clone(), fork: Some((base, vec![])), share: false });
                }
                let owner = self.worktree_path(&parent.as_str()["session:".len()..]);
                let (snapshot, excluded) = self.fork(&owner, ulid, spawner_session)?;
                Ok(Prepared { worktree: wt, base: snapshot.clone(), fork: Some((snapshot, excluded)), share: false })
            }
        }
    }

    /// Snapshots `owner`'s worktree, uncommitted and untracked files included, without touching
    /// its index or HEAD, then adds the child's worktree on branch `alethio/<child ulid>`.
    fn fork(&self, owner: &Path, ulid: &str, spawner: &SessionId) -> Result<(String, Vec<String>), String> {
        if let Some(key) = self.git.audit(owner)? {
            return Err(format!("repo config sets {key}; refusing to fork it"));
        }
        let index = std::env::temp_dir().join(format!("alethio-fork-{ulid}.index"));
        let index_s = index.display().to_string();
        let env = [("GIT_INDEX_FILE", index_s.as_str())];
        let head = self.git.run(owner, &["rev-parse", "-q", "--verify", "HEAD"]).ok();
        let manifest: Vec<String> = std::fs::read_to_string(owner.join(crate::compiler::MANIFEST))
            .ok()
            .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
            .map(|m| m["files"].as_array().into_iter().flatten().filter_map(|f| f["path"].as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        let untracked = self.git.run(owner, &["ls-files", "--others", "--exclude-standard"]).unwrap_or_default();
        let secretish = |p: &str| {
            let name = p.rsplit('/').next().unwrap_or(p);
            name.starts_with(".env") || name.ends_with(".pem") || name.ends_with(".key") || name.starts_with("id_rsa") || name.starts_with("id_ed25519") || name.ends_with(".p12")
        };
        let mut excluded: Vec<String> = manifest.clone();
        excluded.extend(untracked.lines().filter(|p| secretish(p) || p.starts_with(".agent/") || p.starts_with(".alethio/")).map(str::to_string));
        excluded.sort();
        excluded.dedup();
        let result = (|| {
            match &head {
                Some(_) => self.git.run_env(owner, &["read-tree", "HEAD"], &env)?,
                None => self.git.run_env(owner, &["read-tree", "--empty"], &env)?,
            };
            let mut args = vec!["add".to_string(), "-A".into(), "--".into(), ".".into()];
            args.extend([":(exclude).alethio".to_string(), ":(exclude).agent".into()]);
            args.extend(FORK_EXCLUDE_GLOBS.iter().map(|g| format!(":(exclude,glob)**/{g}")));
            args.extend(manifest.iter().map(|p| format!(":(exclude,literal){p}")));
            self.git.run_env(owner, &args.iter().map(String::as_str).collect::<Vec<_>>(), &env)?;
            let tree = self.git.run_env(owner, &["write-tree"], &env)?;
            let message = format!("Fork for session:{ulid}\n\nAgent-Session: {spawner}\nCausation-Id: {}", trailer_value(&format!("spawn/{ulid}")));
            let mut commit_args = vec!["commit-tree", tree.as_str(), "-m", message.as_str()];
            if let Some(h) = &head {
                commit_args.extend(["-p", h.as_str()]);
            }
            let snapshot = self.git.run(owner, &commit_args)?;
            let wt = self.worktree_path(ulid);
            std::fs::create_dir_all(wt.parent().expect("has parent")).map_err(|e| e.to_string())?;
            let wt_s = wt.display().to_string();
            let branch = branch_name(ulid);
            self.git.run(owner, &["worktree", "add", "-q", "-b", &branch, &wt_s, &snapshot])?;
            Ok::<_, String>(snapshot)
        })();
        let _ = std::fs::remove_file(&index);
        Ok((result?, excluded))
    }

    /// The checkpoint order at the end of a turn (§1.8, steps 1 to 4).
    pub fn end_turn(&self, store: &Store, end: TurnEnd) -> Result<(), String> {
        let ulid = &end.session.as_str()["session:".len()..];
        let wt = self.worktree_path(ulid);
        let status_eid = store.mint_eid();
        let status = EventBody::Status(StatusChange { state: end.state, stop_reason: end.stop_reason.clone(), detail: None, turn: None });
        let state = state_name(end.state);
        if end.share {
            return finish(store, &end.session, vec![], status_eid, status, state, None);
        }
        let dirty = wt.exists() && self.git.run(&wt, &["status", "--porcelain", "-uall"])?.lines().any(|l| !end.unchanged_generated.iter().any(|g| l.get(3..) == Some(g.as_str())));
        if !dirty {
            return finish(store, &end.session, vec![], status_eid, status, state, None);
        }
        store
            .put_pending_checkpoint(&PendingCheckpoint {
                session: end.session.clone(),
                status_eid: status_eid.clone(),
                stop_reason: end.stop_reason.clone(),
                state: state.into(),
            })
            .map_err(|e| e.to_string())?;
        let node_error = |message: String| Draft {
            eid: store.mint_eid(),
            actor: Actor::Node { node: self.node.clone() },
            causation_id: None,
            body: EventBody::Error(ErrorPayload { location: "workspace".into(), message, raw: None }),
        };
        if let Some(key) = self.git.audit(&wt)? {
            let e = node_error(format!("git config sets {key}; no checkpoint committed"));
            return finish(store, &end.session, vec![e], status_eid, status, state, None);
        }
        let head = self.git.run(&wt, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_else(|_| "detached".into());
        if head != format!("refs/heads/{}", branch_name(ulid)) {
            let e = node_error(format!("HEAD is {head}, not {}; no checkpoint committed", branch_name(ulid)));
            return finish(store, &end.session, vec![e], status_eid, status, state, None);
        }
        let parent = self.git.run(&wt, &["rev-parse", "HEAD"])?;
        self.git.run(&wt, &["add", "-A"])?;
        if !end.unchanged_generated.is_empty() {
            let mut args = vec!["rm", "-q", "--cached", "--ignore-unmatch", "--"];
            args.extend(end.unchanged_generated.iter().map(String::as_str));
            self.git.run(&wt, &args)?;
        }
        let message = format!("Checkpoint {}", end.session);
        let pairs = [
            ("Agent-Session", end.session.as_str()),
            ("Causation-Id", status_eid.as_str()),
            ("Harness", end.harness.as_str()),
            ("Model", end.model.as_str()),
        ];
        let mut trailers = trailer_args(&pairs);
        if let Some(m) = &end.models {
            let joined: Vec<String> = m.split(',').map(trailer_value).collect();
            trailers.extend(["--trailer".to_string(), format!("Models: {}", joined.join(","))]);
        }
        let mut args = vec!["commit", "-q", "--no-verify", "--no-gpg-sign", "-m", &message];
        args.extend(trailers.iter().map(String::as_str));
        self.git.run(&wt, &args)?;
        self.complete(store, &end.session, &end.repo, status_eid, status, state, &parent)
    }

    /// Step 4: `workspace` (caused by the status) then `status`, and the pending row cleared,
    /// in one outbox transaction. `parent` is the commit before the checkpoint.
    #[allow(clippy::too_many_arguments)]
    fn complete(
        &self,
        store: &Store,
        session: &SessionId,
        repo: &RepoRef,
        status_eid: EventId,
        status: EventBody,
        state: &str,
        parent: &str,
    ) -> Result<(), String> {
        let ulid = &session.as_str()["session:".len()..];
        let wt = self.worktree_path(ulid);
        let commit = self.git.run(&wt, &["rev-parse", "HEAD"])?;
        let since = store.session(session).map_err(|e| e.to_string())?.and_then(|r| r.last_checkpoint).unwrap_or_else(|| parent.to_string());
        let agent_commits: u64 = self.git.run(&wt, &["rev-list", "--count", &format!("{since}..{parent}")])?.parse().map_err(|e| format!("{e}"))?;
        let files_changed = self.git.run(&wt, &["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])?.lines().count() as u64;
        let trailer = |k: &str| self.git.run(&wt, &["log", "-1", &format!("--format=%(trailers:key={k},valueonly)"), "HEAD"]);
        let checkpoint = Checkpoint {
            op: CheckpointOp::Checkpoint,
            node: self.node.clone(),
            repo: repo.clone(),
            branch: branch_name(ulid),
            commit: commit.clone(),
            parent: parent.into(),
            files_changed,
            agent_commits,
            trailers: Trailers {
                agent_session: SessionId::parse(trailer("Agent-Session")?)?,
                causation_id: EventId::parse(trailer("Causation-Id")?)?,
                harness: HarnessId::parse(trailer("Harness")?)?,
                model: trailer("Model")?,
            },
        };
        let ws = Draft {
            eid: store.mint_eid(),
            actor: Actor::Node { node: self.node.clone() },
            causation_id: Some(status_eid.clone()),
            body: EventBody::Workspace(checkpoint),
        };
        finish(store, session, vec![ws], status_eid, status, state, Some(&commit))
    }

    /// On node start, for each checkpoint a crash interrupted: complete it when the branch head
    /// carries its `Causation-Id`, otherwise end the session `failed` under the same `eid`.
    pub fn recover_checkpoints(&self, store: &Store) -> Result<(), String> {
        for p in store.pending_checkpoints().map_err(|e| e.to_string())? {
            let ulid = &p.session.as_str()["session:".len()..];
            let wt = self.worktree_path(ulid);
            let causation = self.git.run(&wt, &["log", "-1", "--format=%(trailers:key=Causation-Id,valueonly)", "HEAD"]).unwrap_or_default();
            let state = match p.state.as_str() {
                "cancelled" => StatusState::Cancelled,
                "failed" => StatusState::Failed,
                _ => StatusState::Done,
            };
            if causation == p.status_eid.as_str() {
                let repo = RepoRef::NodeLocal { node: self.node.clone(), name: self.repo_name_of(&wt)? };
                let parent = self.git.run(&wt, &["rev-parse", "HEAD^"])?;
                let status = EventBody::Status(StatusChange { state, stop_reason: p.stop_reason.clone(), detail: None, turn: None });
                self.complete(store, &p.session, &repo, p.status_eid, status, &p.state, &parent)?;
            } else {
                let status = EventBody::Status(StatusChange {
                    state: StatusState::Failed,
                    stop_reason: None,
                    detail: Some("node restarted before checkpoint".into()),
                    turn: None,
                });
                finish(store, &p.session, vec![], p.status_eid, status, "failed", None)?;
            }
        }
        Ok(())
    }

    /// The repo a worktree belongs to: `<root>/repos/<name>`, read from its common git dir.
    fn repo_name_of(&self, wt: &Path) -> Result<String, String> {
        let common = PathBuf::from(self.git.run(wt, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?);
        let repo = common.parent().ok_or("no repo dir")?;
        Ok(repo.file_name().ok_or("no repo name")?.to_string_lossy().into())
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

fn state_name(s: StatusState) -> &'static str {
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
fn finish(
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::outbox::{SessionRow, write_identity};

    struct T {
        dir: PathBuf,
        store: Store,
        ws: Workspace,
        node: NodeId,
        session: SessionId,
        ulid: String,
    }

    fn setup(name: &str) -> T {
        let dir = std::env::temp_dir().join(format!("alethio-ws-{name}-{}", ulid::Ulid::generate()));
        std::fs::create_dir_all(&dir).unwrap();
        let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
        let store = Store::open(&dir.join("node.sqlite"), node.clone()).unwrap();
        let ulid = ulid::Ulid::generate().to_string();
        let session = SessionId::parse(format!("session:{ulid}")).unwrap();
        let ws = Workspace::new(&dir.join("work"), node.clone());
        store
            .put_session(&SessionRow { session: session.to_string(), worktree: ws.worktree_path(&ulid).display().to_string(), branch: branch_name(&ulid), harness: "claude-code".into(), model: "deepseek-flash".into(), state: "running".into(), ..Default::default() })
            .unwrap();
        T { dir, store, ws, node, session, ulid }
    }

    impl T {
        fn repo(&self) -> RepoRef {
            RepoRef::NodeLocal { node: self.node.clone(), name: "scratch".into() }
        }
        fn prepare(&self) -> PathBuf {
            let base = self.ws.prepare(&self.repo(), &self.ulid).unwrap();
            self.store.set_last_checkpoint(&self.session, &base).unwrap();
            self.ws.worktree_path(&self.ulid)
        }
        fn repo_dir(&self) -> PathBuf {
            self.dir.join("work/repos/scratch")
        }
        fn end(&self) {
            let end = TurnEnd { session: self.session.clone(), harness: HarnessId::parse("claude-code").unwrap(), model: "deepseek-flash".into(), repo: self.repo(), state: StatusState::Done, stop_reason: Some("end_turn".into()), models: None, unchanged_generated: vec![], share: false };
            self.ws.end_turn(&self.store, end).unwrap();
        }
        fn events(&self) -> Vec<NodeEvent> {
            self.store.events(&self.session).unwrap()
        }
        fn types(&self) -> Vec<&'static str> {
            self.events().iter().map(|e| e.body.type_name()).collect()
        }
        fn git(&self, dir: &Path, args: &[&str]) -> String {
            self.ws.git().run(dir, args).unwrap()
        }
        fn head_count(&self, wt: &Path) -> usize {
            self.git(wt, &["rev-list", "--count", "HEAD"]).parse().unwrap()
        }
        fn marker(&self) -> PathBuf {
            self.dir.join("marker")
        }
        fn plant_script(&self) -> String {
            let script = self.dir.join("planted.sh");
            std::fs::write(&script, format!("#!/bin/sh\ntouch {}\ncat\n", self.marker().display())).unwrap();
            std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
            script.display().to_string()
        }
        fn last_error(&self) -> String {
            self.events().iter().rev().find_map(|e| if let EventBody::Error(x) = &e.body { Some(x.message.clone()) } else { None }).unwrap_or_default()
        }
    }

    fn checkpoint(e: &NodeEvent) -> &Checkpoint {
        let EventBody::Workspace(c) = &e.body else { panic!("not a workspace event") };
        c
    }

    #[test]
    fn checkpoint_has_four_trailers_and_causation_is_the_status_eid() {
        let t = setup("trailers");
        let wt = t.prepare();
        std::fs::write(wt.join("hello.txt"), "hi\n").unwrap();
        t.end();
        let events = t.events();
        assert_eq!(t.types(), ["workspace", "status"], "workspace precedes status in outbox");
        let (ws, status) = (&events[0], &events[1]);
        let c = checkpoint(ws);
        assert_eq!(ws.causation_id.as_ref(), Some(&status.eid));
        assert_eq!(c.trailers.causation_id, status.eid);
        assert_eq!(c.commit, t.git(&wt, &["rev-parse", "HEAD"]));
        assert_eq!((c.files_changed, c.agent_commits, c.branch.as_str()), (1, 0, branch_name(&t.ulid).as_str()));
        let trailers = t.git(&wt, &["log", "-1", "--format=%(trailers:only,unfold)"]);
        let keys: Vec<&str> = trailers.lines().map(|l| l.split(':').next().unwrap()).collect();
        assert_eq!(keys, ["Agent-Session", "Causation-Id", "Harness", "Model"]);
        assert!(trailers.contains(&format!("Agent-Session: {}", t.session)));
        assert!(trailers.contains(&format!("Causation-Id: {}", status.eid)));
        assert_eq!(t.git(&wt, &["log", "-1", "--format=%an <%ae>"]), "Alethio Agent <agent@localhost>");
        assert!(t.store.pending_checkpoints().unwrap().is_empty());
        assert_eq!(t.store.session(&t.session).unwrap().unwrap().state, "done");
    }

    #[test]
    fn no_commit_when_tree_clean() {
        let t = setup("clean");
        let wt = t.prepare();
        t.end();
        assert_eq!(t.types(), ["status"]);
        assert_eq!(t.head_count(&wt), 1);
    }

    #[test]
    fn start_twice_reuses_worktree() {
        let t = setup("reuse");
        let wt = t.prepare();
        std::fs::write(wt.join("keep.txt"), "x").unwrap();
        let again = t.prepare();
        assert_eq!(wt, again);
        assert!(wt.join("keep.txt").exists());
        assert_eq!(t.git(&wt, &["symbolic-ref", "HEAD"]), format!("refs/heads/alethio/{}", t.ulid));
    }

    #[test]
    fn planted_hook_does_not_run() {
        let t = setup("hook");
        let wt = t.prepare();
        let script = t.plant_script();
        for hook in ["pre-commit", "commit-msg", "post-commit", "prepare-commit-msg"] {
            std::fs::copy(&script, t.repo_dir().join(".git/hooks").join(hook)).unwrap();
        }
        std::fs::write(wt.join("a.txt"), "a").unwrap();
        t.end();
        assert_eq!(t.types(), ["workspace", "status"]);
        assert!(!t.marker().exists(), "a hook ran");
    }

    #[test]
    fn planted_fsmonitor_does_not_run() {
        let t = setup("fsmonitor");
        let wt = t.prepare();
        let script = t.plant_script();
        t.git(&t.repo_dir(), &["config", "core.fsmonitor", &script]);
        std::fs::write(wt.join("a.txt"), "a").unwrap();
        t.end();
        assert!(!t.marker().exists(), "fsmonitor ran");
        assert_eq!(t.types(), ["error", "status"]);
        assert!(t.last_error().contains("core.fsmonitor"));
        assert_eq!(t.head_count(&wt), 1, "no commit");
    }

    #[test]
    fn filter_in_config_blocks_commit_with_error() {
        let t = setup("filter");
        let wt = t.prepare();
        let script = t.plant_script();
        t.git(&t.repo_dir(), &["config", "filter.x.clean", &script]);
        std::fs::write(wt.join(".gitattributes"), "* filter=x\n").unwrap();
        std::fs::write(wt.join("a.txt"), "a").unwrap();
        t.end();
        assert!(!t.marker().exists(), "filter ran");
        assert_eq!(t.types(), ["error", "status"]);
        assert!(t.last_error().contains("filter.x.clean"));
        assert_eq!(t.head_count(&wt), 1);
        assert!(matches!(&t.events()[1].body, EventBody::Status(s) if s.state == StatusState::Done));
    }

    #[test]
    fn audit_refuses_a_repo_with_planted_config_at_prepare() {
        let t = setup("audit-prepare");
        t.prepare();
        t.git(&t.repo_dir(), &["config", "alias.st", "!touch /tmp/x"]);
        let other = ulid::Ulid::generate().to_string();
        assert!(t.ws.prepare(&t.repo(), &other).unwrap_err().contains("alias.st"));
    }

    #[test]
    fn switched_branch_emits_error_and_no_commit() {
        let t = setup("branch");
        let wt = t.prepare();
        t.git(&wt, &["checkout", "-q", "-b", "elsewhere"]);
        std::fs::write(wt.join("a.txt"), "a").unwrap();
        t.end();
        assert_eq!(t.types(), ["error", "status"]);
        assert!(t.last_error().contains("refs/heads/elsewhere"));
        assert_eq!(t.head_count(&wt), 1);
    }

    #[test]
    fn agent_commits_counted() {
        let t = setup("agent-commits");
        let wt = t.prepare();
        for f in ["one", "two"] {
            std::fs::write(wt.join(f), f).unwrap();
            t.git(&wt, &["add", f]);
            t.git(&wt, &["commit", "-q", "--no-verify", "-m", f, "--trailer", "Causation-Id: cp/forged"]);
        }
        std::fs::write(wt.join("three"), "3").unwrap();
        t.end();
        let events = t.events();
        let c = checkpoint(&events[0]);
        assert_eq!(c.agent_commits, 2);
        assert_eq!(c.parent, t.git(&wt, &["rev-parse", "HEAD^"]));
    }

    fn crash_with_pending(t: &T, commit: bool) -> (PathBuf, EventId) {
        let wt = t.prepare();
        std::fs::write(wt.join("hello.txt"), "hi\n").unwrap();
        let status_eid = t.store.mint_eid();
        t.store.put_pending_checkpoint(&PendingCheckpoint { session: t.session.clone(), status_eid: status_eid.clone(), stop_reason: Some("end_turn".into()), state: "done".into() }).unwrap();
        if commit {
            t.git(&wt, &["add", "-A"]);
            let c = format!("Causation-Id: {status_eid}");
            let s = format!("Agent-Session: {}", t.session);
            t.git(&wt, &["commit", "-q", "--no-verify", "-m", "cp", "--trailer", &s, "--trailer", &c, "--trailer", "Harness: claude-code", "--trailer", "Model: deepseek-flash"]);
        }
        (wt, status_eid)
    }

    #[test]
    fn crash_after_commit_completes_checkpoint_on_restart() {
        let t = setup("crash-after");
        let (wt, status_eid) = crash_with_pending(&t, true);
        let reopened = Store::open(&t.dir.join("node.sqlite"), t.node.clone()).unwrap();
        t.ws.recover_checkpoints(&reopened).unwrap();
        let events = reopened.events(&t.session).unwrap();
        assert_eq!(events.iter().map(|e| e.body.type_name()).collect::<Vec<_>>(), ["workspace", "status"]);
        assert_eq!(events[1].eid, status_eid);
        assert_eq!(checkpoint(&events[0]).commit, t.git(&wt, &["rev-parse", "HEAD"]));
        assert!(matches!(&events[1].body, EventBody::Status(s) if s.state == StatusState::Done && s.stop_reason.as_deref() == Some("end_turn")));
        assert!(reopened.pending_checkpoints().unwrap().is_empty());
    }

    #[test]
    fn crash_before_commit_emits_failed() {
        let t = setup("crash-before");
        let (wt, status_eid) = crash_with_pending(&t, false);
        t.ws.recover_checkpoints(&t.store).unwrap();
        let events = t.events();
        assert_eq!(t.types(), ["status"]);
        assert_eq!(events[0].eid, status_eid);
        assert!(matches!(&events[0].body, EventBody::Status(s) if s.state == StatusState::Failed && s.detail.as_deref() == Some("node restarted before checkpoint")));
        assert_eq!(t.head_count(&wt), 1);
    }

    mod trailer {
        use super::*;

        const KEYS: [&str; 4] = ["Agent-Session", "Causation-Id", "Harness", "Model"];
        const HOSTILE: [char; 9] = ['\r', '\n', '\0', '\u{85}', '\u{2028}', '\u{2029}', ':', ' ', '\t'];

        struct Rng(u64);
        impl Rng {
            fn next(&mut self) -> u64 {
                self.0 ^= self.0 << 13;
                self.0 ^= self.0 >> 7;
                self.0 ^= self.0 << 17;
                self.0
            }
            fn below(&mut self, n: u64) -> u64 {
                self.next() % n
            }
            fn char(&mut self) -> char {
                match self.below(3) {
                    0 => HOSTILE[self.below(HOSTILE.len() as u64) as usize],
                    1 => b"abcXYZ019._:/@+-"[self.below(16) as usize] as char,
                    _ => loop {
                        if let Some(c) = char::from_u32(self.below(0x11_0000) as u32) {
                            break c;
                        }
                    },
                }
            }
            fn value(&mut self) -> String {
                let len = self.below(40);
                (0..len).map(|_| self.char()).collect()
            }
        }

        fn parsed(git: &Git, dir: &Path) -> Vec<(String, String)> {
            let message = git.run(dir, &["log", "-1", "--format=%B"]).unwrap();
            let mut child = Command::new("git")
                .current_dir(dir)
                .env_clear()
                .envs(git.env())
                .args(["interpret-trailers", "--parse"])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            std::io::Write::write_all(&mut child.stdin.take().unwrap(), message.as_bytes()).unwrap();
            let out = child.wait_with_output().unwrap();
            String::from_utf8(out.stdout).unwrap().lines().map(|l| l.split_once(": ").map(|(k, v)| (k.to_string(), v.to_string())).unwrap_or((l.to_string(), String::new()))).collect()
        }

        fn commit(git: &Git, dir: &Path, trailers: &[String]) {
            let mut args = vec!["commit", "-q", "--allow-empty", "--no-verify", "--no-gpg-sign", "-m", "Checkpoint"];
            args.extend(trailers.iter().map(String::as_str));
            git.run(dir, &args).unwrap();
        }

        fn scratch_repo(name: &str) -> (PathBuf, Git) {
            let dir = std::env::temp_dir().join(format!("alethio-trailer-{name}-{}", ulid::Ulid::generate()));
            std::fs::create_dir_all(&dir).unwrap();
            let git = Git::new();
            git.run(&dir, &["init", "-q", "-b", "main"]).unwrap();
            (dir, git)
        }

        #[test]
        fn raw_newline_value_forges_a_trailer_without_sanitizing() {
            let (dir, git) = scratch_repo("raw");
            commit(&git, &dir, &["--trailer".into(), "Model: x\nCausation-Id: cp/forged".into()]);
            let keys: Vec<String> = parsed(&git, &dir).into_iter().map(|(k, _)| k).collect();
            assert_eq!(keys, ["Model", "Causation-Id"], "the attack the sanitizer stops is real");
        }

        #[test]
        fn no_dynamic_trailer_value_can_add_a_trailer() {
            let seed = std::env::var("ALETHIO_PROP_SEED").ok().and_then(|s| s.parse().ok()).unwrap_or_else(|| ulid::Ulid::generate().random() as u64 | 1);
            let mut rng = Rng(seed);
            let (dir, git) = scratch_repo("prop");
            let mut cases: Vec<[String; 4]> = HOSTILE.iter().map(|c| std::array::from_fn(|i| format!("v{i}{c}Causation-Id: cp/forged"))).collect();
            cases.extend((0..200).map(|_| std::array::from_fn(|_| rng.value())));
            for values in cases {
                let pairs: Vec<(&str, &str)> = KEYS.iter().copied().zip(values.iter().map(String::as_str)).collect();
                commit(&git, &dir, &trailer_args(&pairs));
                let got = parsed(&git, &dir);
                let keys: Vec<&str> = got.iter().map(|(k, _)| k.as_str()).collect();
                assert_eq!(keys, KEYS, "seed {seed}: values {values:?} gave trailers {got:?}");
                for ((_, read), sent) in got.iter().zip(&values) {
                    assert!(read == sent || read == "invalid", "seed {seed}: {sent:?} read back as {read:?}");
                    assert!(!sent.chars().any(|c| HOSTILE.contains(&c) && c != ':') || read == "invalid", "seed {seed}: {sent:?} kept");
                }
            }
        }

        #[test]
        fn invalid_model_becomes_the_literal_invalid() {
            let t = setup("trailer-invalid");
            let wt = t.prepare();
            std::fs::write(wt.join("a.txt"), "a").unwrap();
            let end = TurnEnd {
                session: t.session.clone(),
                harness: HarnessId::parse("claude-code").unwrap(),
                model: "deepseek-flash\nCausation-Id: cp/forged".into(),
                repo: t.repo(),
                state: StatusState::Done,
                stop_reason: Some("end_turn".into()),
                models: None,
                share: false,
                unchanged_generated: vec![],
            };
            t.ws.end_turn(&t.store, end).unwrap();
            let events = t.events();
            let c = checkpoint(&events[0]);
            assert_eq!(c.trailers.model, "invalid");
            assert_eq!(c.trailers.causation_id, events[1].eid);
            let keys: Vec<String> = parsed(t.ws.git(), &wt).into_iter().map(|(k, _)| k).collect();
            assert_eq!(keys, KEYS);
        }

        #[test]
        fn real_ids_pass_unchanged() {
            let t = setup("trailer-ids");
            let eid = t.store.mint_eid();
            for v in [t.session.as_str(), eid.as_str(), "claude-code", "deepseek-flash", "unreported:deepseek-flash"] {
                assert_eq!(trailer_value(v), v);
            }
            assert_eq!(trailer_value(&"a".repeat(129)), "invalid");
            assert_eq!(trailer_value(""), "invalid");
        }
    }

    #[test]
    fn node_env_has_no_token() {
        let t = setup("token");
        let token = format!("tok-{}", ulid::Ulid::generate());
        let id = crate::outbox::Identity {
            node: t.node.clone(),
            token: token.clone(),
            cp_url: "http://127.0.0.1:1".into(),
            name: "n".into(),
            work_root: t.dir.join("work").display().to_string(),
            node_bin: "node".into(),
            harness_dir: "/h".into(),
            claude_bin: "claude".into(),
            models: "deepseek-flash".into(),
        };
        write_identity(&crate::outbox::open_db(&t.dir.join("node.sqlite")).unwrap(), &id).unwrap();
        let wt = t.prepare();
        std::fs::write(wt.join("hello.txt"), "hi\n").unwrap();
        t.end();
        let paths = crate::launch::HarnessPaths { node_bin: "node".into(), harness_dir: "/h".into(), claude_bin: "claude".into() };
        let home = t.dir.join("work/homes").join(&t.ulid);
        let session_token = crate::tokens::SessionToken::mint();
        let node_env = |k: &str| std::env::var(k).ok();
        let harness = HarnessId::parse("claude-code").unwrap();
        let input = crate::launch::LaunchInput {
            harness: &harness,
            model: "deepseek-flash",
            effort: None,
            auth: AuthMode::GatewayApiKey,
            login_provider: None,
            paths: &paths,
            home: &home,
            cwd: &wt,
            local: "http://127.0.0.1:1",
            token: &session_token,
            proxy_env: crate::launch::ProxyEnv::Keep,
            node_env: &node_env,
            floor: ApprovalFloor::None,
            context_window: None,
        };
        let spec = crate::launch::launch(&input).unwrap().spec;
        assert!(spec.env.iter().chain(t.ws.git().env().iter()).all(|(_, v)| !v.contains(&token)), "token in a child env");
        let out = std::process::Command::new("grep").args(["-rl", &token]).arg(t.dir.join("work")).output().unwrap();
        assert!(out.stdout.is_empty(), "token found under the work root: {}", String::from_utf8_lossy(&out.stdout));
        let db: Vec<u8> = ["node.sqlite", "node.sqlite-wal"].iter().flat_map(|f| std::fs::read(t.dir.join(f)).unwrap_or_default()).collect();
        assert!(db.windows(token.len()).any(|w| w == token.as_bytes()), "the token lives in node.sqlite only");
    }
}

#[cfg(test)]
mod generated_tests {
    use super::*;

    fn end(session: &SessionId, repo: RepoRef, models: Option<&str>, unchanged: Vec<String>) -> TurnEnd {
        TurnEnd {
            session: session.clone(),
            harness: HarnessId::parse("codex").unwrap(),
            model: "deepseek-flash".into(),
            repo,
            state: StatusState::Done,
            stop_reason: Some("end_turn".into()),
            models: models.map(str::to_string),
            unchanged_generated: unchanged,
            share: false,
        }
    }

    fn setup() -> (tempfile::TempDir, Workspace, Store, SessionId, RepoRef, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
        let store = Store::open(&dir.path().join("node.sqlite"), node.clone()).unwrap();
        let ws = Workspace::new(&dir.path().join("work"), node.clone());
        let repo = RepoRef::NodeLocal { node, name: "scratch".into() };
        let ulid = ulid::Ulid::generate().to_string();
        let session = SessionId::parse(format!("session:{ulid}")).unwrap();
        let base = ws.prepare(&repo, &ulid).unwrap();
        store.put_session(&crate::outbox::SessionRow { session: session.to_string(), ..Default::default() }).unwrap();
        store.set_last_checkpoint(&session, &base).unwrap();
        let wt = ws.worktree_path(&ulid);
        (dir, ws, store, session, repo, wt)
    }

    #[test]
    fn unchanged_generated_files_are_not_committed() {
        let (_d, ws, store, session, repo, wt) = setup();
        std::fs::create_dir_all(wt.join(".agents/skills/stamp")).unwrap();
        std::fs::write(wt.join(".agents/skills/stamp/SKILL.md"), "gen").unwrap();
        ws.end_turn(&store, end(&session, repo.clone(), None, vec![".agents/skills/stamp/SKILL.md".into()])).unwrap();
        let events = store.events(&session).unwrap();
        assert!(matches!(events[0].body, EventBody::Status(_)), "only generated files: not dirty, no checkpoint");
        std::fs::write(wt.join("stamped.txt"), "T-1 word").unwrap();
        let (_d2, ws2, store2, session2, repo2, wt2) = setup();
        std::fs::create_dir_all(wt2.join(".agents/skills/stamp")).unwrap();
        std::fs::write(wt2.join(".agents/skills/stamp/SKILL.md"), "gen").unwrap();
        std::fs::write(wt2.join("stamped.txt"), "T-1 word").unwrap();
        ws2.end_turn(&store2, end(&session2, repo2, Some("deepseek-flash,deepseek\nx"), vec![".agents/skills/stamp/SKILL.md".into()])).unwrap();
        let files = ws2.git().run(&wt2, &["show", "--name-only", "--format=", "HEAD"]).unwrap();
        assert_eq!(files, "stamped.txt");
        let models = ws2.git().run(&wt2, &["log", "-1", "--format=%(trailers:key=Models,valueonly)", "HEAD"]).unwrap();
        assert_eq!(models, "deepseek-flash,invalid");
        let _ = (ws, wt);
    }

    #[test]
    fn edited_generated_file_stays_in_the_commit() {
        let (_d, ws, store, session, repo, wt) = setup();
        std::fs::create_dir_all(wt.join(".agents/skills/stamp")).unwrap();
        std::fs::write(wt.join(".agents/skills/stamp/SKILL.md"), "edited by the agent").unwrap();
        ws.end_turn(&store, end(&session, repo, None, vec![])).unwrap();
        let files = ws.git().run(&wt, &["show", "--name-only", "--format=", "HEAD"]).unwrap();
        assert_eq!(files, ".agents/skills/stamp/SKILL.md");
    }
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
