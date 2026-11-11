//! The `repo` provider (M4 §1.7): a clone of the repo remote (`RepoDO`) on branch `alethio/<ulid>`,
//! so the session can run on any node. The node clones and pushes with its own bearer; the agent's
//! git reaches the remote only through the node's loopback `/git`, with its session token handed
//! over by a credential helper from `ALETHIO_GIT_TOKEN`, never in a URL or a config file.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use alethio_protocol::*;

use super::provider::{ForkBase, Launch, LaunchCmd, PeerGroup, PrepareReq, WorkspaceProvider, WsError};
use super::{AUTHOR_EMAIL, AUTHOR_NAME, Git, Prepared, TurnEnd, Workspace, branch_name};
use crate::gitproxy::GitUpstream;
use crate::outbox::Store;
use crate::redact::Redactor;
use crate::tokens::lock_recover;

/// The env var the credential helper reads the session token from.
pub const TOKEN_VAR: &str = "ALETHIO_GIT_TOKEN";

/// Prints the git credential from the harness's environment; the value never touches disk.
pub(crate) const HELPER: &str = "!f() { test \"$1\" = get && printf 'username=alethio\\npassword=%s\\n' \"$ALETHIO_GIT_TOKEN\"; }; f";

pub struct RepoProvider {
    ws: Workspace,
    up: GitUpstream,
    /// `http://127.0.0.1:<port>`, the loopback server agents' git goes through.
    local: String,
    redactor: Arc<Redactor>,
    /// The sessions this provider prepared: their repo, by ulid.
    sessions: Mutex<HashMap<String, RepoName>>,
}

impl RepoProvider {
    pub fn new(work_root: &Path, node: NodeId, up: GitUpstream, local: &str, redactor: Arc<Redactor>) -> Self {
        RepoProvider { ws: Workspace::new(work_root, node), up, local: local.trim_end_matches('/').to_string(), redactor, sessions: Mutex::default() }
    }

    fn git(&self) -> &Git {
        self.ws.git()
    }

    /// git with the node's credential for the repo remote.
    fn node_git(&self, dir: &Path, args: &[&str]) -> Result<String, String> {
        let env = self.up.env();
        let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        self.git().run_env(dir, args, &env)
    }

    /// [`Self::node_git`] in an agent-written worktree, after the config audit: the credential
    /// in the env must not reach a URL, helper or header the agent chose.
    fn audited_node_git(&self, wt: &Path, args: &[&str]) -> Result<String, String> {
        if let Some(key) = self.git().audit(wt)? {
            return Err(format!("git config sets {key}; refusing to push"));
        }
        self.node_git(wt, args)
    }

    pub fn origin_url(&self, repo: &RepoName) -> String {
        format!("{}/git/{repo}", self.local)
    }

    /// Pushes the session's branch to the repo remote with the node's credential.
    fn push_branch(&self, wt: &Path, repo: &RepoName, ulid: &str) -> Result<PushedRef, String> {
        let commit = self.git().run(wt, &["rev-parse", "HEAD"])?;
        let git_ref = format!("refs/heads/{}", branch_name(ulid));
        self.audited_node_git(wt, &["push", "-q", &self.up.remote(repo, ulid), &format!("HEAD:{git_ref}")])?;
        Ok(PushedRef { repo: repo.clone(), git_ref: GitRef::parse(git_ref)?, commit: Sha1::parse(commit)? })
    }

    /// On `moved` with reason `force`: pushes `alethio/<ulid>` of every live session again, so a
    /// promoted primary that missed the last push gets it (the CAS takes it as a fast-forward).
    pub fn repush_live(&self, store: &Store) -> Vec<(String, Result<PushedRef, String>)> {
        let sessions = lock_recover(&self.sessions).clone();
        sessions
            .into_iter()
            .filter(|(ulid, _)| {
                let s = SessionId::parse(format!("session:{ulid}")).ok();
                s.and_then(|s| store.session(&s).ok().flatten()).is_some_and(|r| matches!(r.state.as_str(), "starting" | "running" | "idle"))
            })
            .map(|(ulid, repo)| {
                let wt = self.ws.worktree_path(&ulid);
                let r = self.push_branch(&wt, &repo, &ulid);
                (ulid, r)
            })
            .collect()
    }

    /// The fork snapshot's secret gate: every file the snapshot adds or changes against `base`
    /// must hold no secret pattern and no exact secret this node knows (session tokens included).
    fn secret_gate(&self, wt: &Path, base: &str, snapshot: &str) -> Result<(), WsError> {
        let changed = self.git().run(wt, &["diff", "--name-only", "-z", "--no-renames", "--diff-filter=AM", base, snapshot])?;
        for path in changed.split('\0').filter(|p| !p.is_empty()) {
            let blob = self.git().command(wt, &["cat-file", "blob", &format!("{snapshot}:{path}")])?.output().map_err(|e| e.to_string())?;
            let text = String::from_utf8_lossy(&blob.stdout);
            if self.redactor.text(&text).1 > 0 {
                return Err(WsError::Failed(format!("fork_secret {path}: the snapshot holds a secret; nothing was pushed")));
            }
        }
        Ok(())
    }
}

impl WorkspaceProvider for RepoProvider {
    fn id(&self) -> WorkspaceProviderId {
        WorkspaceProviderId::Repo
    }

    fn probe(&self) -> WorkspaceInfo {
        WorkspaceInfo { provider: WorkspaceProviderId::Repo, ready: true, detail: Some(format!("{}/git", self.up.cp())) }
    }

    fn prepare(&self, req: &PrepareReq) -> Result<Prepared, WsError> {
        let RepoRef::Remote { repo, base } = &req.repo else { return Err(WsError::Failed("not a remote workspace".into())) };
        let wt = self.ws.worktree_path(&req.ulid);
        let branch = branch_name(&req.ulid);
        if wt.join(".git").exists() {
            let head = self.git().run(&wt, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_default();
            if head != format!("refs/heads/{branch}") {
                return Err(WsError::Failed(format!("{} exists but is on {head:?}", wt.display())));
            }
        } else {
            std::fs::create_dir_all(wt.parent().expect("has parent")).map_err(|e| e.to_string())?;
            let parent = wt.parent().expect("has parent").to_path_buf();
            self.node_git(&parent, &["clone", "-q", "--no-checkout", &self.up.remote(repo, &req.ulid), &wt.display().to_string()])?;
            self.git().record_anchors(&wt, Some(&self.origin_url(repo)))?;
            let start = match base {
                RepoBase::Ref(r) => format!("refs/remotes/origin/{}", r.as_str().strip_prefix("refs/heads/").unwrap_or(r.as_str())),
                RepoBase::Commit(c) => c.to_string(),
            };
            self.git().run(&wt, &["checkout", "-q", "-b", &branch, &format!("{start}^{{commit}}")]).map_err(|e| format!("base {start}: {e}"))?;
            let origin = self.origin_url(repo);
            self.git().run(&wt, &["remote", "set-url", "origin", &origin])?;
            // An empty helper first clears the ones system and global config name (on macOS the
            // system config names osxkeychain, which would store the session token in the user's
            // keychain, or wait on a keychain prompt); then only ours answers.
            let key = format!("credential.{origin}.helper");
            self.git().run(&wt, &["config", "--local", &key, ""])?;
            self.git().run(&wt, &["config", "--local", "--add", &key, HELPER])?;
            self.git().run(&wt, &["config", "--local", "user.name", AUTHOR_NAME])?;
            self.git().run(&wt, &["config", "--local", "user.email", AUTHOR_EMAIL])?;
        }
        if let Some(key) = self.git().audit(&wt)? {
            return Err(WsError::Failed(format!("clone config sets {key}; refusing to use it")));
        }
        lock_recover(&self.sessions).insert(req.ulid.clone(), repo.clone());
        let base = self.git().run(&wt, &["rev-parse", "HEAD"])?;
        Ok(Prepared { worktree: wt, base, fork: None, share: false })
    }

    fn launch(&self, _prepared: &Prepared, cmd: LaunchCmd) -> Launch {
        Launch { cmd, group: PeerGroup::OwnPgid }
    }

    /// The M1 checkpoint commit, then the push of `alethio/<ulid>`; `pushed` names it. A push
    /// that fails leaves the commit local (the next checkpoint or a re-push sends it).
    fn checkpoint(&self, store: &Store, end: TurnEnd) -> Result<Option<Checkpoint>, WsError> {
        let RepoRef::Remote { repo, .. } = &end.repo else { return Err(WsError::Failed("not a remote workspace".into())) };
        let (repo, ulid) = (repo.clone(), end.session.as_str()["session:".len()..].to_string());
        let publish = |wt: &Path, _commit: &str| -> Result<Option<PushedRef>, String> {
            match self.push_branch(wt, &repo, &ulid) {
                Ok(p) => Ok(Some(p)),
                Err(e) => {
                    eprintln!("repo: push of {} failed: {e}", branch_name(&ulid));
                    Ok(None)
                }
            }
        };
        Ok(self.ws.end_turn_with(store, end, &publish)?)
    }

    fn discard(&self, prepared: &Prepared) -> Result<(), WsError> {
        if let Some(ulid) = prepared.worktree.file_name().map(|f| f.to_string_lossy().to_string()) {
            lock_recover(&self.sessions).remove(&ulid);
        }
        if prepared.worktree.exists() {
            std::fs::remove_dir_all(&prepared.worktree).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// A cross-node `fork` spawn (M4 §1.6): the M3 snapshot of the worktree, the secret gate, then
    /// the push of `alethio/snap/<spawner ulid>/<call>` (outside `alethio/<spawner ulid>`, which git
    /// cannot hold next to `alethio/<spawner ulid>/...`). The child clones from it.
    fn fork_base(&self, prepared: &Prepared, call: &HubCallId) -> Result<Option<ForkBase>, WsError> {
        let wt = &prepared.worktree;
        let ulid = wt.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default();
        let Some(repo) = lock_recover(&self.sessions).get(&ulid).cloned() else { return Err(WsError::Failed(format!("no repo session {ulid}"))) };
        let spawner = SessionId::parse(format!("session:{ulid}"))?;
        let (snapshot, _excluded) = self.ws.snapshot(wt, &format!("spawn/{call}"), &format!("Snapshot for {call}"), &spawner)?;
        self.secret_gate(wt, &prepared.base, &snapshot)?;
        let git_ref = format!("refs/heads/alethio/snap/{ulid}/{call}");
        GitRef::parse(git_ref.clone())?;
        self.audited_node_git(wt, &["push", "-q", &self.up.remote(&repo, &ulid), &format!("{snapshot}:{git_ref}")])?;
        Ok(Some(ForkBase { repo, base: Sha1::parse(snapshot)? }))
    }
}

/// `alethio-node repo push`: imports `dir`'s `trunk` history into the repo remote in batches, each
/// pack under `pack_max` bytes (estimated from the objects' sizes on disk), as intermediate refs
/// `alethio/import/<n>`, then trunk. An object over `object_max` is refused before any push.
pub fn import(git: &Git, up: &GitUpstream, repo: &RepoName, dir: &Path, trunk: &str, pack_max: u64, object_max: u64) -> Result<Vec<String>, String> {
    let env = up.env();
    let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let remote = up.remote(repo, "import");
    let sizes = |range: &[&str]| -> Result<Vec<(String, u64, u64)>, String> {
        let mut args = vec!["rev-list", "--objects"];
        args.extend(range);
        let objects = git.run(dir, &args)?;
        let shas: Vec<&str> = objects.lines().filter_map(|l| l.split_whitespace().next()).collect();
        if shas.is_empty() {
            return Ok(vec![]);
        }
        let mut child = git
            .command(dir, &["cat-file", "--batch-check=%(objectname) %(objectsize) %(objectsize:disk)"])?
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let input = shas.join("\n") + "\n";
        let mut stdin = child.stdin.take().expect("piped");
        let writer = std::thread::spawn(move || std::io::Write::write_all(&mut stdin, input.as_bytes()));
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        let _ = writer.join();
        Ok(String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| {
                let mut p = l.split_whitespace();
                Some((p.next()?.to_string(), p.next()?.parse().ok()?, p.next()?.parse().ok()?))
            })
            .collect())
    };
    let mib = |n: u64| n.div_ceil(1 << 20);
    for (sha, size, _) in sizes(&[trunk])? {
        if size > object_max {
            return Err(format!("object {sha} is {} MiB; the repo remote takes at most {} MiB", mib(size), object_max >> 20));
        }
    }
    let commits = git.run(dir, &["rev-list", "--reverse", "--first-parent", trunk])?;
    let commits: Vec<&str> = commits.lines().collect();
    let budget = pack_max / 2;
    let mut pushed: Option<String> = None;
    let mut refs = Vec::new();
    let mut prev: Option<&str> = None;
    for c in &commits {
        let range: Vec<String> = match &pushed {
            Some(p) => vec![c.to_string(), "--not".into(), p.clone()],
            None => vec![c.to_string()],
        };
        let range: Vec<&str> = range.iter().map(String::as_str).collect();
        let bytes: u64 = sizes(&range)?.iter().map(|(_, _, disk)| disk).sum();
        if bytes > budget && let Some(p) = prev.filter(|p| Some(p.to_string()) != pushed) {
            let r = format!("refs/heads/alethio/import/{}", refs.len() + 1);
            git.run_env(dir, &["push", "-q", &remote, &format!("{p}:{r}")], &env)?;
            refs.push(r);
            pushed = Some(p.to_string());
        }
        prev = Some(c);
    }
    let tip = git.run(dir, &["rev-parse", trunk])?;
    let r = format!("refs/heads/{}", trunk.strip_prefix("refs/heads/").unwrap_or(trunk));
    git.run_env(dir, &["push", "-q", &remote, &format!("{tip}:{r}")], &env)?;
    refs.push(r);
    Ok(refs)
}

/// `alethio-node repo clone`: a plain clone of the repo remote with the node's credential.
pub fn clone(git: &Git, up: &GitUpstream, repo: &RepoName, dest: &Path) -> Result<PathBuf, String> {
    let env = up.env();
    let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let parent = dest.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    git.run_env(parent, &["clone", "-q", &up.remote(repo, "import"), &dest.display().to_string()], &env)?;
    Ok(dest.to_path_buf())
}
