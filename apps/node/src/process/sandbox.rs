//! The sandbox (M5.2 §1.9): the `SandboxSpec` a session's tree runs under, built from the two
//! data files and the node's recorded dirs (`spec.rs`), and the SBPL text `sandbox-exec` takes
//! for it (`profile.rs`). The guard and the self-test that run it are S1b's.

mod profile;
mod spec;

use std::path::{Path, PathBuf};

pub use profile::profile;
pub use spec::{NodeDirs, SandboxData, SessionRef, SessionWorkspace, real_path, spec};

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
    pub network: Network,
    pub grant: LoginGrant,
}

/// Phase 2 adds `ClaudeKeychain` for a Claude-login session's tree (M5.2-PHASE2-PLAN.md).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoginGrant {
    /// Every session and hub server. Also denies /Library/Keychains, the Security server (never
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

/// `alethio-node guard --self-test` under the real profile: one probe per denied class, each
/// of which must be refused, with the canaries planted in `data_dir` and a scratch session home
/// under `work_root`.
pub async fn self_test(data_dir: &Path, work_root: &Path) -> SandboxHealth {
    let _ = (data_dir, work_root);
    SandboxHealth::Failed("sandbox not built".into())
}

pub const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

/// `sandbox-exec -p <profile> -D ... -- program args`, with every descriptor above 2 closed in
/// the child before exec: a sandbox cannot stop a read through a descriptor the process already
/// holds (P0-A row 22), so none of the node's open files may reach the tree.
#[cfg(target_os = "macos")]
pub fn command(spec: &SandboxSpec, program: &Path, args: &[String]) -> std::process::Command {
    use std::os::unix::process::CommandExt as _;
    let (text, params) = profile(spec);
    let mut cmd = std::process::Command::new(SANDBOX_EXEC);
    cmd.arg("-p").arg(text);
    for (name, path) in params {
        let mut d = std::ffi::OsString::from(format!("{name}="));
        d.push(path);
        cmd.arg("-D").arg(d);
    }
    cmd.arg("--").arg(program).args(args);
    let mut fds = FdList::new();
    // SAFETY: the closure only makes the proc_pidinfo and close syscalls, into a buffer
    // allocated before fork.
    unsafe { cmd.pre_exec(move || fds.close_above_2()) };
    cmd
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

    fn close_above_2(&mut self) -> std::io::Result<()> {
        let size = std::mem::size_of::<libc::proc_fdinfo>();
        let bytes = (self.0.capacity() * size) as i32;
        // SAFETY: the buffer holds `bytes` bytes of proc_fdinfo.
        let n = unsafe { libc::proc_pidinfo(libc::getpid(), libc::PROC_PIDLISTFDS, 0, self.0.as_mut_ptr().cast(), bytes) };
        if n <= 0 || n >= bytes {
            return Err(std::io::Error::other("cannot list open descriptors"));
        }
        // SAFETY: the kernel filled `n` bytes, a whole number of entries.
        unsafe { self.0.set_len(n as usize / size) };
        for fd in self.0.iter().map(|f| f.proc_fd).filter(|fd| *fd > 2) {
            // SAFETY: closing a descriptor this child holds.
            unsafe { libc::close(fd) };
        }
        Ok(())
    }
}
