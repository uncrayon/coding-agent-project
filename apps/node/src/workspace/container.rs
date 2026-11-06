//! The `container` provider (M4 §1.7): a `git-worktree` worktree on the host, and the harness in
//! its own container of the pinned image, run as the node's uid on the host network with the
//! worktree, the session home and the harness install mounted at their host paths. No Docker
//! CLI or socket is put in the container. It is a filesystem and process boundary, not a
//! security boundary.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use alethio_protocol::*;

use super::provider::{Launch, LaunchCmd, PeerGroup, PrepareReq, WorkspaceProvider, WsError};
use super::{Prepared, TurnEnd, Workspace};
use crate::outbox::Store;

/// The `PATH` inside the image.
const IMAGE_PATH: &str = "/usr/local/bin:/usr/bin:/bin";
/// Environment variables that name a host file the harness reads; the file is mounted read-only.
const FILE_VARS: [&str; 2] = ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"];
/// How long a started container may take to report its init pid.
const START_WITHIN: Duration = Duration::from_secs(30);

pub struct ContainerProvider {
    ws: Workspace,
    node: NodeId,
    image: String,
    docker: PathBuf,
    harness_dir: PathBuf,
}

/// The `docker` on the node's `PATH`.
pub fn docker_bin() -> PathBuf {
    std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).map(|d| d.join("docker")).find(|f| f.is_file())).unwrap_or_else(|| PathBuf::from("docker"))
}

pub fn container_name(ulid: &str) -> String {
    format!("alethio-{}", ulid.to_ascii_lowercase())
}

fn docker_out(docker: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new(docker).args(args).stdin(std::process::Stdio::null()).output().map_err(|e| format!("docker: {e}"))?;
    if !out.status.success() {
        return Err(format!("docker {}: {}", args.first().copied().unwrap_or(""), String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// `docker rm -f`; a container that is already gone is not an error.
pub fn remove(docker: &Path, name: &str) -> Result<(), String> {
    match docker_out(docker, &["rm", "-f", name]) {
        Err(e) if !e.contains("No such container") => Err(e),
        _ => Ok(()),
    }
}

impl ContainerProvider {
    pub fn new(work_root: &Path, node: NodeId, image: &str, harness_dir: &Path) -> Self {
        ContainerProvider { ws: Workspace::new(work_root, node.clone()), node, image: image.to_string(), docker: docker_bin(), harness_dir: harness_dir.to_path_buf() }
    }

    pub fn docker(&self) -> &Path {
        &self.docker
    }

    /// On node start: removes this node's containers whose session the store calls terminal (or
    /// does not know). Returns the names removed.
    pub fn recover(&self, store: &Store) -> Result<Vec<String>, String> {
        let filter = format!("label=alethio.node={}", self.node);
        let listed = docker_out(&self.docker, &["ps", "-a", "--filter", &filter, "--format", "{{.Names}}\t{{.Label \"alethio.session\"}}"])?;
        let mut removed = Vec::new();
        for line in listed.lines().filter(|l| !l.is_empty()) {
            let (name, session) = line.split_once('\t').unwrap_or((line, ""));
            let live = SessionId::parse(session.to_string()).ok().and_then(|s| store.session(&s).ok().flatten()).is_some_and(|r| matches!(r.state.as_str(), "starting" | "running" | "idle"));
            if !live {
                remove(&self.docker, name)?;
                removed.push(name.to_string());
            }
        }
        Ok(removed)
    }

    fn as_host_repo(repo: &RepoRef) -> Result<RepoRef, WsError> {
        match repo {
            RepoRef::Container { node, name } => Ok(RepoRef::NodeLocal { node: node.clone(), name: name.clone() }),
            other => Err(WsError::Failed(format!("not a container workspace: {:?}", other.provider()))),
        }
    }
}

impl WorkspaceProvider for ContainerProvider {
    fn id(&self) -> WorkspaceProviderId {
        WorkspaceProviderId::Container
    }

    fn probe(&self) -> WorkspaceInfo {
        if !cfg!(target_os = "linux") {
            return WorkspaceInfo { provider: WorkspaceProviderId::Container, ready: false, detail: Some("Linux only".into()) };
        }
        let (ready, detail) = match docker_out(&self.docker, &["image", "inspect", "--format", "{{.Id}}", &self.image]) {
            Ok(id) => (true, id),
            Err(e) if e.contains("No such image") => (false, format!("image {} is not present locally", self.image)),
            Err(e) => (false, e),
        };
        WorkspaceInfo { provider: WorkspaceProviderId::Container, ready, detail: Some(detail) }
    }

    fn prepare(&self, req: &PrepareReq) -> Result<Prepared, WsError> {
        let repo = Self::as_host_repo(&req.repo)?;
        let spawner = req.spawner.clone().unwrap_or_else(|| SessionId::parse(format!("session:{}", req.ulid)).expect("ulid"));
        Ok(self.ws.prepare_for(&repo, &req.ulid, &spawner)?)
    }

    /// `docker run` of the pinned image around the harness command. Env values reach the
    /// container by name from the docker client's own env, so no token is on a command line.
    fn launch(&self, prepared: &Prepared, cmd: LaunchCmd) -> Launch {
        let ulid = prepared.worktree.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default();
        let name = container_name(&ulid);
        let env_of = |k: &str| cmd.env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
        let user = format!("{}:{}", unsafe { libc::getuid() }, unsafe { libc::getgid() });
        let session = format!("session:{ulid}");
        let mut args: Vec<String> = ["run", "--rm", "-i", "--pull", "never", "--network", "host", "--user", &user, "--name", &name].map(String::from).to_vec();
        args.extend(["--label".into(), format!("alethio.node={}", self.node), "--label".into(), format!("alethio.session={session}")]);
        args.extend(["-w".into(), cmd.cwd.display().to_string()]);
        let mut mount = |host: &Path, ro: bool| {
            let p = host.display().to_string();
            args.extend(["-v".into(), format!("{p}:{p}{}", if ro { ":ro" } else { "" })]);
        };
        mount(&prepared.worktree, false);
        if let Some(home) = env_of("HOME") {
            mount(Path::new(&home), false);
        }
        mount(&self.harness_dir, true);
        let in_image_node = cmd.program.file_name().is_some_and(|f| f == "node");
        if !in_image_node {
            mount(&cmd.program, true);
        }
        for var in FILE_VARS {
            if let Some(f) = env_of(var).filter(|f| Path::new(f).is_file()) {
                mount(Path::new(&f), true);
            }
        }
        args.extend(["-e".into(), format!("PATH={IMAGE_PATH}")]);
        for (k, _) in cmd.env.iter().filter(|(k, _)| k != "PATH") {
            args.extend(["-e".into(), k.clone()]);
        }
        args.push(self.image.clone());
        args.push(if in_image_node { "node".into() } else { cmd.program.display().to_string() });
        args.extend(cmd.args.iter().cloned());
        let mut env: Vec<(String, String)> = cmd.env.iter().filter(|(k, _)| k != "PATH").cloned().collect();
        env.push(("PATH".into(), IMAGE_PATH.into()));
        if let Ok(host) = std::env::var("DOCKER_HOST") {
            env.push(("DOCKER_HOST".into(), host));
        }
        let docker_cmd = LaunchCmd { program: self.docker.clone(), args, env, cwd: cmd.cwd };
        Launch { cmd: docker_cmd, group: PeerGroup::Container { name, pidns: 0, cgroup: None } }
    }

    fn checkpoint(&self, store: &Store, end: TurnEnd) -> Result<Option<Checkpoint>, WsError> {
        Ok(self.ws.end_turn(store, end)?)
    }

    fn discard(&self, prepared: &Prepared) -> Result<(), WsError> {
        let ulid = prepared.worktree.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default();
        remove(&self.docker, &container_name(&ulid))?;
        if prepared.worktree.exists() {
            let wt = prepared.worktree.display().to_string();
            self.ws.git().run(&prepared.worktree, &["worktree", "remove", "--force", &wt])?;
        }
        Ok(())
    }
}

/// After `docker run` started: waits for the container's init, reads its pid namespace (and
/// its id for the cgroup cross-check of P0 row 10), and binds the session's peers to it.
pub async fn bind_peer(session: &SessionId, group: &PeerGroup) -> Result<PeerGroup, String> {
    let PeerGroup::Container { name, .. } = group else { return Ok(group.clone()) };
    let docker = docker_bin();
    let t = Instant::now();
    loop {
        let out = tokio::process::Command::new(&docker).args(["inspect", "-f", "{{.State.Pid}} {{.Id}}", name]).stdin(std::process::Stdio::null()).output().await.map_err(|e| format!("docker: {e}"))?;
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        let mut parts = text.split_whitespace();
        if let (Some(Ok(pid)), Some(id)) = (parts.next().map(str::parse::<i32>), parts.next())
            && pid > 0
            && let Some(ns) = crate::peer::pidns(pid)
        {
            let cgroup = crate::p0::CGROUP_CROSS_CHECK.then(|| id.to_string());
            crate::peer::bind_container(session, crate::peer::ContainerPeer { name: name.clone(), pidns: ns, cgroup: cgroup.clone() });
            return Ok(PeerGroup::Container { name: name.clone(), pidns: ns, cgroup });
        }
        if t.elapsed() > START_WITHIN {
            return Err(format!("container {name} did not start within {}s", START_WITHIN.as_secs()));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Ends a container harness, if the session has one: forgets its peer binding and removes the
/// container. Idempotent.
pub fn stop(session: &SessionId) {
    if let Some(c) = crate::peer::unbind_container(session) {
        let _ = remove(&docker_bin(), &c.name);
    }
}
