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
}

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
        let out = Command::new("git")
            .current_dir(dir)
            .env_clear()
            .envs(self.env())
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
        let RepoRef::NodeLocal { node, name } = repo;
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

    /// The checkpoint order at the end of a turn (§1.8, steps 1 to 4).
    pub fn end_turn(&self, store: &Store, end: TurnEnd) -> Result<(), String> {
        let ulid = &end.session.as_str()["session:".len()..];
        let wt = self.worktree_path(ulid);
        let status_eid = store.mint_eid();
        let status = EventBody::Status(StatusChange { state: end.state, stop_reason: end.stop_reason.clone(), detail: None });
        let state = state_name(end.state);
        let dirty = wt.exists() && !self.git.run(&wt, &["status", "--porcelain"])?.is_empty();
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
        let t = |k: &str, v: &str| format!("{k}: {v}");
        let message = format!("Checkpoint {}", end.session);
        self.git.run(
            &wt,
            &[
                "commit",
                "-q",
                "--no-verify",
                "--no-gpg-sign",
                "-m",
                &message,
                "--trailer",
                &t("Agent-Session", end.session.as_str()),
                "--trailer",
                &t("Causation-Id", status_eid.as_str()),
                "--trailer",
                &t("Harness", end.harness.as_str()),
                "--trailer",
                &t("Model", &end.model),
            ],
        )?;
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
                let status = EventBody::Status(StatusChange { state, stop_reason: p.stop_reason.clone(), detail: None });
                self.complete(store, &p.session, &repo, p.status_eid, status, &p.state, &parent)?;
            } else {
                let status = EventBody::Status(StatusChange {
                    state: StatusState::Failed,
                    stop_reason: None,
                    detail: Some("node restarted before checkpoint".into()),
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

fn state_name(s: StatusState) -> &'static str {
    match s {
        StatusState::Queued => "queued",
        StatusState::Starting => "starting",
        StatusState::Running => "running",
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
            let end = TurnEnd { session: self.session.clone(), harness: HarnessId::parse("claude-code").unwrap(), model: "deepseek-flash".into(), repo: self.repo(), state: StatusState::Done, stop_reason: Some("end_turn".into()) };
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
        let spec = crate::launch::launch(&HarnessId::parse("claude-code").unwrap(), "deepseek-flash", &paths, &home, &wt, |k| std::env::var(k).ok()).unwrap();
        assert!(spec.env.iter().chain(t.ws.git().env().iter()).all(|(_, v)| !v.contains(&token)), "token in a child env");
        let out = std::process::Command::new("grep").args(["-rl", &token]).arg(t.dir.join("work")).output().unwrap();
        assert!(out.stdout.is_empty(), "token found under the work root: {}", String::from_utf8_lossy(&out.stdout));
        let db: Vec<u8> = ["node.sqlite", "node.sqlite-wal"].iter().flat_map(|f| std::fs::read(t.dir.join(f)).unwrap_or_default()).collect();
        assert!(db.windows(token.len()).any(|w| w == token.as_bytes()), "the token lives in node.sqlite only");
    }
}
