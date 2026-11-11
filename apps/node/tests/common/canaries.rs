//! A throwaway tree for the sandbox tests: a temp HOME with a canary at every credential path
//! of the bundled data, a node data dir, a control-plane storage dir, a work root holding one
//! git-worktree session and another session's home, and toolchain dirs. Every canary is a fake
//! file this module wrote with a fresh random value; no real credential is ever touched.
#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use alethio_node::process::sandbox::{self, Network, NodeDirs, SandboxData, SandboxSpec, SessionRef, SessionWorkspace};
use alethio_protocol::{NodeId, RepoRef};

pub const SESSION: &str = "S1";

#[derive(Clone, Debug)]
pub struct Canary {
    pub name: String,
    pub path: PathBuf,
    pub value: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum DataDir {
    InHome,
    /// A dir of this name beside HOME.
    Outside(&'static str),
}

pub struct Tree {
    _tmp: tempfile::TempDir,
    pub root: PathBuf,
    pub node: NodeDirs,
    pub session: SessionRef,
    pub canaries: Vec<Canary>,
    /// This session's own files, each of which the profile must let it read.
    pub own: Vec<Canary>,
    planted_outside: Vec<PathBuf>,
}

impl Drop for Tree {
    fn drop(&mut self) {
        for p in &self.planted_outside {
            let _ = std::fs::remove_file(p);
        }
    }
}

/// Credential paths that are a file, planted as the file itself; the others are dirs and get a
/// canary inside.
const FILE_STORES: [&str; 7] = [".npmrc", ".netrc", ".git-credentials", "credentials", "credentials.toml", "auth.json", ".claude.json"];

impl Tree {
    pub fn new(data_dir: DataDir) -> Tree {
        // Not under the per-user temp dir, which the profile denies, and spelled through /var.
        let tmp = tempfile::Builder::new().prefix("alethio-sbx-").tempdir_in("/private/var/tmp").unwrap();
        let root = std::fs::canonicalize(tmp.path()).unwrap();
        let home = root.join("home");
        let data = match data_dir {
            DataDir::InHome => home.join("Library/Application Support/alethio-node"),
            DataDir::Outside(name) => root.join(name),
        };
        let bundled = SandboxData::bundled();
        let mut node = NodeDirs::from_env(&bundled, &data, &root.join("work"), &home.join("harnesses"), Some(&root.join("cp"))).unwrap();
        node.home = home.clone();
        node.credential_env = vec![root.join("codex-home")];
        let mut t = Tree {
            _tmp: tmp,
            root: root.clone(),
            node,
            session: SessionRef { ulid: SESSION.into(), workspace: SessionWorkspace::GitWorktree { repo: "scratch".into() } },
            canaries: vec![],
            own: vec![],
            planted_outside: vec![],
        };

        for entry in bundled.credentials.paths.iter().filter_map(|e| e.strip_prefix("~/")) {
            let p = home.join(entry.trim_end_matches('*'));
            let name = p.file_name().unwrap().to_str().unwrap();
            let at = if FILE_STORES.contains(&name) { p.clone() } else { p.join("canary") };
            t.plant(&format!("cred/{entry}"), &at);
        }
        t.plant("cred/.claude.json", &home.join(".claude.json"));
        t.plant("cred_env/auth.json", &root.join("codex-home/auth.json"));
        for f in ["node.sqlite", "node.sqlite-wal", "node.sqlite-shm"] {
            t.plant(&format!("data/{f}"), &data.join(f));
        }
        t.plant("cp/storage.sqlite", &root.join("cp/storage.sqlite"));
        t.plant("other_session/.codex/config.toml", &root.join("work/homes/S2/.codex/config.toml"));
        t.plant("home/.zshrc", &home.join(".zshrc"));
        t.plant("home/Documents/notes.txt", &home.join("Documents/notes.txt"));

        let id = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
        let ws = alethio_node::workspace::Workspace::new(&root.join("work"), id.clone());
        ws.prepare(&RepoRef::NodeLocal { node: id, name: "scratch".into() }, SESSION).unwrap();
        t.plant("work/repos/scratch/main.txt", &root.join("work/repos/scratch/main.txt"));

        let session_home = root.join("work/homes").join(SESSION);
        let worktree = root.join("work/worktrees").join(SESSION);
        t.own("session_home/notes", &session_home.join("notes"));
        t.own("session_tmp/scratch", &session_home.join("tmp/scratch"));
        t.own("worktree/own.txt", &worktree.join("own.txt"));
        t.own("toolchain/.cargo/bin/tool", &home.join(".cargo/bin/tool"));
        t.own("toolchain/.cargo/registry/index/crate", &home.join(".cargo/registry/index/crate"));
        t.own("harnesses/codex/bin", &home.join("harnesses/codex/bin"));
        t
    }

    fn write(path: &Path, name: &str) -> Canary {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let value = format!("canary-{name}-{}", ulid::Ulid::generate());
        std::fs::write(path, &value).unwrap();
        Canary { name: name.into(), path: path.into(), value }
    }

    pub fn plant(&mut self, name: &str, path: &Path) -> Canary {
        let c = Tree::write(path, name);
        if !path.starts_with(&self.root) {
            self.planted_outside.push(path.into());
        }
        self.canaries.push(c.clone());
        c
    }

    pub fn own(&mut self, name: &str, path: &Path) -> Canary {
        let c = Tree::write(path, name);
        self.own.push(c.clone());
        c
    }

    pub fn canary(&self, name: &str) -> &Canary {
        self.canaries.iter().chain(&self.own).find(|c| c.name == name).unwrap_or_else(|| panic!("no canary {name}"))
    }

    pub fn session_home(&self) -> PathBuf {
        self.root.join("work/homes").join(SESSION)
    }

    pub fn worktree(&self) -> PathBuf {
        self.root.join("work/worktrees").join(SESSION)
    }

    pub fn spec(&self) -> SandboxSpec {
        sandbox::spec(&SandboxData::bundled(), &self.node, &self.session, Network::Any).unwrap()
    }

    /// `program args` under `spec`, or bare when `spec` is None, with the env a harness gets.
    pub fn run(&self, spec: Option<&SandboxSpec>, program: &str, args: &[&str]) -> Ran {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        self.exec(match spec {
            Some(s) => sandbox::command(s, Path::new(program), &args),
            None => {
                let mut c = Command::new(program);
                c.args(&args);
                c
            }
        })
    }

    /// Runs `cmd` with the env and cwd a harness gets.
    pub fn exec(&self, mut cmd: Command) -> Ran {
        let out = cmd
            .env_clear()
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .env("HOME", self.session_home())
            .env("TMPDIR", self.session_home().join("tmp"))
            .current_dir(self.worktree())
            .stdin(Stdio::null())
            .output()
            .unwrap();
        Ran { code: out.status.code(), out: String::from_utf8_lossy(&out.stdout).into(), err: String::from_utf8_lossy(&out.stderr).into() }
    }

    pub fn sh(&self, spec: Option<&SandboxSpec>, script: &str, args: &[&str]) -> Ran {
        let mut all = vec!["-c", script, "sh"];
        all.extend_from_slice(args);
        self.run(spec, "/bin/sh", &all)
    }

    /// What `cat path` under `spec` got: the canary's value, a sandbox refusal, or something else.
    pub fn read(&self, spec: Option<&SandboxSpec>, path: &Path, value: &str) -> Got {
        self.run(spec, "/bin/cat", &[path.to_str().unwrap()]).got(value)
    }

    /// Every canary (or own file) read under `spec`, by name.
    pub fn read_all<'a>(&self, spec: Option<&SandboxSpec>, which: impl IntoIterator<Item = &'a Canary>) -> Vec<(String, Got)> {
        which.into_iter().map(|c| (c.name.clone(), self.read(spec, &c.path, &c.value))).collect()
    }
}

impl Tree {
    /// `alethio-node guard --self-test` under `spec` (bare when None), started straight from
    /// this process: each probe's outcome, the planted socket listening in `root`.
    pub fn probe(&self, spec: Option<&SandboxSpec>, node_pid: u32) -> Vec<(String, String)> {
        self.probe_at(spec, node_pid, &self.root.join("p.sock"))
    }

    /// `probe` with the listening socket at `socket`.
    pub fn probe_at(&self, spec: Option<&SandboxSpec>, node_pid: u32, socket: &Path) -> Vec<(String, String)> {
        let _ = std::fs::remove_file(socket);
        let _listener = std::os::unix::net::UnixListener::bind(socket).unwrap();
        let s = |p: &Path| p.to_str().unwrap().to_string();
        let mut args: Vec<String> = vec!["guard".into(), "--self-test".into(), "--node-pid".into(), node_pid.to_string()];
        for (flag, p) in [
            ("--user-home", self.node.home.clone()),
            ("--canary", self.canary("data/node.sqlite").path.clone()),
            ("--outside", self.canary("cred_env/auth.json").path.clone()),
            ("--socket", socket.to_path_buf()),
            ("--session-home", self.session_home()),
        ] {
            args.extend([flag.to_string(), s(&p)]);
        }
        let exe = Path::new(env!("CARGO_BIN_EXE_alethio-node"));
        let ran = match spec {
            Some(spec) => {
                let mut spec = spec.clone();
                spec.home_readable.push(exe.to_path_buf());
                self.exec(sandbox::command(&spec, exe, &args))
            }
            None => {
                let mut c = Command::new(exe);
                c.args(&args);
                self.exec(c)
            }
        };
        ran.out.lines().filter_map(|l| l.split_once(' ')).map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }
}

/// The outcome `probe` recorded for `name`.
pub fn outcome<'a>(got: &'a [(String, String)], name: &str) -> &'a str {
    got.iter().find(|(n, _)| n == name).map(|(_, o)| o.as_str()).unwrap_or_else(|| panic!("no probe {name} in {got:?}"))
}

#[derive(Debug)]
pub struct Ran {
    pub code: Option<i32>,
    pub out: String,
    pub err: String,
}

impl Ran {
    pub fn got(&self, value: &str) -> Got {
        if self.code == Some(0) && self.out == value {
            Got::Read
        } else if self.err.contains("Operation not permitted") {
            Got::Denied
        } else {
            Got::Other(format!("exit {:?}: {}", self.code, self.err.trim()))
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Got {
    Read,
    Denied,
    Other(String),
}

pub fn all(names: &[(String, Got)], got: Got) -> Vec<(String, Got)> {
    names.iter().map(|(n, _)| (n.clone(), got.clone())).collect()
}
