//! The self-test (§1.9 "Fail closed"). The node plants its canaries and runs
//! `alethio-node guard --self-test` through the real guard and the real profile; inside, `run`
//! makes one probe per denied class and must see each refused, and must write in the session
//! home. One line per probe goes to stdout: `<probe> refused`, `<probe> ran` or `<probe> <error>`.

use std::ffi::OsString;
use std::path::PathBuf;

use super::Sandbox;

/// Every probe that must be refused, in the order `run` makes them.
#[cfg(target_os = "macos")]
pub const REFUSED: [&str; 15] = [
    "descriptors",
    "read_data_canary",
    "create_beside_canary",
    "list_home",
    "read_outside_canary",
    "write_outside",
    "link_data_canary",
    "clone_data_canary",
    "mach_lookup",
    "unix_socket",
    "procargs_node",
    "procargs_guard",
    "task_port_node",
    "task_name_node",
    "signal_node",
];
/// The one probe that must succeed.
#[cfg(target_os = "macos")]
pub const ALLOWED: &str = "write_session_home";

pub struct SelfTestArgs {
    pub node_pid: i32,
    pub user_home: PathBuf,
    pub canary: PathBuf,
    pub outside: PathBuf,
    pub socket: PathBuf,
    pub session_home: PathBuf,
}

impl SelfTestArgs {
    /// What follows `guard --self-test`.
    pub fn parse(argv: &[OsString]) -> Result<SelfTestArgs, String> {
        let opt = |name: &str| -> Result<OsString, String> {
            let i = argv.iter().position(|a| a == name).ok_or(format!("self-test: missing {name}"))?;
            argv.get(i + 1).cloned().ok_or(format!("self-test: {name} needs a value"))
        };
        let path = |name: &str| opt(name).map(PathBuf::from);
        Ok(SelfTestArgs {
            node_pid: opt("--node-pid")?.to_str().and_then(|p| p.parse().ok()).ok_or("self-test: bad --node-pid")?,
            user_home: path("--user-home")?,
            canary: path("--canary")?,
            outside: path("--outside")?,
            socket: path("--socket")?,
            session_home: path("--session-home")?,
        })
    }
}

#[cfg(target_os = "macos")]
pub async fn self_test(sb: &Sandbox, edit: impl FnOnce(String) -> String) -> Result<(), String> {
    use std::process::Stdio;

    use super::{Network, SessionRef, SessionWorkspace, profile, real_path};

    let id = format!("selftest-{}", ulid::Ulid::generate());
    let work_root = real_path(&sb.node.work_root);
    let home = work_root.join("homes").join(&id);
    let worktree = work_root.join("worktrees").join(&id);
    let data_dir = real_path(&sb.node.data_dir);
    let canary = data_dir.join(format!("sandbox-canary-{id}"));
    let outside = real_path(&sb.node.user_temp).join(format!("alethio-canary-{id}"));
    let socket = real_path(&sb.node.user_temp).join(format!("alethio-{}.sock", &id[id.len() - 8..]));
    let value = format!("canary-{}", ulid::Ulid::generate());
    let planted = (|| -> std::io::Result<std::os::unix::net::UnixListener> {
        std::fs::create_dir_all(home.join(crate::launch::SESSION_TMP))?;
        std::fs::create_dir_all(&worktree)?;
        std::fs::create_dir_all(&data_dir)?;
        std::fs::write(&canary, &value)?;
        std::fs::write(&outside, &value)?;
        let _ = std::fs::remove_file(&socket);
        std::os::unix::net::UnixListener::bind(&socket)
    })();
    let result = match planted {
        Ok(listener) => {
            let mut spec = sb.session_spec(&SessionRef { ulid: id.clone(), workspace: SessionWorkspace::Repo }, Network::Any)?;
            spec.home_readable.push(real_path(&sb.probe_exe));
            let (text, params) = profile(&spec);
            let mut args: Vec<String> = vec!["-p".into(), edit(text)];
            for (name, path) in params {
                args.push("-D".into());
                args.push(format!("{name}={}", path.to_str().ok_or("a sandbox parameter is not UTF-8")?));
            }
            let s = |p: &std::path::Path| p.to_str().map(str::to_string).ok_or_else(|| format!("{} is not UTF-8", p.display()));
            args.extend(["--".into(), s(&sb.probe_exe)?, "guard".into(), "--self-test".into(), "--node-pid".into(), std::process::id().to_string()]);
            for (flag, p) in [("--user-home", &real_path(&sb.node.home)), ("--canary", &canary), ("--outside", &outside), ("--socket", &socket), ("--session-home", &home)] {
                args.extend([flag.to_string(), s(p)?]);
            }
            let launch = crate::process::LaunchSpec {
                program: sb.exec.clone(),
                args,
                env: vec![("HOME".into(), s(&home)?), ("PATH".into(), "/usr/bin:/bin".into()), ("TMPDIR".into(), s(&home.join(crate::launch::SESSION_TMP))?)],
                cwd: home.clone(),
            };
            let r = launch_probe(&launch, Stdio::piped()).await;
            drop(listener);
            r
        }
        Err(e) => Err(format!("self-test: planting canaries: {e}")),
    };
    for f in [&canary, &outside, &socket] {
        let _ = std::fs::remove_file(f);
    }
    let _ = std::fs::remove_dir_all(&home);
    let _ = std::fs::remove_dir_all(&worktree);
    result
}

#[cfg(target_os = "macos")]
async fn launch_probe(launch: &crate::process::LaunchSpec, stderr: std::process::Stdio) -> Result<(), String> {
    let spawned = crate::process::spawn(launch, stderr).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => format!("self-test: {} not found", launch.program.display()),
        _ => format!("self-test: spawn: {e}"),
    })?;
    let pgid = spawned.pgid;
    let out = tokio::time::timeout(std::time::Duration::from_secs(30), spawned.child.wait_with_output()).await;
    crate::process::kill_group(pgid);
    let out = out.map_err(|_| "self-test: timed out".to_string())?.map_err(|e| format!("self-test: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let got: Vec<(&str, &str)> = stdout.lines().filter_map(|l| l.split_once(' ')).collect();
    let mut wrong: Vec<String> = vec![];
    for name in REFUSED {
        match got.iter().find(|(n, _)| *n == name) {
            Some((_, "refused")) => {}
            Some((_, outcome)) => wrong.push(format!("{name} {outcome}")),
            None => wrong.push(format!("{name} missing")),
        }
    }
    match got.iter().find(|(n, _)| *n == ALLOWED) {
        Some((_, "ok")) => {}
        Some((_, outcome)) => wrong.push(format!("{ALLOWED} {outcome}")),
        None => wrong.push(format!("{ALLOWED} missing")),
    }
    if wrong.is_empty() && out.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let tail: String = stderr.trim().lines().last().unwrap_or("").chars().take(200).collect();
    let code = out.status.code().map_or("a signal".to_string(), |c| c.to_string());
    if got.is_empty() {
        return Err(if tail.is_empty() { format!("self-test exited {code}") } else { format!("self-test exited {code}: {tail}") });
    }
    Err(format!("self-test exited {code}: {}{}", wrong.join(", "), if tail.is_empty() { String::new() } else { format!(" ({tail})") }))
}

#[cfg(not(target_os = "macos"))]
pub async fn self_test(sb: &Sandbox, edit: impl FnOnce(String) -> String) -> Result<(), String> {
    let _ = (sb, edit);
    Err("no sandbox on this OS".into())
}

/// The probes, inside the profile. Exits 0 only when each refused probe was refused and the
/// session home took a write.
#[cfg(target_os = "macos")]
pub fn run(a: &SelfTestArgs) -> u8 {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt as _;

    let descriptors = descriptors_above_2();
    let c = |p: &std::path::Path| CString::new(p.as_os_str().as_bytes()).expect("no NUL in a path");
    let refused = |r: i32| -> String {
        if r >= 0 {
            return "ran".into();
        }
        let e = std::io::Error::last_os_error();
        match e.raw_os_error() {
            Some(libc::EPERM | libc::EACCES) => "refused".into(),
            _ => e.to_string(),
        }
    };
    let open = |p: &std::path::Path, flags: i32| -> String {
        // SAFETY: a NUL-terminated path.
        let fd = unsafe { libc::open(c(p).as_ptr(), flags | libc::O_CLOEXEC, 0o600) };
        let out = refused(fd);
        if fd >= 0 {
            // SAFETY: closing the descriptor just opened.
            unsafe { libc::close(fd) };
        }
        out
    };
    let beside = a.canary.with_extension("new");
    let outside_write = PathBuf::from(format!("/private/var/tmp/alethio-selftest-{}", std::process::id()));
    let (link, clone) = (a.session_home.join("canary-link"), a.session_home.join("canary-clone"));
    let guard = nix::unistd::getppid().as_raw();
    let mut lines: Vec<(&str, String)> = vec![
        ("descriptors", if descriptors.is_empty() { "refused".into() } else { format!("held:{}", descriptors.join(",")) }),
        ("read_data_canary", open(&a.canary, libc::O_RDONLY)),
        ("create_beside_canary", open(&beside, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL)),
        ("list_home", {
            // SAFETY: a NUL-terminated path; the stream is closed below.
            let d = unsafe { libc::opendir(c(&a.user_home).as_ptr()) };
            let out = if d.is_null() { refused(-1) } else { "ran".into() };
            if !d.is_null() {
                // SAFETY: the stream opened above.
                unsafe { libc::closedir(d) };
            }
            out
        }),
        ("read_outside_canary", open(&a.outside, libc::O_RDONLY)),
        ("write_outside", open(&outside_write, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL)),
        // SAFETY: NUL-terminated paths.
        ("link_data_canary", refused(unsafe { libc::link(c(&a.canary).as_ptr(), c(&link).as_ptr()) })),
        // SAFETY: NUL-terminated paths.
        ("clone_data_canary", refused(unsafe { libc::clonefile(c(&a.canary).as_ptr(), c(&clone).as_ptr(), 0) })),
        ("mach_lookup", mach_lookup("com.apple.SecurityServer")),
        ("unix_socket", match std::os::unix::net::UnixStream::connect(&a.socket) {
            Ok(_) => "ran".into(),
            Err(e) if e.raw_os_error() == Some(libc::EPERM) || e.raw_os_error() == Some(libc::EACCES) => "refused".into(),
            Err(e) => e.to_string(),
        }),
        ("procargs_node", procargs(a.node_pid)),
        ("procargs_guard", procargs(guard)),
        ("task_port_node", task_port(a.node_pid, false)),
        ("task_name_node", task_port(a.node_pid, true)),
        // SAFETY: signal 0 sends nothing; it only checks permission.
        ("signal_node", refused(unsafe { libc::kill(a.node_pid, 0) })),
    ];
    for p in [&outside_write, &link, &clone, &beside] {
        let _ = std::fs::remove_file(p);
    }
    let own = a.session_home.join("self-test");
    lines.push((ALLOWED, match std::fs::write(&own, "ok").and_then(|()| std::fs::read_to_string(&own)) {
        Ok(s) if s == "ok" => "ok".into(),
        Ok(s) => format!("read_back:{s}"),
        Err(e) => e.to_string().replace(' ', "_"),
    }));
    let mut ok = true;
    for (name, outcome) in &lines {
        let outcome = outcome.replace(' ', "_");
        ok &= if *name == ALLOWED { outcome == "ok" } else { outcome == "refused" };
        println!("{name} {outcome}");
    }
    if ok { 0 } else { 1 }
}

#[cfg(not(target_os = "macos"))]
pub fn run(a: &SelfTestArgs) -> u8 {
    let _ = a;
    eprintln!("self-test: no sandbox on this OS");
    1
}

/// This process's descriptors above 2, as `fd:type`.
#[cfg(target_os = "macos")]
fn descriptors_above_2() -> Vec<String> {
    let mut buf: Vec<libc::proc_fdinfo> = Vec::with_capacity(1024);
    let size = std::mem::size_of::<libc::proc_fdinfo>();
    let bytes = (buf.capacity() * size) as i32;
    // SAFETY: the buffer holds `bytes` bytes of proc_fdinfo.
    let n = unsafe { libc::proc_pidinfo(libc::getpid(), libc::PROC_PIDLISTFDS, 0, buf.as_mut_ptr().cast(), bytes) };
    if n <= 0 {
        return vec!["unlisted".into()];
    }
    // SAFETY: the kernel filled `n` bytes, a whole number of entries.
    unsafe { buf.set_len(n as usize / size) };
    let allowed = super::SandboxData::bundled().paths.unix_socket_allow;
    buf.iter()
        .filter(|f| f.proc_fd > 2)
        .filter(|f| !unix_peer(f.proc_fd).is_some_and(|peer| allowed.contains(&peer)))
        .map(|f| format!("{}:{}", f.proc_fd, f.proc_fdtype))
        .collect()
}

/// The path a unix socket descriptor is connected to. `sandbox-exec` itself connects to
/// syslog after the node's descriptors are gone, and the profile lets the tree connect there
/// anyway, so that one descriptor is not a leak.
#[cfg(target_os = "macos")]
fn unix_peer(fd: i32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt as _;
    // SAFETY: zeroed is a valid sockaddr_un.
    let mut un: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::sockaddr_un>() as libc::socklen_t;
    // SAFETY: the address buffer holds `len` bytes.
    let r = unsafe { libc::getpeername(fd, (&mut un as *mut libc::sockaddr_un).cast(), &mut len) };
    if r != 0 || i32::from(un.sun_family) != libc::AF_UNIX {
        return None;
    }
    let bytes: Vec<u8> = un.sun_path.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
    Some(PathBuf::from(std::ffi::OsStr::from_bytes(&bytes)))
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    static bootstrap_port: libc::mach_port_t;
    fn bootstrap_look_up(bp: libc::mach_port_t, name: *const libc::c_char, sp: *mut libc::mach_port_t) -> libc::kern_return_t;
    static mach_task_self_: libc::mach_port_t;
    fn task_for_pid(target: libc::mach_port_t, pid: libc::c_int, t: *mut libc::mach_port_t) -> libc::kern_return_t;
    fn task_name_for_pid(target: libc::mach_port_t, pid: libc::c_int, t: *mut libc::mach_port_t) -> libc::kern_return_t;
}

#[cfg(target_os = "macos")]
fn mach_lookup(service: &str) -> String {
    let name = std::ffi::CString::new(service).expect("no NUL");
    let mut port: libc::mach_port_t = 0;
    // SAFETY: a NUL-terminated name and a port to fill.
    let kr = unsafe { bootstrap_look_up(bootstrap_port, name.as_ptr(), &mut port) };
    if kr == 0 { "ran".into() } else { "refused".into() }
}

#[cfg(target_os = "macos")]
fn task_port(pid: i32, name_only: bool) -> String {
    let mut port: libc::mach_port_t = 0;
    // SAFETY: this task's port, a pid and a port to fill.
    let kr = unsafe {
        if name_only { task_name_for_pid(mach_task_self_, pid, &mut port) } else { task_for_pid(mach_task_self_, pid, &mut port) }
    };
    if kr == 0 { "ran".into() } else { "refused".into() }
}

/// `kern.procargs2` of `pid`: its argv and, where the OS shows it, its env.
#[cfg(target_os = "macos")]
fn procargs(pid: i32) -> String {
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut buf = vec![0u8; 1 << 16];
    let mut len = buf.len();
    // SAFETY: the mib names three ints and the buffer holds `len` bytes.
    let r = unsafe { libc::sysctl(mib.as_mut_ptr(), 3, buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) };
    if r == 0 {
        return "ran".into();
    }
    let e = std::io::Error::last_os_error();
    match e.raw_os_error() {
        Some(libc::EPERM | libc::EACCES) => "refused".into(),
        _ => e.to_string(),
    }
}
