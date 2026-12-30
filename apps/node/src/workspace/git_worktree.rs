//! The `git-worktree` provider (M1 to M3): one worktree per session of a node-local repo.

use std::path::{Path, PathBuf};
#[cfg(test)]
use std::process::Command;

use alethio_protocol::*;

use crate::hub::trust::sha256_hex;
use super::{Git, Prepared, TurnEnd, branch_name, finish, report_changed_generated, state_name, trailer_args, trailer_value};
use crate::outbox::{Draft, PendingCheckpoint, Store};

/// Sends the checkpoint of a private clone to where the parent can reach it, run after the commit
/// and before its event.
pub type Publish<'a> = dyn Fn(&Path) -> Result<PushedRef, String> + 'a;

/// How much of a failed push's message reaches the session's log.
const PUSH_ERROR_MAX: usize = 500;

/// Untracked files that look like secrets never enter a fork (M3 §1.12).
const FORK_EXCLUDE_GLOBS: [&str; 6] = [".env*", "*.pem", "*.key", "id_rsa*", "id_ed25519*", "*.p12"];

pub struct Workspace {
    root: PathBuf,
    node: NodeId,
    git: Git,
}

impl Workspace {
    pub fn new(root: &Path, node: NodeId) -> Workspace {
        Workspace { root: root.to_path_buf(), node, git: Git::rooted(root) }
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
            self.git.record_anchors(&wt, None)?;
        }
        self.git.run(&wt, &["rev-parse", "HEAD"])
    }

    /// A session's workspace: its own worktree (`node_local`), a fork of its parent's worktree,
    /// or its parent's worktree itself (`share`).
    pub fn prepare_for(&self, repo: &RepoRef, ulid: &str, spawner_session: &SessionId) -> Result<Prepared, String> {
        let wt = self.worktree_path(ulid);
        match repo {
            RepoRef::Remote { .. } | RepoRef::Container { .. } | RepoRef::Dolt { .. } => Err(format!("workspace provider {:?} is not available on this node", repo.provider())),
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
        let (snapshot, excluded) = self.snapshot(owner, &format!("spawn/{ulid}"), &format!("Fork for session:{ulid}"), spawner)?;
        let wt = self.worktree_path(ulid);
        std::fs::create_dir_all(wt.parent().expect("has parent")).map_err(|e| e.to_string())?;
        let wt_s = wt.display().to_string();
        let branch = branch_name(ulid);
        self.git.run(owner, &["worktree", "add", "-q", "-b", &branch, &wt_s, &snapshot])?;
        self.git.record_anchors(&wt, None)?;
        Ok((snapshot, excluded))
    }

    /// The M3 fork snapshot (M3 §1.12): a commit of `owner`'s worktree built in a temporary index,
    /// leaving out the compiler's files, `.agent/`, `.alethio/` and secret-looking untracked
    /// files. Returns the commit and the paths left out.
    pub fn snapshot(&self, owner: &Path, causation: &str, subject: &str, spawner: &SessionId) -> Result<(String, Vec<String>), String> {
        if let Some(key) = self.git.audit(owner)? {
            return Err(format!("repo config sets {key}; refusing to fork it"));
        }
        let index = std::env::temp_dir().join(format!("alethio-fork-{}.index", ulid::Ulid::generate()));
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
            args.extend(self.gitlink_excludes(owner, &env)?);
            args.extend(FORK_EXCLUDE_GLOBS.iter().map(|g| format!(":(exclude,glob)**/{g}")));
            args.extend(manifest.iter().map(|p| format!(":(exclude,literal){p}")));
            self.git.run_env(owner, &args.iter().map(String::as_str).collect::<Vec<_>>(), &env)?;
            let tree = self.git.run_env(owner, &["write-tree"], &env)?;
            let message = format!("{subject}\n\nAgent-Session: {spawner}\nCausation-Id: {}", trailer_value(causation));
            let mut commit_args = vec!["commit-tree", tree.as_str(), "-m", message.as_str()];
            if let Some(h) = &head {
                commit_args.extend(["-p", h.as_str()]);
            }
            self.git.run(owner, &commit_args)
        })();
        let _ = std::fs::remove_file(&index);
        Ok((result?, excluded))
    }

    /// The checkpoint order at the end of a turn (§1.8, steps 1 to 4).
    pub fn end_turn(&self, store: &Store, end: TurnEnd) -> Result<Option<Checkpoint>, String> {
        self.end_turn_with(store, end, None)
    }

    /// [`Self::end_turn`] with `publish` run between the commit and the `workspace` event, so the
    /// event can name where the commit went (the repo provider's push). With `publish` the
    /// worktree is a private clone: whatever the agent did there must end up published, or an
    /// `error` event says why not.
    pub fn end_turn_with(&self, store: &Store, end: TurnEnd, publish: Option<&Publish<'_>>) -> Result<Option<Checkpoint>, String> {
        let ulid = &end.session.as_str()["session:".len()..];
        let wt = self.worktree_path(ulid);
        let status_eid = store.mint_eid();
        let status = EventBody::Status(StatusChange { state: end.state, stop_reason: end.stop_reason.clone(), detail: None, turn: None, login: None });
        let state = state_name(end.state);
        if end.share {
            return finish(store, &end.session, vec![], status_eid, status, state, None).map(|_| None);
        }
        let give_up = |why: String| {
            let e = self.node_error(store, why);
            finish(store, &end.session, vec![e], status_eid.clone(), status.clone(), state, None).map(|_| None)
        };
        let refused = |key: String| give_up(format!("git config sets {key}; no checkpoint committed"));
        let report_changed = || report_changed_generated(store, &end.session, &wt, &end.generated);
        if wt.exists() && let Some(key) = self.git.audit(&wt)? {
            report_changed();
            return refused(key);
        }
        if publish.is_some() && !wt.exists() {
            return give_up("the working copy is gone; nothing was returned".into());
        }
        let branch = branch_name(ulid);
        let last = store.session(&end.session).map_err(|e| e.to_string())?.and_then(|r| r.last_checkpoint);
        let mut moved = false;
        if publish.is_some() {
            if let Err(why) = self.return_to_branch(&wt, &branch) {
                report_changed();
                return give_up(why);
            }
            moved = last.as_deref().is_some_and(|l| self.git.run(&wt, &["rev-parse", "HEAD"]).is_ok_and(|head| head != l));
        }
        // Read on the HEAD that is returned: a switch of branches can bring generated files back.
        report_changed();
        let unchanged: Vec<&str> = end.generated.iter().filter(|(p, sha)| std::fs::read(wt.join(p)).is_ok_and(|b| &sha256_hex(&b) == sha)).map(|(p, _)| p.as_str()).collect();
        let dirty = wt.exists()
            && self
                .git
                .run(&wt, &["status", "--porcelain", "-uall", "--ignore-submodules=all"])?
                .lines()
                .any(|l| !unchanged.iter().any(|g| l.get(3..) == Some(g)));
        // Read against the HEAD that is returned: a merge the agent left open is completed by the
        // checkpoint commit, which then holds the merged branch.
        let stray_notes = || -> Result<Vec<String>, String> {
            if publish.is_none() {
                return Ok(vec![]);
            }
            let stray = self.stray_refs(&wt, last.as_deref())?;
            Ok(stray.into_iter().map(|s| format!("{s} also has commits that are not on {branch}; they stayed on its machine")).collect())
        };
        if !dirty && !moved {
            let before = stray_notes()?.into_iter().map(|n| self.node_error(store, n)).collect();
            return finish(store, &end.session, before, status_eid, status, state, None).map(|_| None);
        }
        store
            .put_pending_checkpoint(&PendingCheckpoint {
                session: end.session.clone(),
                status_eid: status_eid.clone(),
                stop_reason: end.stop_reason.clone(),
                state: state.into(),
            })
            .map_err(|e| e.to_string())?;
        let head = self.git.run(&wt, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_else(|_| "detached".into());
        if head != format!("refs/heads/{branch}") {
            let e = self.node_error(store, format!("HEAD is {head}, not {branch}; no checkpoint committed"));
            return finish(store, &end.session, vec![e], status_eid, status, state, None).map(|_| None);
        }
        let parent = self.git.run(&wt, &["rev-parse", "HEAD"])?;
        let mut add = vec!["add".to_string(), "-A".into(), "--".into(), ".".into()];
        add.extend(self.gitlink_excludes(&wt, &[])?);
        self.git.run(&wt, &add.iter().map(String::as_str).collect::<Vec<_>>())?;
        if !unchanged.is_empty() {
            let mut args = vec!["rm", "-q", "--cached", "--ignore-unmatch", "--"];
            args.extend(&unchanged);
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
        // The agent may have committed everything itself; the checkpoint still marks the end.
        if publish.is_some() {
            args.push("--allow-empty");
        }
        if let Some(key) = self.commit_audited(&wt, &args)? {
            return refused(key);
        }
        let mut notes = stray_notes()?;
        let pushed = match publish.map(|p| p(&wt)) {
            Some(Ok(pushed)) => Some(pushed),
            Some(Err(e)) => {
                let e: String = e.chars().take(PUSH_ERROR_MAX).collect();
                notes.push(format!("push of {branch} failed: {e}"));
                None
            }
            None => None,
        };
        let before = notes.into_iter().map(|n| self.node_error(store, n)).collect();
        self.complete(store, &end.session, &end.repo, before, status_eid, status, state, &parent, pushed).map(Some)
    }

    /// Puts HEAD on `branch` when that loses no commit and no change.
    fn return_to_branch(&self, wt: &Path, branch: &str) -> Result<(), String> {
        let full = format!("refs/heads/{branch}");
        let head = self.git.run(wt, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_else(|_| "detached".into());
        if head == full {
            return Ok(());
        }
        let contains = |ancestor: &str, of: &str| self.git.run(wt, &["merge-base", "--is-ancestor", ancestor, of]).is_ok();
        let missing = self.git.run(wt, &["rev-parse", "-q", "--verify", &full]).is_err();
        let checkout: &[&str] = if missing || contains(&full, "HEAD") {
            &["checkout", "-q", "-B", branch]
        } else if contains("HEAD", &full) {
            &["checkout", "-q", branch]
        } else {
            return Err(format!("HEAD is {head}, and {branch} has commits it does not; nothing was committed or returned"));
        };
        self.git.run(wt, checkout).map(|_| ()).map_err(|e| format!("HEAD is {head}, and {branch} could not be checked out; nothing was committed or returned: {e}"))
    }

    /// The agent's other branches and its stash that hold commits neither on HEAD, nor at `last`,
    /// nor on the remote.
    fn stray_refs(&self, wt: &Path, last: Option<&str>) -> Result<Vec<String>, String> {
        let refs = self.git.run(wt, &["for-each-ref", "--format=%(refname)", "refs/heads", "refs/stash"])?;
        let mut stray = Vec::new();
        for r in refs.lines() {
            let mut args = vec!["rev-list", "--count", r, "--not", "HEAD"];
            args.extend(last);
            args.push("--remotes");
            if self.git.run(wt, &args)? != "0" {
                stray.push(r.strip_prefix("refs/heads/").map_or_else(|| "the stash".into(), |b| format!("branch {b}")));
            }
        }
        Ok(stray)
    }

    /// Pathspecs that leave the index's gitlinks out of `add -A`. Staging a gitlink makes git
    /// check the nested repo for changes in a child `git status`, which reads that repo's own
    /// config (filters included). A nested repo keeps the commit the index already names.
    fn gitlink_excludes(&self, wt: &Path, env: &[(&str, &str)]) -> Result<Vec<String>, String> {
        let staged = self.git.run_env(wt, &["ls-files", "-s", "-z"], env)?;
        Ok(staged
            .split('\0')
            .filter(|e| e.starts_with("160000 "))
            .filter_map(|e| e.split_once('\t'))
            .map(|(_, path)| format!(":(exclude,literal){path}"))
            .collect())
    }

    /// `git commit` after a last audit; the refusing key, if any, and no commit.
    fn commit_audited(&self, wt: &Path, args: &[&str]) -> Result<Option<String>, String> {
        if let Some(key) = self.git.audit(wt)? {
            return Ok(Some(key));
        }
        self.git.run(wt, args)?;
        Ok(None)
    }

    fn node_error(&self, store: &Store, message: String) -> Draft {
        Draft {
            eid: store.mint_eid(),
            actor: Actor::Node { node: self.node.clone() },
            causation_id: None,
            body: EventBody::Error(ErrorPayload { location: "workspace".into(), message, raw: None }),
        }
    }

    /// Step 4: `before`, `workspace` (caused by the status) then `status`, and the pending row
    /// cleared, in one outbox transaction. `parent` is the commit before the checkpoint.
    #[allow(clippy::too_many_arguments)]
    fn complete(
        &self,
        store: &Store,
        session: &SessionId,
        repo: &RepoRef,
        mut before: Vec<Draft>,
        status_eid: EventId,
        status: EventBody,
        state: &str,
        parent: &str,
        pushed: Option<PushedRef>,
    ) -> Result<Checkpoint, String> {
        let ulid = &session.as_str()["session:".len()..];
        let wt = self.worktree_path(ulid);
        let commit = self.git.run(&wt, &["rev-parse", "HEAD"])?;
        let since = store.session(session).map_err(|e| e.to_string())?.and_then(|r| r.last_checkpoint).unwrap_or_else(|| parent.to_string());
        let agent_commits: u64 = self.git.run(&wt, &["rev-list", "--count", &format!("{since}..{parent}")])?.parse().map_err(|e| format!("{e}"))?;
        let files_changed = self.git.run(&wt, &["diff", "--name-only", "--no-ext-diff", "--no-renames", &since, "HEAD"])?.lines().count() as u64;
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
            vcs: None,
            pushed,
        };
        let ws = Draft {
            eid: store.mint_eid(),
            actor: Actor::Node { node: self.node.clone() },
            causation_id: Some(status_eid.clone()),
            body: EventBody::Workspace(checkpoint.clone()),
        };
        before.push(ws);
        finish(store, session, before, status_eid, status, state, Some(&commit)).map(|_| checkpoint)
    }

    /// On node start, for each checkpoint a crash interrupted: complete it when the branch head
    /// carries its `Causation-Id`, otherwise end the session `failed` under the same `eid`.
    pub fn recover_checkpoints(&self, store: &Store) -> Result<(), String> {
        for p in store.pending_checkpoints().map_err(|e| e.to_string())? {
            let ulid = &p.session.as_str()["session:".len()..];
            let wt = self.worktree_path(ulid);
            let refusal = if wt.exists() { self.git.audit(&wt).map(|k| k.map(|k| format!("git config sets {k}"))).unwrap_or_else(Some) } else { None };
            if let Some(why) = refusal {
                let e = self.node_error(store, format!("{why}; recovery refused"));
                let status = EventBody::Status(StatusChange { state: StatusState::Failed, stop_reason: None, detail: Some(why), turn: None, login: None });
                finish(store, &p.session, vec![e], p.status_eid, status, "failed", None)?;
                continue;
            }
            let causation = self.git.run(&wt, &["log", "-1", "--format=%(trailers:key=Causation-Id,valueonly)", "HEAD"]).unwrap_or_default();
            let state = match p.state.as_str() {
                "cancelled" => StatusState::Cancelled,
                "failed" => StatusState::Failed,
                _ => StatusState::Done,
            };
            if causation == p.status_eid.as_str() {
                let parent = self.git.run(&wt, &["rev-parse", "HEAD^"])?;
                let mut before = vec![];
                // A clone of the repo remote records its origin. Nothing is pushed here: the node is
                // still starting, so the parent is told the branch did not arrive.
                let repo = match self.git.anchors(&wt)?.and_then(|a| a.origin) {
                    Some(origin) => {
                        let (_, name) = origin.rsplit_once("/git/").ok_or_else(|| format!("origin {origin} names no repo"))?;
                        let base = store.session(&p.session).map_err(|e| e.to_string())?.and_then(|r| r.last_checkpoint).unwrap_or_else(|| parent.clone());
                        before.push(self.node_error(store, format!("this machine restarted before {} was pushed", branch_name(ulid))));
                        RepoRef::Remote { repo: RepoName::parse(name)?, base: RepoBase::Commit(Sha1::parse(base)?) }
                    }
                    None => RepoRef::NodeLocal { node: self.node.clone(), name: self.repo_name_of(&wt)? },
                };
                let status = EventBody::Status(StatusChange { state, stop_reason: p.stop_reason.clone(), detail: None, turn: None, login: None });
                self.complete(store, &p.session, &repo, before, p.status_eid, status, &p.state, &parent, None)?;
            } else {
                let status = EventBody::Status(StatusChange {
                    state: StatusState::Failed,
                    stop_reason: None,
                    detail: Some("node restarted before checkpoint".into()),
                    turn: None,
                    login: None,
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

    impl Drop for T {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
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
            let end = TurnEnd { session: self.session.clone(), harness: HarnessId::parse("claude-code").unwrap(), model: "deepseek-flash".into(), repo: self.repo(), state: StatusState::Done, stop_reason: Some("end_turn".into()), models: None, generated: vec![], share: false };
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
    fn a_local_session_clean_after_its_own_commit_gives_only_status() {
        let t = setup("local-own-commit");
        let wt = t.prepare();
        t.git(&wt, &["commit", "-q", "--no-verify", "--allow-empty", "-m", "own"]);
        t.end();
        assert_eq!(t.types(), ["status"]);
        assert_eq!(t.head_count(&wt), 2);
    }

    #[test]
    fn a_clone_recovered_after_a_restart_is_reported_as_remote_and_not_pushed() {
        let t = setup("recover-clone");
        let wt = t.ws.worktree_path(&t.ulid);
        std::fs::create_dir_all(&wt).unwrap();
        Git::new().run(&wt, &["init", "-q", "-b", &branch_name(&t.ulid)]).unwrap();
        t.ws.git().record_anchors(&wt, Some("http://127.0.0.1:1/git/app")).unwrap();
        t.git(&wt, &["commit", "-q", "--no-verify", "--allow-empty", "-m", "base"]);
        let base = t.git(&wt, &["rev-parse", "HEAD"]);
        t.store.set_last_checkpoint(&t.session, &base).unwrap();
        let status_eid = t.store.mint_eid();
        t.store.put_pending_checkpoint(&PendingCheckpoint { session: t.session.clone(), status_eid: status_eid.clone(), stop_reason: None, state: "done".into() }).unwrap();
        let trailers = [format!("Agent-Session: {}", t.session), format!("Causation-Id: {status_eid}"), "Harness: claude-code".into(), "Model: deepseek-flash".into()];
        let mut args = vec!["commit", "-q", "--no-verify", "--allow-empty", "-m", "cp"];
        args.extend(trailers.iter().flat_map(|x| ["--trailer", x.as_str()]));
        t.git(&wt, &args);

        t.ws.recover_checkpoints(&t.store).unwrap();
        assert_eq!(t.types(), ["error", "workspace", "status"]);
        assert_eq!(t.last_error(), format!("this machine restarted before alethio/{} was pushed", t.ulid));
        let events = t.events();
        let c = checkpoint(&events[1]);
        assert_eq!(c.repo, RepoRef::Remote { repo: RepoName::parse("app").unwrap(), base: RepoBase::Commit(Sha1::parse(base).unwrap()) });
        assert_eq!(c.pushed, None);
    }

    fn plain_git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git").current_dir(dir).env("GIT_CONFIG_GLOBAL", "/dev/null").args(args).output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[test]
    fn a_rewritten_git_pointer_commondir_or_gitdir_is_ignored_by_the_nodes_git() {
        for variant in ["pointer", "commondir", "gitdir"] {
            let t = setup(variant);
            let wt = t.prepare();
            let script = t.plant_script();
            let decoy = t.dir.join("decoy");
            std::fs::create_dir_all(&decoy).unwrap();
            t.git(&decoy, &["init", "-q", "-b", "main"]);
            t.git(&decoy, &["commit", "-q", "--no-verify", "--allow-empty", "-m", "decoy"]);
            t.git(&decoy, &["config", "core.fsmonitor", &script]);
            let real_head = t.git(&wt, &["rev-parse", "HEAD"]);
            let decoy_head = t.git(&decoy, &["rev-parse", "HEAD"]);
            assert_ne!(real_head, decoy_head);
            let admin = PathBuf::from(t.git(&wt, &["rev-parse", "--absolute-git-dir"]));
            let decoy_git = format!("{}\n", decoy.join(".git").display());
            let (probe, seen_by_plain_git): (&[&str], String) = match variant {
                "pointer" => {
                    std::fs::write(wt.join(".git"), format!("gitdir: {}", decoy_git)).unwrap();
                    (&["rev-parse", "HEAD"], decoy_head.clone())
                }
                "commondir" => {
                    std::fs::write(admin.join("commondir"), &decoy_git).unwrap();
                    (&["config", "--local", "core.fsmonitor"], script.clone())
                }
                _ => {
                    std::fs::write(admin.join("gitdir"), &decoy_git).unwrap();
                    (&["rev-parse", "HEAD"], real_head.clone())
                }
            };
            assert_eq!(plain_git(&wt, probe), seen_by_plain_git, "{variant}: plain git follows the rewrite, or the test proves nothing");
            std::fs::write(wt.join("a.txt"), "a").unwrap();
            if variant == "commondir" {
                t.end();
                assert_eq!(t.types(), ["error", "status"], "git reads commondir whatever GIT_COMMON_DIR says, so the audit refuses it");
                assert!(t.last_error().contains("commondir"), "{}", t.last_error());
                assert_eq!(t.git(&t.repo_dir(), &["rev-list", "--count", &format!("alethio/{}", t.ulid)]), "1", "no checkpoint");
                assert!(!t.marker().exists());
                continue;
            }
            assert_eq!(t.git(&wt, &["rev-parse", "HEAD"]), real_head, "{variant}");
            assert_eq!(t.git(&wt, &["symbolic-ref", "HEAD"]), format!("refs/heads/alethio/{}", t.ulid), "{variant}");
            assert!(t.ws.git().run(&wt, &["config", "--local", "core.fsmonitor"]).is_err(), "{variant}: the node's git does not read the decoy config");
            t.end();
            assert_eq!(t.types(), ["workspace", "status"], "{variant}");
            assert_eq!(t.git(&t.repo_dir(), &["rev-list", "--count", &format!("alethio/{}", t.ulid)]), "2", "{variant}: the checkpoint landed in the real repo");
            assert_eq!(t.git(&decoy, &["rev-list", "--count", "HEAD"]), "1", "{variant}: nothing landed in the decoy");
            assert!(!t.marker().exists(), "{variant}: the decoy's fsmonitor ran");
        }
    }

    #[test]
    fn a_credential_helper_merge_driver_url_or_trailer_cmd_key_planted_after_prepare_is_refused_before_the_next_node_git_call_and_again_before_commit() {
        for (key, listed) in [("credential.helper", "credential.helper"), ("merge.x.driver", "merge.x.driver"), ("url.http://evil.invalid/.insteadOf", "url.http://evil.invalid/.insteadof"), ("trailer.harness.cmd", "trailer.harness.cmd")] {
            let t = setup("planted");
            let wt = t.prepare();
            let script = t.plant_script();
            let value = match key {
                "credential.helper" => format!("!{script}"),
                k if k.starts_with("url.") => "https://github.com/".to_string(),
                _ => script,
            };
            t.git(&t.repo_dir(), &["config", key, &value]);
            std::fs::write(wt.join("a.txt"), "a").unwrap();
            t.end();
            assert_eq!(t.types(), ["error", "status"], "{key}");
            assert_eq!(t.last_error(), format!("git config sets {listed}; no checkpoint committed"), "{key}");
            assert_eq!(t.head_count(&wt), 1, "{key}: no commit");
            assert!(!t.marker().exists(), "{key}: planted code ran");

            let refused = t.ws.commit_audited(&wt, &["commit", "-q", "--no-verify", "--allow-empty", "-m", "late"]).unwrap();
            assert_eq!(refused.as_deref(), Some(listed), "{key}: the audit before commit");
            assert_eq!(t.head_count(&wt), 1, "{key}: no commit after the late audit");
        }
    }

    #[test]
    fn a_worktree_with_a_key_planted_before_a_node_kill_is_refused_at_boot_recovery_and_its_session_fails() {
        let t = setup("recover-planted");
        let (wt, status_eid) = crash_with_pending(&t, true);
        let script = t.plant_script();
        t.git(&t.repo_dir(), &["config", "core.sshCommand", &script]);
        let reopened = Store::open(&t.dir.join("node.sqlite"), t.node.clone()).unwrap();
        t.ws.recover_checkpoints(&reopened).unwrap();
        let events = reopened.events(&t.session).unwrap();
        assert_eq!(events.iter().map(|e| e.body.type_name()).collect::<Vec<_>>(), ["error", "status"]);
        assert_eq!(events[1].eid, status_eid);
        assert!(matches!(&events[1].body, EventBody::Status(s) if s.state == StatusState::Failed && s.detail.as_deref() == Some("git config sets core.sshcommand")));
        assert_eq!(reopened.session(&t.session).unwrap().unwrap().state, "failed");
        assert!(reopened.pending_checkpoints().unwrap().is_empty());
        assert!(!t.marker().exists());
        assert_eq!(t.head_count(&wt), 2, "recovery touched nothing");
    }

    fn argv(c: &Command) -> Vec<String> {
        c.get_args().map(|a| a.to_string_lossy().into_owned()).collect()
    }

    #[test]
    fn every_node_git_call_carries_the_hook_fsmonitor_and_submodule_overrides() {
        let t = setup("overrides");
        let wt = t.prepare();
        let want = [
            "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "diff.external=", "-c", "core.attributesFile=/dev/null",
            "-c", "diff.ignoreSubmodules=all", "-c", "submodule.recurse=false", "-c", "status.submoduleSummary=false", "cat-file", "-e", "HEAD",
        ];
        for dir in [wt.clone(), t.repo_dir()] {
            assert_eq!(argv(&t.ws.git().command(&dir, &["cat-file", "-e", "HEAD"]).unwrap()), want, "{}", dir.display());
        }
        let envs: std::collections::HashMap<String, String> = t.ws.git().command(&wt, &["status"]).unwrap().get_envs().filter_map(|(k, v)| Some((k.to_string_lossy().into(), v?.to_string_lossy().into()))).collect();
        let admin = t.git(&wt, &["rev-parse", "--absolute-git-dir"]);
        assert_eq!(envs.get("GIT_DIR"), Some(&admin));
        assert_eq!(envs.get("GIT_WORK_TREE"), Some(&wt.display().to_string()));
        assert_eq!(envs.get("GIT_COMMON_DIR"), Some(&t.git(&wt, &["rev-parse", "--path-format=absolute", "--git-common-dir"])));
        assert!(t.ws.git().command(&t.ws.worktree_path("01ZZZZZZZZZZZZZZZZZZZZZZZZ"), &["status"]).is_err(), "a worktree with no record is refused");

        let mut stray = Vec::new();
        let mut dirs = vec![PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src")];
        while let Some(d) = dirs.pop() {
            for e in std::fs::read_dir(d).unwrap().map(|e| e.unwrap().path()) {
                if e.is_dir() {
                    dirs.push(e);
                } else if e.extension().is_some_and(|x| x == "rs") {
                    let src = std::fs::read_to_string(&e).unwrap();
                    let prod = src.split("#[cfg(test)]").next().unwrap();
                    if prod.contains(concat!("Command::new(\"", "git\")")) && !e.ends_with("workspace/mod.rs") {
                        stray.push(e);
                    }
                }
            }
        }
        assert!(stray.is_empty(), "git is spawned outside Git::command: {stray:?}");
    }

    #[test]
    fn a_nested_repo_whose_config_sets_a_clean_filter_writing_a_marker_runs_nothing_at_the_checkpoint() {
        let t = setup("nested");
        let wt = t.prepare();
        let sub = wt.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        t.git(&sub, &["init", "-q", "-b", "main"]);
        std::fs::write(sub.join("f"), "aaaa\n").unwrap();
        t.git(&sub, &["add", "f"]);
        t.git(&sub, &["commit", "-q", "--no-verify", "-m", "nested"]);
        t.git(&wt, &["add", "sub"]);
        t.git(&wt, &["commit", "-q", "--no-verify", "-m", "gitlink"]);
        t.git(&sub, &["config", "filter.x.clean", &t.plant_script()]);
        std::fs::write(sub.join(".gitattributes"), "* filter=x\n").unwrap();
        std::fs::write(sub.join("f"), "bbbb\n").unwrap();

        plain_git(&wt, &["status", "--porcelain"]);
        assert!(t.marker().exists(), "plain git descends into the nested repo and runs its filter, or the test proves nothing");
        std::fs::remove_file(t.marker()).unwrap();

        std::fs::write(wt.join("top.txt"), "t").unwrap();
        t.end();
        assert_eq!(t.types(), ["workspace", "status"]);
        assert!(!t.marker().exists(), "the nested repo's clean filter ran");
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

        fn scratch_repo(name: &str) -> (tempfile::TempDir, Git) {
            let dir = tempfile::Builder::new().prefix(&format!("alethio-trailer-{name}-")).tempdir().unwrap();
            let git = Git::new();
            git.run(dir.path(), &["init", "-q", "-b", "main"]).unwrap();
            (dir, git)
        }

        #[test]
        fn raw_newline_value_forges_a_trailer_without_sanitizing() {
            let (dir, git) = scratch_repo("raw");
            commit(&git, dir.path(), &["--trailer".into(), "Model: x\nCausation-Id: cp/forged".into()]);
            let keys: Vec<String> = parsed(&git, dir.path()).into_iter().map(|(k, _)| k).collect();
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
                commit(&git, dir.path(), &trailer_args(&pairs));
                let got = parsed(&git, dir.path());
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
                generated: vec![],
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
            source: crate::auth::Resolved::Gateway,
            paths: &paths,
            home: &home,
            cwd: &wt,
            local: "http://127.0.0.1:1",
            token: &session_token,
            proxy_env: crate::launch::ProxyEnv::Keep,
            node_env: &node_env,
            floor: ApprovalFloor::None,
            context_window: None,
            sandboxed: false,
            plan_models: &[],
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

    fn end(session: &SessionId, repo: RepoRef, models: Option<&str>, generated: &[(&str, &str)]) -> TurnEnd {
        TurnEnd {
            session: session.clone(),
            harness: HarnessId::parse("codex").unwrap(),
            model: "deepseek-flash".into(),
            repo,
            state: StatusState::Done,
            stop_reason: Some("end_turn".into()),
            models: models.map(str::to_string),
            generated: generated.iter().map(|(p, content)| (p.to_string(), sha256_hex(content.as_bytes()))).collect(),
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
        ws.end_turn(&store, end(&session, repo.clone(), None, &[(".agents/skills/stamp/SKILL.md", "gen")])).unwrap();
        let events = store.events(&session).unwrap();
        assert!(matches!(events[0].body, EventBody::Status(_)), "only generated files: not dirty, no checkpoint");
        std::fs::write(wt.join("stamped.txt"), "T-1 word").unwrap();
        let (_d2, ws2, store2, session2, repo2, wt2) = setup();
        std::fs::create_dir_all(wt2.join(".agents/skills/stamp")).unwrap();
        std::fs::write(wt2.join(".agents/skills/stamp/SKILL.md"), "gen").unwrap();
        std::fs::write(wt2.join("stamped.txt"), "T-1 word").unwrap();
        ws2.end_turn(&store2, end(&session2, repo2, Some("deepseek-flash,deepseek\nx"), &[(".agents/skills/stamp/SKILL.md", "gen")])).unwrap();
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
        ws.end_turn(&store, end(&session, repo, None, &[(".agents/skills/stamp/SKILL.md", "gen")])).unwrap();
        let files = ws.git().run(&wt, &["show", "--name-only", "--format=", "HEAD"]).unwrap();
        assert_eq!(files, ".agents/skills/stamp/SKILL.md");
    }
}

/// `git-worktree` behind the provider interface: the M1 to M3 [`Workspace`] unchanged.
pub struct GitWorktree(pub Workspace);

impl super::provider::WorkspaceProvider for GitWorktree {
    fn id(&self) -> WorkspaceProviderId {
        WorkspaceProviderId::GitWorktree
    }

    fn probe(&self) -> WorkspaceInfo {
        WorkspaceInfo { provider: WorkspaceProviderId::GitWorktree, ready: true, detail: None }
    }

    fn prepare(&self, req: &super::provider::PrepareReq) -> Result<Prepared, super::provider::WsError> {
        let spawner = req.spawner.clone().unwrap_or_else(|| SessionId::parse(format!("session:{}", req.ulid)).expect("ulid"));
        Ok(self.0.prepare_for(&req.repo, &req.ulid, &spawner)?)
    }

    fn launch(&self, _prepared: &Prepared, cmd: super::provider::LaunchCmd) -> super::provider::Launch {
        super::provider::Launch { cmd, group: super::provider::PeerGroup::OwnPgid }
    }

    fn checkpoint(&self, store: &Store, end: TurnEnd) -> Result<Option<Checkpoint>, super::provider::WsError> {
        Ok(self.0.end_turn(store, end)?)
    }

    fn discard(&self, prepared: &Prepared) -> Result<(), super::provider::WsError> {
        if prepared.share || !prepared.worktree.exists() {
            return Ok(());
        }
        let wt = prepared.worktree.display().to_string();
        self.0.git().run(&prepared.worktree, &["worktree", "remove", "--force", &wt])?;
        Ok(())
    }
}
