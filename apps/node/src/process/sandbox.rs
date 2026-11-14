//! The sandbox (M5.2 §1.9): the `SandboxSpec` a session's tree runs under, built from the two
//! data files and the node's recorded dirs (`spec.rs`), the SBPL text `sandbox-exec` takes for
//! it (`profile.rs`), and the self-test that must see every denied class refused before a
//! sandboxed launch (`probe.rs` is its side inside the profile).

mod probe;
mod profile;
mod spec;

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use futures::future::BoxFuture;

pub use probe::{SelfTestArgs, run as run_probe};
pub use profile::profile;
pub use spec::{NodeDirs, SandboxData, SessionRef, SessionWorkspace, real_path, spec};

use super::LaunchSpec;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SandboxSpec {
    /// The user's HOME: every read under it is denied unless `home_readable` allows it.
    pub home: PathBuf,
    /// Reads under the user's HOME are denied except these: the harness tree, the toolchain
    /// subpaths and named entries in sandbox-paths.json, and this session's paths outside
    /// the denied roots below.
    pub home_readable: Vec<PathBuf>,
    /// Reads denied wherever they are, by real path: every path in credential-paths.json,
    /// existing or not (resolved through its longest existing ancestor), the node's data dir,
    /// the whole work root, the control plane's storage dir, the user's per-user temp and cache
    /// dirs, and `/Volumes`.
    pub denied_anywhere: Vec<PathBuf>,
    /// The few paths inside a denied root that this session needs, allowed after
    /// `denied_anywhere`: this session's home, worktree and TMPDIR, the worktree's gitdir and
    /// the repo's common gitdir (all under the work root).
    pub carve_outs: Vec<PathBuf>,
    /// File names re-denied for reading inside `home_readable` (`credentials`, `.npmrc`, ...).
    pub redenied_names: Vec<String>,
    /// Writes are denied everywhere except these: this session's home, worktree and TMPDIR,
    /// the worktree's gitdir and common gitdir minus `read_only`, and the system paths in
    /// sandbox-paths.json.
    pub writable: Vec<PathBuf>,
    /// Write denied even inside `writable`: the approval files in the session home, the
    /// worktree's `.git` file, the gitdirs' `config`, `config.worktree` and `hooks/`, and the
    /// worktree admin dir's `commondir` and `gitdir` files.
    pub read_only: Vec<PathBuf>,
    /// The common gitdir's `worktrees` dir: every `worktrees/*/{commondir,gitdir,config,
    /// config.worktree}` in it is read-only, including admin dirs made after launch, which a
    /// list of paths cannot name.
    pub read_only_admin: Option<PathBuf>,
    /// Directory entries that may not be created, renamed, unlinked or replaced, so the
    /// `read_only` files inside them cannot be swapped by moving a directory.
    pub fixed_dirs: Vec<PathBuf>,
    /// Mach services the tree may look up; every other lookup is denied.
    pub mach_allow: Vec<String>,
    /// Unix sockets the tree may connect to outside its own dirs; every other is denied.
    pub unix_socket_allow: Vec<PathBuf>,
    /// Variables every launch under this spec sets, replacing the launch's own value: the fixed
    /// `env_set` values, the `cache_vars` pointed into the session home, and the node's own
    /// value of each `locator_vars` name that is set.
    pub env: Vec<(String, String)>,
    pub network: Network,
    pub grant: LoginGrant,
}

/// Phase 2 adds `ClaudeKeychain` for a Claude-login session's tree (M5.2-PHASE2-PLAN.md).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoginGrant {
    /// Every session and hub server. Also denies the system keychain dir (a path in credential-paths.json), the Security server (never
    /// in `mach_allow`), Apple Events, process-info on other pids, any other process's task
    /// port and `signal` to any process outside the same sandbox.
    None,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Network {
    Any,
    /// A Codex tree under `danger-full-access` (P0-A row 6a): its model calls go to the node's
    /// loopback gateway, and its commands keep the no-network limit Codex's own sandbox gave.
    LoopbackOnly,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SandboxHealth {
    Ok,
    Failed(String),
}

pub const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

/// How a launch reads `Logins::any_on` under `launch_gate` (§1.6): `register` runs with the
/// answer before the gate is released, and the answer is returned. `Logins` is the node's;
/// tests pass a stub.
pub trait LaunchGate: Send + Sync {
    fn decide<'a>(&'a self, register: Box<dyn FnOnce(bool) + Send + 'a>) -> BoxFuture<'a, bool>;
}

impl LaunchGate for crate::logins::Logins {
    fn decide<'a>(&'a self, register: Box<dyn FnOnce(bool) + Send + 'a>) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let _gate = self.launch_gate().await;
            let on = self.any_on();
            register(on);
            on
        })
    }
}

/// What the node launches sandboxed trees with: the data, its own dirs, and the self-test's
/// last result.
pub struct Sandbox {
    pub data: SandboxData,
    pub node: NodeDirs,
    /// `sandbox-exec`; a test points it at a missing or failing program.
    pub exec: PathBuf,
    /// The `alethio-node` the self-test runs as its probe.
    pub probe_exe: PathBuf,
    health: Mutex<SandboxHealth>,
}

impl Sandbox {
    pub fn new(data: SandboxData, node: NodeDirs, probe_exe: PathBuf) -> Sandbox {
        Sandbox { data, node, exec: SANDBOX_EXEC.into(), probe_exe, health: Mutex::new(SandboxHealth::Failed("the self-test has not run".into())) }
    }

    pub fn health(&self) -> SandboxHealth {
        self.health.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    pub fn session_spec(&self, session: &SessionRef, network: Network) -> Result<SandboxSpec, String> {
        spec(&self.data, &self.node, session, network)
    }

    /// A hub server of `session`: no session path, and `dir` (its working dir and log, under
    /// `<work_root>/hub/<session>`) as its only carve-out and writable dir.
    pub fn hub_spec(&self, session: &SessionRef, dir: &Path) -> Result<SandboxSpec, String> {
        let base = self.session_spec(session, Network::Any)?;
        let dir = real_path(dir);
        let mut writable = vec![dir.clone()];
        writable.extend(self.data.paths.writable_system.iter().cloned());
        Ok(SandboxSpec { carve_outs: vec![dir], writable, read_only: vec![], read_only_admin: None, fixed_dirs: vec![], ..base })
    }

    /// `launch` run as `sandbox-exec -p <profile> -D ... -- <program> <args>`.
    pub fn wrap(&self, spec: &SandboxSpec, launch: &mut LaunchSpec) -> Result<(), String> {
        let mut args: Vec<String> = argv(spec).into_iter().map(|a| a.into_string().map_err(|a| format!("sandbox parameter {a:?} is not UTF-8"))).collect::<Result<_, _>>()?;
        args.push("--".into());
        args.push(launch.program.to_str().ok_or_else(|| format!("{} is not UTF-8", launch.program.display()))?.into());
        args.append(&mut launch.args);
        launch.args = args;
        for (name, value) in &spec.env {
            launch.env.retain(|(n, _)| n != name);
            launch.env.push((name.clone(), value.clone()));
        }
        launch.program = self.exec.clone();
        Ok(())
    }

    /// Runs the self-test and records its result.
    pub async fn self_test(&self) -> SandboxHealth {
        self.self_test_with(|t| t).await
    }

    /// The self-test with the profile text passed through `edit` first, so a test can drop one
    /// class's rule and see the self-test fail.
    pub async fn self_test_with(&self, edit: impl FnOnce(String) -> String) -> SandboxHealth {
        let health = probe::self_test(self, edit).await.map_or_else(SandboxHealth::Failed, |()| SandboxHealth::Ok);
        *self.health.lock().unwrap_or_else(PoisonError::into_inner) = health.clone();
        health
    }
}

/// Makes each of `spec`'s fixed dirs that does not exist yet. The profile denies a tree creating
/// a fixed dir, so a harness whose launch wrote no file there (dsh on the gateway and its `.dsh`)
/// could not make it and then could not start.
pub fn make_fixed_dirs(spec: &SandboxSpec) -> Result<(), String> {
    for d in &spec.fixed_dirs {
        std::fs::create_dir_all(d).map_err(|e| format!("{}: {e}", d.display()))?;
    }
    Ok(())
}

/// `-p <profile>` and one `-D NAME=path` per parameter.
fn argv(spec: &SandboxSpec) -> Vec<OsString> {
    let (text, params) = profile(spec);
    let mut out: Vec<OsString> = vec!["-p".into(), text.into()];
    for (name, path) in params {
        let mut d = OsString::from(format!("{name}="));
        d.push(path);
        out.push("-D".into());
        out.push(d);
    }
    out
}

/// `sandbox-exec -p <profile> -D ... -- program args`, with every descriptor above 2 closed in
/// the child before exec.
#[cfg(target_os = "macos")]
pub fn command(spec: &SandboxSpec, program: &Path, args: &[String]) -> std::process::Command {
    let mut cmd = std::process::Command::new(SANDBOX_EXEC);
    cmd.args(argv(spec)).arg("--").arg(program).args(args);
    close_fds_above_2(&mut cmd, None);
    cmd
}

/// Closes every descriptor above 2 at the child's exec: a sandbox cannot stop a read through a
/// descriptor the process already holds (P0-A row 22), so none of the node's open files may
/// reach a tree, whatever opened it and with or without close-on-exec. The child marks each one
/// close-on-exec rather than closing it, so std's own exec-error pipe works until the exec.
/// `keep` is the one descriptor a caller hands on on purpose: the desktop's listener for workerd.
#[cfg(target_os = "macos")]
pub fn close_fds_above_2(cmd: &mut std::process::Command, keep: Option<i32>) {
    use std::os::unix::process::CommandExt as _;
    let mut fds = FdList::new();
    // SAFETY: the closure only makes the proc_pidinfo and fcntl syscalls, into a buffer
    // allocated before fork.
    unsafe { cmd.pre_exec(move || fds.close_above_2(keep)) };
}

#[cfg(not(target_os = "macos"))]
pub fn close_fds_above_2(cmd: &mut std::process::Command, keep: Option<i32>) {
    let _ = (cmd, keep);
}

/// A buffer for `PROC_PIDLISTFDS`, sized in the parent so the child allocates nothing.
#[cfg(target_os = "macos")]
struct FdList(Vec<libc::proc_fdinfo>);

#[cfg(target_os = "macos")]
impl FdList {
    fn new() -> FdList {
        let open = std::fs::read_dir("/dev/fd").map(|d| d.count()).unwrap_or(0);
        FdList(Vec::with_capacity(open * 2 + 256))
    }

    fn close_above_2(&mut self, keep: Option<i32>) -> std::io::Result<()> {
        let size = std::mem::size_of::<libc::proc_fdinfo>();
        let bytes = (self.0.capacity() * size) as i32;
        // SAFETY: the buffer holds `bytes` bytes of proc_fdinfo.
        let n = unsafe { libc::proc_pidinfo(libc::getpid(), libc::PROC_PIDLISTFDS, 0, self.0.as_mut_ptr().cast(), bytes) };
        if n <= 0 || n >= bytes {
            return Err(std::io::Error::other("cannot list open descriptors"));
        }
        // SAFETY: the kernel filled `n` bytes, a whole number of entries.
        unsafe { self.0.set_len(n as usize / size) };
        for fd in self.0.iter().map(|f| f.proc_fd).filter(|fd| *fd > 2 && Some(*fd) != keep) {
            // SAFETY: flags on a descriptor this child holds.
            if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
                return Err(std::io::Error::last_os_error());
            }
        }
        Ok(())
    }
}
