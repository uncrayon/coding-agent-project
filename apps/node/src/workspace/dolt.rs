//! The `dolt` provider (M4 §1.7): versioned SQL with the `dolt` binary copied once out of the
//! pinned image (SHA-256 checked) and run on the host. `<work root>/dolt/<db>` is the database,
//! kept as a Dolt file remote; each session works in its own clone on branch `alethio/<ulid>`,
//! with a copy of the binary inside the clone first on the harness's `PATH`, and each checkpoint
//! is a Dolt commit with the trailers, pushed back to the database.

use std::path::{Path, PathBuf};
use std::process::Command;

use alethio_protocol::*;
use sha2::Digest as _;

use super::provider::{Launch, LaunchCmd, PeerGroup, PrepareReq, WorkspaceProvider, WsError};
use super::{AUTHOR_EMAIL, AUTHOR_NAME, Prepared, TurnEnd, branch_name, finish, report_changed_generated, state_name, trailer_value};
use crate::outbox::{Draft, PendingCheckpoint, Store};

/// Where `dolt install` copies the binary from, inside the pinned image.
pub const IMAGE_PATH: &str = "/usr/local/bin/dolt";

pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    use std::io::Read as _;
    let mut f = std::fs::File::open(path)?;
    let mut h = sha2::Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// `alethio-node dolt install`: `docker create` of the image, `docker cp` of the binary to
/// `<data>/bin/dolt`, refused unless its SHA-256 is `want`; the temporary container is always
/// removed. Returns the installed path.
pub fn install(docker: &Path, image: &str, data: &Path, want: &str) -> Result<PathBuf, String> {
    let bin_dir = data.join("bin");
    std::fs::create_dir_all(&bin_dir).map_err(|e| e.to_string())?;
    let tmp = bin_dir.join(format!(".dolt-{}", ulid::Ulid::generate()));
    let created = Command::new(docker).args(["create", "--pull", "never", image]).output().map_err(|e| format!("docker: {e}"))?;
    if !created.status.success() {
        return Err(format!("docker create {image}: {}", String::from_utf8_lossy(&created.stderr).trim()));
    }
    let id = String::from_utf8_lossy(&created.stdout).trim().to_string();
    let copied = Command::new(docker).args(["cp", &format!("{id}:{IMAGE_PATH}"), &tmp.display().to_string()]).output();
    let removed = Command::new(docker).args(["rm", "-f", &id]).output();
    let result = (|| {
        let copied = copied.map_err(|e| format!("docker: {e}"))?;
        if !copied.status.success() {
            return Err(format!("docker cp: {}", String::from_utf8_lossy(&copied.stderr).trim()));
        }
        let got = sha256_file(&tmp).map_err(|e| e.to_string())?;
        if got != want {
            return Err(format!("dolt binary sha256 {got} differs from the pinned {want}; not installed"));
        }
        std::fs::set_permissions(&tmp, std::os::unix::fs::PermissionsExt::from_mode(0o755)).map_err(|e| e.to_string())?;
        let dest = bin_dir.join("dolt");
        std::fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
        Ok(dest)
    })();
    let _ = std::fs::remove_file(&tmp);
    match removed {
        Ok(o) if o.status.success() => result,
        Ok(o) => result.and(Err(format!("docker rm {id}: {}", String::from_utf8_lossy(&o.stderr).trim()))),
        Err(e) => result.and(Err(format!("docker rm {id}: {e}"))),
    }
}

/// Runs the host `dolt` with an env built from empty and a node-owned `HOME` whose global
/// config names the agent author and turns metrics off.
pub struct Dolt {
    bin: PathBuf,
    home: PathBuf,
}

/// The agent's dolt keeps its global state (config, and the lock it takes even with metrics off)
/// here, inside the clone, through `DOLT_ROOT_PATH`: a harness sandbox lets it write only its
/// workspace, and Dolt tracks tables, never files, so the directory is not part of the database.
const ROOT_IN_CLONE: &str = ".alethio-dolt";

/// The agent's `dolt`, relative to [`ROOT_IN_CLONE`]: a wrapper that appends one line to
/// [`INVOCATIONS`] and runs the clone's copy of the pinned binary. It lives in the clone because
/// the workspace is the one path every harness sandbox shows the agent (dsh's bwrap mounts a
/// tmpfs over `/tmp` and binds only the workspace back). It is a copy, not a link: a sandboxed
/// agent may write its workspace, and the node runs `<data>/bin/dolt` unsandboxed.
const AGENT_BIN: &str = "bin";
const AGENT_COPY: &str = "libexec/dolt";
/// `<UTC time>\t<binary path>\t<its sha256 at exec>\t<args>`, one line per agent `dolt` call.
pub const INVOCATIONS: &str = "invocations.log";

/// The global Dolt config every dolt this node runs reads: author and no metrics.
fn write_config(home: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(home.join(".dolt"))?;
    let cfg = serde_json::json!({ "user.name": AUTHOR_NAME, "user.email": AUTHOR_EMAIL, "metrics.disabled": "true" });
    std::fs::write(home.join(".dolt/config_global.json"), cfg.to_string())
}

impl Dolt {
    pub fn new(bin: &Path, home: &Path) -> Dolt {
        let _ = write_config(home);
        Dolt { bin: bin.to_path_buf(), home: home.to_path_buf() }
    }

    pub fn run(&self, dir: &Path, args: &[&str]) -> Result<String, String> {
        let out = Command::new(&self.bin)
            .current_dir(dir)
            .env_clear()
            .env("HOME", &self.home)
            .env("PATH", "/usr/local/bin:/usr/bin:/bin")
            .env("NO_COLOR", "1")
            .args(args)
            .stdin(std::process::Stdio::null())
            .output()
            .map_err(|e| format!("dolt {}: {e}", args.join(" ")))?;
        if !out.status.success() {
            return Err(format!("dolt {} failed: {}", args.first().copied().unwrap_or(""), String::from_utf8_lossy(&out.stderr).trim()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
    }

    /// The commit `HEAD` names in `dir`.
    pub fn head(&self, dir: &Path) -> Result<DoltHash, String> {
        DoltHash::parse(self.value(dir, "select hashof('HEAD')")?)
    }

    /// One value from a one-row, one-column query.
    pub fn value(&self, dir: &Path, sql: &str) -> Result<String, String> {
        let csv = self.run(dir, &["sql", "-r", "csv", "-q", sql])?;
        Ok(csv.lines().nth(1).unwrap_or("").trim().to_string())
    }
}

pub struct DoltProvider {
    root: PathBuf,
    node: NodeId,
    bin: PathBuf,
    dolt: Dolt,
}

impl DoltProvider {
    /// `bin` is `<data>/bin/dolt`, the binary `dolt install` put there.
    pub fn new(work_root: &Path, node: NodeId, bin: &Path) -> Self {
        let home = work_root.join("dolt-home");
        DoltProvider { root: work_root.to_path_buf(), node, bin: bin.to_path_buf(), dolt: Dolt::new(bin, &home) }
    }

    pub fn dolt(&self) -> &Dolt {
        &self.dolt
    }

    pub fn database(&self, db: &DoltDb) -> PathBuf {
        self.root.join("dolt").join(db.as_str())
    }

    pub fn clone_path(&self, ulid: &str) -> PathBuf {
        self.root.join("worktrees").join(ulid)
    }

    fn session_home(&self, ulid: &str) -> PathBuf {
        self.root.join("homes").join(ulid)
    }

    /// The pinned binary copied to `<dir>/libexec/dolt` (SHA-256 checked after the copy) and the
    /// logging wrapper at `<dir>/bin/dolt`; a copy already pinned is kept.
    fn place_agent_dolt(&self, dir: &Path) -> Result<(), String> {
        let copy = dir.join(AGENT_COPY);
        if sha256_file(&copy).ok().as_deref() != Some(crate::p0::DOLT_SHA256) {
            std::fs::create_dir_all(copy.parent().expect("has parent")).map_err(|e| e.to_string())?;
            let tmp = copy.with_file_name(format!(".dolt-{}", ulid::Ulid::generate()));
            let placed = (|| {
                std::fs::copy(&self.bin, &tmp).map_err(|e| format!("copy {}: {e}", self.bin.display()))?;
                let got = sha256_file(&tmp).map_err(|e| e.to_string())?;
                if got != crate::p0::DOLT_SHA256 {
                    return Err(format!("{} has sha256 {got}, not the pinned {}", self.bin.display(), crate::p0::DOLT_SHA256));
                }
                std::fs::set_permissions(&tmp, std::os::unix::fs::PermissionsExt::from_mode(0o755)).map_err(|e| e.to_string())?;
                std::fs::rename(&tmp, &copy).map_err(|e| e.to_string())
            })();
            let _ = std::fs::remove_file(&tmp);
            placed?;
        }
        let q = |p: &Path| format!("'{}'", p.display().to_string().replace('\'', r"'\''"));
        let wrapper = format!(
            "#!/bin/sh\nbin={}\nsha=$(sha256sum \"$bin\" 2>/dev/null | cut -d' ' -f1)\nprintf '%s\\t%s\\t%s\\t%s\\n' \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\" \"$bin\" \"${{sha:-unreadable}}\" \"$*\" >> {} 2>/dev/null\nexec \"$bin\" \"$@\"\n",
            q(&copy),
            q(&dir.join(INVOCATIONS)),
        );
        let bin = dir.join(AGENT_BIN);
        std::fs::create_dir_all(&bin).map_err(|e| e.to_string())?;
        std::fs::write(bin.join("dolt"), wrapper).map_err(|e| e.to_string())?;
        std::fs::set_permissions(bin.join("dolt"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).map_err(|e| e.to_string())
    }

    fn remote_url(&self, db: &DoltDb) -> String {
        format!("file://{}", self.database(db).display())
    }

    /// The database on first use: a working repo with one commit, pushed to the file remote at
    /// `<work root>/dolt/<db>`, then dropped.
    fn ensure_database(&self, db: &DoltDb) -> Result<(), String> {
        let dir = self.database(db);
        if dir.join("manifest").exists() {
            return Ok(());
        }
        let seed = self.root.join("dolt").join(format!(".seed-{}-{}", db.as_str(), ulid::Ulid::generate()));
        std::fs::create_dir_all(&seed).map_err(|e| e.to_string())?;
        let result = (|| {
            self.dolt.run(&seed, &["init", "--name", AUTHOR_NAME, "--email", AUTHOR_EMAIL])?;
            self.dolt.run(&seed, &["remote", "add", "origin", &self.remote_url(db)])?;
            self.dolt.run(&seed, &["push", "origin", "main"])
        })();
        let _ = std::fs::remove_dir_all(&seed);
        result.map(|_| ())
    }
}

impl WorkspaceProvider for DoltProvider {
    fn id(&self) -> WorkspaceProviderId {
        WorkspaceProviderId::Dolt
    }

    fn probe(&self) -> WorkspaceInfo {
        let (ready, detail) = match sha256_file(&self.bin) {
            Ok(sha) if sha == crate::p0::DOLT_SHA256 => (true, format!("dolt sha256:{sha}")),
            Ok(sha) => (false, format!("{} has sha256 {sha}, not the pinned {}; run alethio-node dolt install", self.bin.display(), crate::p0::DOLT_SHA256)),
            Err(_) => (false, format!("no dolt binary at {}; run alethio-node dolt install", self.bin.display())),
        };
        WorkspaceInfo { provider: WorkspaceProviderId::Dolt, ready, detail: Some(detail) }
    }

    fn prepare(&self, req: &PrepareReq) -> Result<Prepared, WsError> {
        let RepoRef::Dolt { node, db } = &req.repo else { return Err(WsError::Failed("not a dolt workspace".into())) };
        if node != &self.node {
            return Err(WsError::Failed(format!("database belongs to {node}, not this node")));
        }
        self.ensure_database(db)?;
        let clone = self.clone_path(&req.ulid);
        let branch = branch_name(&req.ulid);
        if !clone.join(".dolt").exists() {
            std::fs::create_dir_all(clone.parent().expect("has parent")).map_err(|e| e.to_string())?;
            self.dolt.run(&self.root, &["clone", &self.remote_url(db), &clone.display().to_string()])?;
            self.dolt.run(&clone, &["checkout", "-b", &branch])?;
        } else if self.dolt.value(&clone, "select active_branch()")? != branch {
            return Err(WsError::Failed(format!("{} exists but is not on {branch}", clone.display())));
        }
        let home = self.session_home(&req.ulid);
        std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
        write_config(&home).map_err(|e| e.to_string())?;
        write_config(&clone.join(ROOT_IN_CLONE)).map_err(|e| e.to_string())?;
        self.place_agent_dolt(&clone.join(ROOT_IN_CLONE))?;
        let base = self.dolt.head(&clone)?.to_string();
        Ok(Prepared { worktree: clone, base, fork: None, share: false })
    }

    /// The harness runs on the host with `<clone>/.alethio-dolt/bin` (the pinned `dolt`) first on
    /// `PATH`.
    fn launch(&self, prepared: &Prepared, mut cmd: LaunchCmd) -> Launch {
        let bin = prepared.worktree.join(ROOT_IN_CLONE).join(AGENT_BIN).display().to_string();
        match cmd.env.iter_mut().find(|(k, _)| k == "PATH") {
            Some((_, v)) => *v = format!("{bin}:{v}"),
            None => cmd.env.push(("PATH".into(), format!("{bin}:/usr/local/bin:/usr/bin:/bin"))),
        }
        cmd.env.retain(|(k, _)| k != "DOLT_ROOT_PATH");
        cmd.env.push(("DOLT_ROOT_PATH".into(), prepared.worktree.join(ROOT_IN_CLONE).display().to_string()));
        Launch { cmd, group: PeerGroup::OwnPgid }
    }

    fn checkpoint(&self, store: &Store, end: TurnEnd) -> Result<Option<Checkpoint>, WsError> {
        let ulid = end.session.as_str()["session:".len()..].to_string();
        let clone = self.clone_path(&ulid);
        let status_eid = store.mint_eid();
        let status = EventBody::Status(StatusChange { state: end.state, stop_reason: end.stop_reason.clone(), detail: None, turn: None, login: None });
        let state = state_name(end.state);
        report_changed_generated(store, &end.session, &clone, &end.generated);
        let dirty = clone.join(".dolt").exists() && self.dolt.value(&clone, "select count(*) from dolt_status")? != "0";
        if !dirty {
            return Ok(finish(store, &end.session, vec![], status_eid, status, state, None).map(|_| None)?);
        }
        let last = store.session(&end.session).map_err(|e| e.to_string())?.and_then(|r| r.last_checkpoint);
        let since = match last.map(DoltHash::parse).transpose() {
            Ok(since) => since,
            Err(e) => {
                let e = Draft {
                    eid: store.mint_eid(),
                    actor: Actor::Node { node: self.node.clone() },
                    causation_id: None,
                    body: EventBody::Error(ErrorPayload { location: "workspace".into(), message: format!("the last checkpoint is not a dolt commit ({e}); no checkpoint committed"), raw: None }),
                };
                return Ok(finish(store, &end.session, vec![e], status_eid, status, state, None).map(|_| None)?);
            }
        };
        store
            .put_pending_checkpoint(&PendingCheckpoint { session: end.session.clone(), status_eid: status_eid.clone(), stop_reason: end.stop_reason.clone(), state: state.into() })
            .map_err(|e| e.to_string())?;
        let branch = branch_name(&ulid);
        let active = self.dolt.value(&clone, "select active_branch()")?;
        if active != branch {
            let e = Draft {
                eid: store.mint_eid(),
                actor: Actor::Node { node: self.node.clone() },
                causation_id: None,
                body: EventBody::Error(ErrorPayload { location: "workspace".into(), message: format!("dolt branch is {active}, not {branch}; no checkpoint committed"), raw: None }),
            };
            return Ok(finish(store, &end.session, vec![e], status_eid, status, state, None).map(|_| None)?);
        }
        let parent = self.dolt.head(&clone)?;
        let trailers = [("Agent-Session", end.session.as_str()), ("Causation-Id", status_eid.as_str()), ("Harness", end.harness.as_str()), ("Model", end.model.as_str())];
        let mut message = format!("Checkpoint {}\n\n", end.session);
        message.push_str(&trailers.iter().map(|(k, v)| format!("{k}: {}", trailer_value(v))).collect::<Vec<_>>().join("\n"));
        if let Some(m) = &end.models {
            message.push_str(&format!("\nModels: {}", m.split(',').map(trailer_value).collect::<Vec<_>>().join(",")));
        }
        self.dolt.run(&clone, &["add", "-A"])?;
        self.dolt.run(&clone, &["commit", "--author", &format!("{AUTHOR_NAME} <{AUTHOR_EMAIL}>"), "-m", &message])?;
        self.dolt.run(&clone, &["push", "origin", &branch])?;
        let commit = self.dolt.head(&clone)?;
        let since = since.unwrap_or_else(|| parent.clone());
        let count = |sql: String| -> Result<u64, WsError> { self.dolt.value(&clone, &sql)?.parse().map_err(|e| WsError::Failed(format!("{e}"))) };
        let checkpoint = Checkpoint {
            op: CheckpointOp::Checkpoint,
            node: self.node.clone(),
            repo: end.repo.clone(),
            branch,
            commit: commit.to_string(),
            parent: parent.to_string(),
            files_changed: count("select count(*) from dolt_diff_summary('HEAD~1', 'HEAD')".into())?,
            agent_commits: count(format!("select count(*) from dolt_log('{parent}', '--not', '{since}')"))?,
            trailers: Trailers {
                agent_session: end.session.clone(),
                causation_id: status_eid.clone(),
                harness: end.harness.clone(),
                model: trailer_value(&end.model),
            },
            vcs: Some(Vcs::Dolt),
            pushed: None,
        };
        let ws = Draft { eid: store.mint_eid(), actor: Actor::Node { node: self.node.clone() }, causation_id: Some(status_eid.clone()), body: EventBody::Workspace(checkpoint.clone()) };
        finish(store, &end.session, vec![ws], status_eid, status, state, Some(commit.as_str()))?;
        Ok(Some(checkpoint))
    }

    fn discard(&self, prepared: &Prepared) -> Result<(), WsError> {
        if prepared.worktree.exists() {
            std::fs::remove_dir_all(&prepared.worktree).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}
