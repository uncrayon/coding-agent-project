//! The local stack: what the shell runs and with exactly which environment and arguments.
//!
//! An agent runs as the same OS user and can read a sidecar's environment and command line
//! without an approval, so both are closed lists here (docs/M5-PLAN.md §1.2): workerd's holds
//! no signing material, and nothing taken from the shell's own environment can add a flag.

use std::ffi::OsString;
use std::io::{self, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use alethio_protocol::SidecarName;

use crate::dirs::AppDirs;
use crate::supervisor::SidecarSpec;

/// workerd's whole environment. No `ALETHIO_SEAL_KEY`, `ALETHIO_REPL_SECRET`, `ALETHIO_CP_*`,
/// `ALETHIO_WIPE_UNTIL` or proxy variable: workerd makes no outbound call in the desktop.
pub const WORKERD_ENV: [&str; 7] = ["ALETHIO_ORIGINS", "ALETHIO_BOOTSTRAP_CODES", "ALETHIO_PAIRING_EPOCH", "PATH", "HOME", "LANG", "TMPDIR"];

/// The node's whole environment; the last four only when the shell has them.
pub const NODE_ENV: [&str; 8] = ["PATH", "HOME", "LANG", "TMPDIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE"];
const NODE_ENV_PASSED: [&str; 4] = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE"];

/// The variable a test run uses to cap model spend; it can only add limits.
pub const TEST_LIMITS_VAR: &str = "ALETHIO_DESKTOP_GATEWAY_TEST_LIMITS";

#[cfg(target_os = "macos")]
const SYSTEM_PATH: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
#[cfg(not(target_os = "macos"))]
const SYSTEM_PATH: &[&str] = &["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/// The bundle's read-only resources (or, in a dev build, their stand-ins).
#[derive(Clone, Debug, PartialEq)]
pub struct Paths {
    pub alethio_node: PathBuf,
    pub workerd: PathBuf,
    /// The bundled Node.js binary.
    pub node_runtime: PathBuf,
    pub cp_config: PathBuf,
    pub codes_mjs: PathBuf,
    /// `harness/`: the bundled `codex`, `pi`, `dsh`, `opencode` trees.
    pub harness: PathBuf,
    pub gateway_models: Vec<String>,
}

impl Paths {
    /// The resources layout of docs/M5-PLAN.md §1.8.
    pub fn from_resources(res: &Path) -> io::Result<Self> {
        let profile: serde_json::Value = serde_json::from_slice(&std::fs::read(res.join("gateway-profile.json"))?)?;
        let gateway_models = profile["models"].as_array().map(|m| m.iter().filter_map(|x| x["id"].as_str().map(str::to_string)).collect()).unwrap_or_default();
        Ok(Paths {
            alethio_node: res.join("bin/alethio-node"),
            workerd: res.join("bin/workerd"),
            node_runtime: res.join("node/bin/node"),
            cp_config: res.join("cp/workerd.capnp"),
            codes_mjs: res.join("cp/codes.mjs"),
            harness: res.join("harness"),
            gateway_models,
        })
    }
}

/// What the shell decided at boot.
#[derive(Clone, Debug, PartialEq)]
pub struct Resolved {
    pub port: u16,
    /// The user's `claude` when it is in the supported range; otherwise `serve --claude-bin none`.
    pub claude: Option<PathBuf>,
}

/// `max_calls` and `max_output_tokens`, each a positive integer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct TestLimits {
    pub max_calls: Option<u64>,
    pub max_output_tokens: Option<u64>,
}

/// Parses `ALETHIO_DESKTOP_GATEWAY_TEST_LIMITS`. Anything but `max_calls=<n>` and
/// `max_output_tokens=<n>` with positive integers is refused whole, with the reason to log.
pub fn parse_test_limits(raw: Option<&str>) -> (Option<TestLimits>, Option<String>) {
    let Some(raw) = raw else { return (None, None) };
    let mut l = TestLimits::default();
    for part in raw.split(',') {
        let n = |v: &str| v.parse::<u64>().ok().filter(|n| *n > 0);
        match part.split_once('=') {
            Some(("max_calls", v)) if l.max_calls.is_none() && n(v).is_some() => l.max_calls = n(v),
            Some(("max_output_tokens", v)) if l.max_output_tokens.is_none() && n(v).is_some() => l.max_output_tokens = n(v),
            _ => return (None, Some(format!("{TEST_LIMITS_VAR} ignored: {part:?} is not max_calls=<n> or max_output_tokens=<n> with n > 0"))),
        }
    }
    (Some(l), None)
}

/// `alethio-node serve`'s argument list. It reads no environment, so nothing outside the shell
/// can add `--unsafe-trust-peer-pid`, `--probe-timeouts` or any flag but the test limits.
pub fn serve_args(dirs: &AppDirs, paths: &Paths, r: &Resolved, limits: Option<TestLimits>) -> Vec<OsString> {
    let mut a: Vec<OsString> = vec![
        "serve".into(),
        "--data".into(),
        dirs.node.clone().into(),
        "--harness-proxy-env".into(),
        "drop".into(),
        "--status-lines".into(),
        "--claude-bin".into(),
        r.claude.clone().map(PathBuf::into_os_string).unwrap_or_else(|| "none".into()),
        "--node-bin".into(),
        paths.node_runtime.clone().into(),
        "--harness-dir".into(),
        dirs.harness.clone().into(),
    ];
    if let Some(l) = limits {
        let parts: Vec<String> = [("max_calls", l.max_calls), ("max_output_tokens", l.max_output_tokens)].iter().filter_map(|(k, v)| v.map(|v| format!("{k}={v}"))).collect();
        if !parts.is_empty() {
            a.push("--gateway-test-limits".into());
            a.push(parts.join(",").into());
        }
    }
    a
}

/// The few values both closed environments take from the shell's own environment.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HostEnv {
    pub home: Option<String>,
    pub lang: Option<String>,
    /// `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, when set.
    pub passed: Vec<(String, String)>,
}

impl HostEnv {
    /// Reads only the names it needs; never iterates the environment.
    pub fn read(get: impl Fn(&str) -> Option<String>) -> Self {
        HostEnv { home: get("HOME"), lang: get("LANG"), passed: NODE_ENV_PASSED.iter().filter_map(|k| get(k).filter(|v| !v.is_empty()).map(|v| (k.to_string(), v))).collect() }
    }
}

fn path_value(paths: &Paths) -> String {
    let mut dirs: Vec<PathBuf> = paths.node_runtime.parent().map(Path::to_path_buf).into_iter().collect();
    dirs.extend(SYSTEM_PATH.iter().map(PathBuf::from));
    std::env::join_paths(dirs).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| SYSTEM_PATH.join(":"))
}

fn base_env(host: &HostEnv, dirs: &AppDirs, paths: &Paths) -> Vec<(String, String)> {
    vec![
        ("PATH".into(), path_value(paths)),
        ("HOME".into(), host.home.clone().unwrap_or_else(|| dirs.root.to_string_lossy().into_owned())),
        ("LANG".into(), host.lang.clone().unwrap_or_else(|| "C.UTF-8".into())),
        ("TMPDIR".into(), dirs.tmp.to_string_lossy().into_owned()),
    ]
}

/// What workerd is told about who may reach it.
#[derive(Clone, Debug, PartialEq)]
pub struct Listen {
    /// The held loopback listener's port, from its `local_addr()`.
    pub port: u16,
    /// The held listener, passed to every workerd as fd 3 (`-S http=3`): the port is never free
    /// while the shell runs, so no other process can take it when workerd is down.
    pub fd: i32,
    /// The LAN address while LAN listening is on and an address exists.
    pub lan: Option<IpAddr>,
    /// The macOS `<LocalHostName>.local` name, an extra origin.
    pub lan_host: Option<String>,
}

impl Listen {
    pub fn origins(&self) -> Vec<String> {
        let p = self.port;
        let mut o = vec![format!("http://127.0.0.1:{p}"), format!("http://localhost:{p}")];
        if let Some(a) = self.lan {
            o.push(format!("http://{}", SocketAddr::new(a, p)));
            if let Some(h) = &self.lan_host {
                o.push(format!("http://{h}:{p}"));
            }
        }
        o
    }

    pub fn loopback(&self) -> SocketAddr {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), self.port)
    }
}

pub fn workerd_env(host: &HostEnv, dirs: &AppDirs, paths: &Paths, listen: &Listen, entries: &[String], epoch: u32) -> Vec<(String, String)> {
    let mut env = vec![("ALETHIO_ORIGINS".into(), listen.origins().join(",")), ("ALETHIO_BOOTSTRAP_CODES".into(), entries.join(",")), ("ALETHIO_PAIRING_EPOCH".into(), epoch.to_string())];
    env.extend(base_env(host, dirs, paths));
    env
}

pub fn node_env(host: &HostEnv, dirs: &AppDirs, paths: &Paths) -> Vec<(String, String)> {
    let mut env = base_env(host, dirs, paths);
    env.extend(host.passed.iter().cloned());
    env
}

/// The fd number the held listener has in workerd.
pub const HELD_FD: i32 = 3;

pub fn workerd_args(dirs: &AppDirs, paths: &Paths, listen: &Listen) -> Vec<OsString> {
    let lan = match listen.lan {
        Some(a) => SocketAddr::new(a, listen.port).to_string(),
        None => "127.0.0.1:0".into(),
    };
    let mut disk = OsString::from("do-disk=");
    disk.push(&dirs.cp);
    vec!["serve".into(), paths.cp_config.clone().into(), "-S".into(), format!("http={HELD_FD}").into(), "-s".into(), format!("lan={lan}").into(), "-d".into(), disk]
}

/// `spec` run under `alethio-node guard --parent <shell pid>`: the guard leads the group, and
/// stops it when the shell process exits, whichever thread asked for the sidecar. A passed fd
/// reaches the guard as fd 3, and the guard drops every descriptor above 2 but the one it is told
/// to keep.
pub fn guarded(guard_bin: &Path, parent: u32, grace: Duration, spec: SidecarSpec) -> SidecarSpec {
    let mut args: Vec<OsString> = vec!["guard".into(), "--parent".into(), parent.to_string().into(), "--grace-ms".into(), grace.as_millis().to_string().into()];
    if spec.pass_fd.is_some() {
        args.extend(["--keep-fd".into(), HELD_FD.to_string().into()]);
    }
    args.extend(["--".into(), spec.program.into_os_string()]);
    args.extend(spec.args);
    SidecarSpec { program: guard_bin.to_path_buf(), args, ..spec }
}

/// The two sidecar specs for the current listen state, both through the guard.
pub struct Specs {
    pub workerd: SidecarSpec,
    pub node: SidecarSpec,
}

#[allow(clippy::too_many_arguments)]
pub fn specs(host: &HostEnv, dirs: &AppDirs, paths: &Paths, r: &Resolved, listen: &Listen, entries: &[String], epoch: u32, limits: Option<TestLimits>) -> Specs {
    let parent = std::process::id();
    let w = SidecarSpec {
        name: SidecarName::Workerd,
        program: paths.workerd.clone(),
        args: workerd_args(dirs, paths, listen),
        env: workerd_env(host, dirs, paths, listen, entries, epoch),
        log: dirs.log("workerd"),
        health: Some(listen.loopback()),
        pass_fd: Some(listen.fd),
    };
    let n = SidecarSpec {
        name: SidecarName::Node,
        program: paths.alethio_node.clone(),
        args: serve_args(dirs, paths, r, limits),
        env: node_env(host, dirs, paths),
        log: dirs.log("node"),
        health: None,
        pass_fd: None,
    };
    Specs {
        workerd: guarded(&paths.alethio_node, parent, crate::sidecar::RestartPolicy::workerd().stop_grace, w),
        node: guarded(&paths.alethio_node, parent, crate::sidecar::RestartPolicy::node().stop_grace, n),
    }
}

/// An error from starting `program`, naming it.
fn starting(program: &Path) -> impl FnOnce(io::Error) -> io::Error + '_ {
    move |e| io::Error::new(e.kind(), format!("{}: {e}", program.display()))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeKind {
    Node,
    Device,
    Viewer,
    Desktop,
}

/// A bootstrap code minted by `codes.mjs`. The code is a secret: its Debug form hides it.
#[derive(Clone, PartialEq, serde::Deserialize)]
pub struct Minted {
    pub kind: CodeKind,
    pub code: String,
    /// The `ALETHIO_BOOTSTRAP_CODES` entry: salted PBKDF2, never the code.
    pub entry: String,
}

impl std::fmt::Debug for Minted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Minted").field("kind", &self.kind).field("code", &"<redacted>").field("entry", &self.entry).finish()
    }
}

/// Runs `node codes.mjs <kinds…>` with the bundled Node and reads the codes from its stdout pipe.
pub fn mint(paths: &Paths, dirs: &AppDirs, kinds: &[CodeKind]) -> io::Result<Vec<Minted>> {
    #[derive(serde::Deserialize)]
    struct Out {
        codes: Vec<Minted>,
    }
    let mut cmd = Command::new(&paths.node_runtime);
    cmd.arg(&paths.codes_mjs);
    for k in kinds {
        cmd.arg(serde_json::to_value(k).expect("kind").as_str().expect("kind is a string"));
    }
    let out = cmd.env_clear().env("PATH", path_value(paths)).env("TMPDIR", &dirs.tmp).stdin(Stdio::null()).stderr(Stdio::piped()).output().map_err(starting(&paths.node_runtime))?;
    if !out.status.success() {
        return Err(io::Error::other(format!("codes.mjs exited {}: {}", out.status, String::from_utf8_lossy(&out.stderr).trim())));
    }
    let parsed: Out = serde_json::from_slice(&out.stdout).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("codes.mjs output: {e}")))?;
    if parsed.codes.iter().map(|c| c.kind).ne(kinds.iter().copied()) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "codes.mjs printed other kinds than asked"));
    }
    Ok(parsed.codes)
}

#[derive(Clone, Debug, PartialEq)]
pub enum Identity {
    Enrolled { node: String },
    NotEnrolled,
}

pub fn identity(paths: &Paths, dirs: &AppDirs, host: &HostEnv) -> io::Result<Identity> {
    let out = Command::new(&paths.alethio_node)
        .args(["identity", "--data"])
        .arg(&dirs.node)
        .env_clear()
        .envs(node_env(host, dirs, paths))
        .stdin(Stdio::null())
        .output()
        .map_err(starting(&paths.alethio_node))?;
    let text = String::from_utf8_lossy(&out.stdout);
    if !out.status.success() {
        return Err(io::Error::other(format!("alethio-node identity exited {}: {}", out.status, String::from_utf8_lossy(&out.stderr).trim())));
    }
    match text.lines().next() {
        Some("NOT_ENROLLED") => Ok(Identity::NotEnrolled),
        Some(l) if l.starts_with("IDENTITY ") => Ok(Identity::Enrolled { node: l["IDENTITY ".len()..].split(' ').next().unwrap_or_default().to_string() }),
        _ => Err(io::Error::new(io::ErrorKind::InvalidData, format!("alethio-node identity printed {:?}", text.trim()))),
    }
}

/// Pipes the node code to `alethio-node enroll --code-stdin`; the code is never an argument.
pub fn enroll(paths: &Paths, dirs: &AppDirs, host: &HostEnv, port: u16, code: &Minted, name: &str) -> io::Result<()> {
    let mut child = Command::new(&paths.alethio_node)
        .arg("enroll")
        .args(["--cp", &format!("http://127.0.0.1:{port}")])
        .arg("--data")
        .arg(&dirs.node)
        .arg("--work-root")
        .arg(&dirs.work)
        .arg("--code-stdin")
        .args(["--name", name])
        .args(["--models", &paths.gateway_models.join(",")])
        .arg("--node-bin")
        .arg(&paths.node_runtime)
        .args(["--claude-bin", "none"])
        .arg("--harness-dir")
        .arg(&dirs.harness)
        .env_clear()
        .envs(node_env(host, dirs, paths))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(starting(&paths.alethio_node))?;
    child.stdin.take().expect("piped").write_all(format!("{}\n", code.code).as_bytes())?;
    let out = child.wait_with_output()?;
    if out.status.success() { Ok(()) } else { Err(io::Error::other(format!("enroll exited {}: {}", out.status, String::from_utf8_lossy(&out.stderr).trim()))) }
}

/// `work/repos/scratch` with one commit, so a first session has a repository. Skipped, with a
/// reason, when `git` is not installed. The user's git config is not read: a `commit.gpgsign`
/// there would make the shell sign with their key, or fail.
pub fn scratch_repo(dirs: &AppDirs, host: &HostEnv, paths: &Paths) -> io::Result<Option<String>> {
    let repo = dirs.work.join("repos/scratch");
    if repo.join(".git").is_dir() {
        return Ok(None);
    }
    let tmp = dirs.work.join("repos/.scratch.tmp");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp)?;
    std::fs::write(tmp.join("README.md"), "# scratch\n\nA first repository for sessions on this computer.\n")?;
    let git = |args: &[&str]| -> io::Result<()> {
        let out = Command::new("git")
            .args(args)
            .current_dir(&tmp)
            .env_clear()
            .envs(base_env(host, dirs, paths))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_AUTHOR_NAME", "desktop")
            .env("GIT_AUTHOR_EMAIL", "desktop@localhost")
            .env("GIT_COMMITTER_NAME", "desktop")
            .env("GIT_COMMITTER_EMAIL", "desktop@localhost")
            .stdin(Stdio::null())
            .output()?;
        if out.status.success() { Ok(()) } else { Err(io::Error::other(format!("git {}: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim()))) }
    };
    match git(&["init", "-q", "-b", "main"]) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Some("git is not installed; no scratch repository".into())),
        r => r?,
    }
    git(&["add", "README.md"])?;
    git(&["commit", "-q", "-m", "scratch"])?;
    std::fs::rename(&tmp, &repo)?;
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (AppDirs, Paths) {
        let dirs = AppDirs::new(Path::new("/data/app"));
        let res = Path::new("/res");
        let paths = Paths {
            alethio_node: res.join("bin/alethio-node"),
            workerd: res.join("bin/workerd"),
            node_runtime: res.join("node/bin/node"),
            cp_config: res.join("cp/workerd.capnp"),
            codes_mjs: res.join("cp/codes.mjs"),
            harness: res.join("harness"),
            gateway_models: vec!["deepseek-flash".into()],
        };
        (dirs, paths)
    }

    fn keys(env: &[(String, String)]) -> Vec<&str> {
        env.iter().map(|(k, _)| k.as_str()).collect()
    }

    fn hostile_env(name: &str) -> Option<String> {
        match name {
            "HOME" => Some("/home/u".into()),
            "LANG" => Some("en_US.UTF-8".into()),
            "HTTPS_PROXY" => Some("http://proxy:3128".into()),
            n if n.starts_with("ALETHIO_") => Some("leak".into()),
            _ => Some(format!("leak-{name}")),
        }
    }

    #[test]
    fn workerd_env_is_exactly_workerd_env_whatever_the_shell_holds() {
        let (dirs, paths) = fixture();
        let host = HostEnv::read(hostile_env);
        let listen = Listen { port: 4000, fd: 9, lan: None, lan_host: None };
        let env = workerd_env(&host, &dirs, &paths, &listen, &["1234:aa:bb:viewer".into()], 2);
        let mut got = keys(&env);
        got.sort_unstable();
        let mut want = WORKERD_ENV.to_vec();
        want.sort_unstable();
        assert_eq!(got, want);
        assert!(env.iter().all(|(_, v)| !v.contains("leak")), "{env:?}");
    }

    #[test]
    fn node_env_is_within_node_env_and_passes_only_proxy_and_cert_settings() {
        let (dirs, paths) = fixture();
        let env = node_env(&HostEnv::read(hostile_env), &dirs, &paths);
        assert!(keys(&env).iter().all(|k| NODE_ENV.contains(k)), "{env:?}");
        assert!(keys(&env).iter().all(|k| !k.starts_with("ALETHIO_")));
        let mut want = NODE_ENV.to_vec();
        want.sort_unstable();
        let mut got = keys(&env);
        got.sort_unstable();
        assert_eq!(got, want);
        let bare = node_env(&HostEnv::read(|_| None), &dirs, &paths);
        assert_eq!(keys(&bare), ["PATH", "HOME", "LANG", "TMPDIR"]);
    }

    #[test]
    fn path_puts_the_bundled_node_first() {
        let (dirs, paths) = fixture();
        let env = node_env(&HostEnv::default(), &dirs, &paths);
        assert!(env[0].1.starts_with("/res/node/bin:"), "{}", env[0].1);
    }

    #[test]
    fn serve_args_never_carry_trust_or_probe_flags() {
        let (dirs, paths) = fixture();
        let claude = [None, Some(PathBuf::from("/usr/local/bin/claude"))];
        let raws =
            [None, Some("max_calls=3"), Some("max_calls=3,--unsafe-trust-peer-pid=1"), Some("max_output_tokens=9,max_calls=1"), Some("--probe-timeouts=1"), Some(" max_calls=1"), Some("max_calls=0")];
        for c in &claude {
            for raw in raws {
                let r = Resolved { port: 1, claude: c.clone() };
                let args = serve_args(&dirs, &paths, &r, parse_test_limits(raw).0);
                let flags: Vec<&str> = args.iter().filter_map(|a| a.to_str()).filter(|a| a.starts_with("--")).collect();
                for f in &flags {
                    assert!(["--data", "--harness-proxy-env", "--status-lines", "--claude-bin", "--node-bin", "--harness-dir", "--gateway-test-limits"].contains(f), "unexpected flag {f} in {args:?}");
                }
                assert!(!args.iter().any(|a| a == "--probe-timeouts"));
                assert!(args.windows(2).any(|w| w[0] == "--harness-proxy-env" && w[1] == "drop"));
            }
        }
    }

    #[test]
    fn test_limits_accept_only_positive_max_calls_and_max_output_tokens() {
        assert_eq!(parse_test_limits(None), (None, None));
        assert_eq!(parse_test_limits(Some("max_calls=4")).0, Some(TestLimits { max_calls: Some(4), max_output_tokens: None }));
        assert_eq!(parse_test_limits(Some("max_calls=4,max_output_tokens=200")).0, Some(TestLimits { max_calls: Some(4), max_output_tokens: Some(200) }));
        for bad in ["", "max_calls=0", "max_calls=-1", "max_calls=x", "max_calls=1,max_calls=2", "max_calls=1,foo=2", "max_calls=1 --x", "unlimited", "max_calls=99999999999999999999999"] {
            let (l, log) = parse_test_limits(Some(bad));
            assert_eq!(l, None, "{bad:?}");
            assert!(log.is_some_and(|m| m.contains(TEST_LIMITS_VAR)), "{bad:?}");
        }
        let (dirs, paths) = fixture();
        let r = Resolved { port: 1, claude: None };
        let none = serve_args(&dirs, &paths, &r, parse_test_limits(Some("max_calls=0")).0);
        assert!(!none.iter().any(|a| a == "--gateway-test-limits"));
        let some = serve_args(&dirs, &paths, &r, parse_test_limits(Some("max_output_tokens=50")).0);
        assert!(some.windows(2).any(|w| w[0] == "--gateway-test-limits" && w[1] == "max_output_tokens=50"));
    }

    #[test]
    fn no_address_keeps_workerd_on_loopback_only() {
        let (dirs, paths) = fixture();
        let listen = Listen { port: 4000, fd: 9, lan: None, lan_host: Some("mac.local".into()) };
        let args = workerd_args(&dirs, &paths, &listen);
        assert!(args.iter().any(|a| a == "lan=127.0.0.1:0"));
        assert!(args.windows(2).any(|w| w[0] == "-S" && w[1] == "http=3"), "workerd serves the held listener, never a port it binds");
        assert!(!args.iter().any(|a| a.to_str().is_some_and(|a| a.starts_with("http=127.0.0.1"))));
        assert_eq!(listen.origins(), ["http://127.0.0.1:4000", "http://localhost:4000"]);
    }

    #[test]
    fn a_lan_address_adds_the_socket_and_both_origins() {
        let (dirs, paths) = fixture();
        let listen = Listen { port: 4000, fd: 9, lan: Some("192.168.1.20".parse().unwrap()), lan_host: Some("mac.local".into()) };
        let args = workerd_args(&dirs, &paths, &listen);
        assert!(args.iter().any(|a| a == "lan=192.168.1.20:4000"));
        assert_eq!(listen.origins(), ["http://127.0.0.1:4000", "http://localhost:4000", "http://192.168.1.20:4000", "http://mac.local:4000"]);
    }

    #[test]
    fn guarded_specs_run_through_the_guard_with_the_shell_as_parent() {
        let (dirs, paths) = fixture();
        let s = specs(&HostEnv::default(), &dirs, &paths, &Resolved { port: 4000, claude: None }, &Listen { port: 4000, fd: 9, lan: None, lan_host: None }, &[], 0, None);
        assert_eq!((s.workerd.pass_fd, s.node.pass_fd), (Some(9), None), "only workerd gets the listener");
        let me = std::process::id().to_string();
        for (spec, guard) in [(&s.workerd, vec!["guard", "--parent", &me, "--grace-ms", "2000", "--keep-fd", "3", "--"]), (&s.node, vec!["guard", "--parent", &me, "--grace-ms", "5000", "--"])] {
            assert_eq!(spec.program, paths.alethio_node);
            let a: Vec<&str> = spec.args.iter().map(|a| a.to_str().unwrap()).collect();
            assert_eq!(&a[..guard.len()], guard);
        }
        assert_eq!(s.workerd.args[8], paths.workerd.as_os_str());
        assert_eq!(s.node.args[7], "serve");
    }

    #[test]
    fn the_scratch_commit_ignores_the_users_git_config() {
        let t = tempfile::tempdir().unwrap();
        let home = t.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join(".gitconfig"), "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n").unwrap();
        let dirs = AppDirs::new(&t.path().join("app"));
        let (_, paths) = fixture();
        let host = HostEnv { home: Some(home.to_string_lossy().into_owned()), ..HostEnv::default() };
        assert_eq!(scratch_repo(&dirs, &host, &paths).unwrap(), None);
        let log = Command::new("git").args(["log", "--format=%s %G?"]).current_dir(dirs.work.join("repos/scratch")).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&log.stdout), "scratch N\n");
    }

    #[test]
    fn minted_debug_hides_the_code() {
        let m = Minted { kind: CodeKind::Device, code: "1234-567890123456".into(), entry: "1234:s:h:device".into() };
        assert!(!format!("{m:?}").contains("567890123456"));
    }
}
