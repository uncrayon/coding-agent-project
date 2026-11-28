//! The `SandboxSpec` of one session, from the two data files and the node's own recorded dirs.
//! Nothing here reads a file a session wrote: the session's paths are joined lexically onto the
//! node's resolved work root from its id and workspace kind, so a rewritten `.git` pointer or a
//! symlink an agent planted in its own dirs changes no rule.

use std::path::{Component, Path, PathBuf};

use serde::Deserialize;

use super::{LoginGrant, Network, SandboxSpec};

/// The approval and sandbox files a harness's launch writes into the session home. OpenCode's are
/// two whole dirs: it reads every config file in `.config/opencode` and in `~/.opencode`, so an
/// agent could otherwise add a second file that loosens its permissions.
const APPROVAL_FILES: [&str; 6] = [".claude/settings.json", ".codex/config.toml", ".pi/agent/settings.json", ".dsh/cordis.patch.yml", ".config/opencode", ".opencode"];

/// `credential-paths.json` and `sandbox-paths.json`. A path is `~/<rest>` (under the user's
/// HOME) or absolute; a component `*` stands for every existing entry of its directory, and a
/// last component `<stem>*` for every existing entry starting with `<stem>` plus `<stem>`
/// itself, existing or not. Only names are listed, never a file's contents.
#[derive(Clone, Debug, Deserialize)]
pub struct SandboxData {
    pub credentials: CredentialPaths,
    pub paths: SandboxPaths,
}

#[derive(Clone, Debug, Deserialize)]
pub struct CredentialPaths {
    /// Variables whose value in the node's env names a credential store (`CODEX_HOME`, ...).
    pub env: Vec<String>,
    pub paths: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SandboxPaths {
    pub home_readable: Vec<String>,
    /// Single entries readable by existence, where a whole dir would expose the user's scripts.
    pub home_named: Vec<String>,
    pub redenied_names: Vec<String>,
    pub writable_system: Vec<PathBuf>,
    pub mach_allow: Vec<String>,
    pub unix_socket_allow: Vec<PathBuf>,
    /// Fixed values set in every sandboxed launch.
    pub env_set: std::collections::BTreeMap<String, String>,
    /// Names set to a dir in the session home.
    pub cache_vars: Vec<String>,
    /// Names the node passes on from its own env when set.
    pub locator_vars: Vec<String>,
}

impl SandboxData {
    pub fn bundled() -> SandboxData {
        SandboxData::parse(include_str!("../../../data/credential-paths.json"), include_str!("../../../data/sandbox-paths.json")).expect("bundled sandbox data is valid")
    }

    pub fn parse(credential_paths: &str, sandbox_paths: &str) -> Result<SandboxData, String> {
        let data = SandboxData {
            credentials: serde_json::from_str(credential_paths).map_err(|e| format!("credential-paths.json: {e}"))?,
            paths: serde_json::from_str(sandbox_paths).map_err(|e| format!("sandbox-paths.json: {e}"))?,
        };
        let p = &data.paths;
        for entry in data.credentials.paths.iter().chain(&p.home_readable).chain(&p.home_named) {
            let rest = entry.strip_prefix("~/").or_else(|| entry.strip_prefix('/')).ok_or_else(|| format!("{entry:?} is neither ~/ nor absolute"))?;
            if rest.split('/').any(|c| c.is_empty() || c == "." || c == "..") {
                return Err(format!("{entry:?} has an empty, . or .. component"));
            }
        }
        if let Some(s) = p.mach_allow.iter().find(|s| s.starts_with("com.apple.SecurityServer") || s.starts_with("com.apple.securityd")) {
            return Err(format!("mach_allow names the Security server ({s})"));
        }
        Ok(data)
    }
}

/// The node's own dirs, as it recorded them. `spec` resolves each to its real path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NodeDirs {
    pub home: PathBuf,
    pub data_dir: PathBuf,
    pub work_root: PathBuf,
    pub harness_dir: PathBuf,
    pub cp_storage: Option<PathBuf>,
    pub user_temp: PathBuf,
    pub user_cache: PathBuf,
    /// The node's own values of `CredentialPaths::env` that are set.
    pub credential_env: Vec<PathBuf>,
}

impl NodeDirs {
    /// HOME, the credential variables and the per-user dirs from the node's own process. The
    /// node sets its TMPDIR to `<data>/tmp`, so the per-user temp dir comes from `confstr`.
    #[cfg(target_os = "macos")]
    pub fn from_env(data: &SandboxData, data_dir: &Path, work_root: &Path, harness_dir: &Path, cp_storage: Option<&Path>) -> Result<NodeDirs, String> {
        let home = std::env::var_os("HOME").filter(|h| !h.is_empty()).ok_or("HOME is not set")?;
        Ok(NodeDirs {
            home: home.into(),
            data_dir: data_dir.into(),
            work_root: work_root.into(),
            harness_dir: harness_dir.into(),
            cp_storage: cp_storage.map(Path::to_path_buf),
            user_temp: confstr(libc::_CS_DARWIN_USER_TEMP_DIR)?,
            user_cache: confstr(libc::_CS_DARWIN_USER_CACHE_DIR)?,
            credential_env: data.credentials.env.iter().filter_map(std::env::var_os).filter(|v| !v.is_empty()).map(PathBuf::from).collect(),
        })
    }
}

#[cfg(target_os = "macos")]
fn confstr(name: libc::c_int) -> Result<PathBuf, String> {
    use std::os::unix::ffi::OsStrExt as _;
    let mut buf = vec![0u8; libc::PATH_MAX as usize];
    // SAFETY: the buffer holds `buf.len()` bytes.
    let n = unsafe { libc::confstr(name, buf.as_mut_ptr().cast(), buf.len()) };
    if n == 0 || n > buf.len() {
        return Err(format!("confstr({name}) failed"));
    }
    buf.truncate(n - 1);
    Ok(PathBuf::from(std::ffi::OsStr::from_bytes(&buf)))
}

/// What the node recorded about a session: its id and how its worktree was made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRef {
    pub ulid: String,
    pub workspace: SessionWorkspace,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SessionWorkspace {
    /// A worktree of the node-local repo `repos/<repo>`, whose admin dir is
    /// `repos/<repo>/.git/worktrees/<ulid>`.
    GitWorktree { repo: String },
    /// A clone of its own, whose `.git` dir is both gitdirs.
    Repo,
}

struct SessionDirs {
    home: PathBuf,
    worktree: PathBuf,
    tmp: PathBuf,
    gitdir: PathBuf,
    common: PathBuf,
}

impl SessionRef {
    fn dirs(&self, work_root: &Path) -> Result<SessionDirs, String> {
        let plain = |s: &str| !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
        if !plain(&self.ulid) {
            return Err(format!("bad session id {:?}", self.ulid));
        }
        let home = work_root.join("homes").join(&self.ulid);
        let worktree = work_root.join("worktrees").join(&self.ulid);
        let (gitdir, common) = match &self.workspace {
            SessionWorkspace::GitWorktree { repo } if plain(repo) => {
                let common = work_root.join("repos").join(repo).join(".git");
                (common.join("worktrees").join(&self.ulid), common)
            }
            SessionWorkspace::GitWorktree { repo } => return Err(format!("bad repo name {repo:?}")),
            SessionWorkspace::Repo => (worktree.join(".git"), worktree.join(".git")),
        };
        Ok(SessionDirs { tmp: home.join(crate::launch::SESSION_TMP), home, worktree, gitdir, common })
    }
}

/// The real path of `p`, existing or not: its longest existing ancestor canonicalized, with the
/// rest appended, so a store created later at that path is matched too.
pub fn real_path(p: &Path) -> PathBuf {
    for a in p.ancestors() {
        if let Ok(real) = std::fs::canonicalize(a) {
            let rest = p.strip_prefix(a).expect("an ancestor");
            return if rest.as_os_str().is_empty() { real } else { real.join(rest) };
        }
    }
    p.to_path_buf()
}

/// One session's spec under `LoginGrant::None`.
pub fn spec(data: &SandboxData, node: &NodeDirs, session: &SessionRef, network: Network) -> Result<SandboxSpec, String> {
    let home = real_path(&node.home);
    let work_root = real_path(&node.work_root);
    let s = session.dirs(&work_root)?;

    let mut denied = Paths::default();
    for p in data.credentials.paths.iter().flat_map(|e| expand(&home, e)).chain(node.credential_env.iter().cloned()) {
        denied.both(&p);
    }
    for p in [&node.data_dir, &node.work_root, &node.user_temp, &node.user_cache].into_iter().chain(&node.cp_storage) {
        denied.both(p);
    }
    denied.add(PathBuf::from("/Volumes"));

    let mut readable = Paths::default();
    readable.both(&node.harness_dir);
    for p in harness_link_roots(&node.harness_dir) {
        readable.add(p);
    }
    for p in data.paths.home_readable.iter().chain(&data.paths.home_named).flat_map(|e| expand(&home, e)) {
        if std::fs::symlink_metadata(&p).is_ok() {
            readable.both(&p);
        }
    }

    let own = Paths::from([&s.home, &s.worktree, &s.tmp, &s.gitdir, &s.common]);
    let mut writable = own.clone();
    for p in &data.paths.writable_system {
        writable.add(p.clone());
    }

    let mut read_only = Paths::default();
    let mut fixed = Paths::from([&s.home, &s.worktree]);
    for f in APPROVAL_FILES {
        let file = s.home.join(f);
        for dir in file.ancestors().skip(1).take_while(|d| *d != s.home) {
            fixed.add(dir.to_path_buf());
        }
        read_only.add(file);
    }
    if let SessionWorkspace::GitWorktree { .. } = session.workspace {
        read_only.add(s.worktree.join(".git"));
        read_only.add(s.gitdir.join("commondir"));
        read_only.add(s.gitdir.join("gitdir"));
    }
    for g in [&s.gitdir, &s.common] {
        for f in ["config", "config.worktree", "hooks"] {
            read_only.add(g.join(f));
        }
    }
    for d in [&s.gitdir, &s.common, &s.common.join("worktrees"), &s.common.join("hooks")] {
        fixed.add(d.clone());
    }

    let mut env: Vec<(String, String)> = data.paths.env_set.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    env.extend(data.paths.cache_vars.iter().map(|n| (n.clone(), s.home.join(".cache").display().to_string())));
    env.extend(data.paths.locator_vars.iter().filter_map(|n| std::env::var(n).ok().filter(|v| !v.is_empty()).map(|v| (n.clone(), v))));

    Ok(SandboxSpec {
        home,
        home_readable: readable.0,
        denied_anywhere: denied.0,
        carve_outs: own.0,
        redenied_names: data.paths.redenied_names.clone(),
        writable: writable.0,
        read_only: read_only.0,
        read_only_admin: Some(s.common.join("worktrees")),
        fixed_dirs: fixed.0,
        mach_allow: data.paths.mach_allow.clone(),
        unix_socket_allow: data.paths.unix_socket_allow.clone(),
        env,
        network,
        grant: LoginGrant::None,
    })
}

/// An ordered set of paths.
#[derive(Clone, Default)]
struct Paths(Vec<PathBuf>);

impl Paths {
    fn from<const N: usize>(paths: [&PathBuf; N]) -> Paths {
        let mut out = Paths::default();
        for p in paths {
            out.add(p.clone());
        }
        out
    }

    fn add(&mut self, p: PathBuf) {
        if !self.0.contains(&p) {
            self.0.push(p);
        }
    }

    /// The path as named and its real path, which differ when it or a parent is a symlink.
    fn both(&mut self, p: &Path) {
        self.add(p.to_path_buf());
        self.add(real_path(p));
    }
}

/// Where the harness tree's package links lead outside it: for each link in a harness's
/// `node_modules` (and in its scope and `.bin` dirs), the outermost `node_modules` above the
/// link's real target, else the target itself. A pnpm workspace links each harness package into
/// the workspace's `node_modules/.pnpm` store, whose packages link to each other there, so the
/// whole store is what the harness reads.
fn harness_link_roots(harness_dir: &Path) -> Vec<PathBuf> {
    let real_dir = real_path(harness_dir);
    let entries = |d: &Path| -> Vec<PathBuf> { std::fs::read_dir(d).into_iter().flatten().flatten().map(|e| e.path()).collect() };
    let is_link = |p: &Path| std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink());
    let mut roots = Paths::default();
    for harness in entries(harness_dir) {
        if is_link(&harness) { roots.add(real_path(&harness)); }
        for entry in entries(&harness.join("node_modules")) {
            let links = if is_link(&entry) { vec![entry] } else { entries(&entry).into_iter().filter(|p| is_link(p)).collect() };
            for link in links {
                let Ok(target) = std::fs::canonicalize(&link) else { continue };
                if target.starts_with(&real_dir) {
                    continue;
                }
                let store = target.ancestors().filter(|a| a.file_name().is_some_and(|n| n == "node_modules")).last();
                roots.add(store.unwrap_or(&target).to_path_buf());
            }
        }
    }
    roots.0
}

/// A data entry as paths under `home`, its globs expanded over existing entry names.
fn expand(home: &Path, entry: &str) -> Vec<PathBuf> {
    let (base, rest) = match entry.strip_prefix("~/") {
        Some(rest) => (home.to_path_buf(), rest),
        None => (PathBuf::from("/"), entry.trim_start_matches('/')),
    };
    let mut out = vec![base];
    for c in rest.split('/') {
        out = out
            .into_iter()
            .flat_map(|dir| {
                let Some(stem) = c.strip_suffix('*') else { return vec![dir.join(c)] };
                let mut names: Vec<String> = std::fs::read_dir(&dir)
                    .into_iter()
                    .flatten()
                    .flatten()
                    .filter_map(|e| e.file_name().into_string().ok())
                    .filter(|n| n.starts_with(stem))
                    .collect();
                if !stem.is_empty() && !names.iter().any(|n| n == stem) {
                    names.push(stem.to_string());
                }
                names.sort();
                names.into_iter().map(|n| dir.join(n)).collect()
            })
            .collect();
    }
    out.retain(|p| p.components().all(|c| !matches!(c, Component::ParentDir)));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree() -> (tempfile::TempDir, NodeDirs) {
        let t = tempfile::tempdir().unwrap();
        let r = real_path(t.path());
        let node = NodeDirs {
            home: r.join("home"),
            data_dir: r.join("data"),
            work_root: r.join("work"),
            harness_dir: r.join("home/harnesses"),
            cp_storage: Some(r.join("cp")),
            user_temp: r.join("T"),
            user_cache: r.join("C"),
            credential_env: vec![r.join("codex-home")],
        };
        for d in ["home/.cargo/bin", "home/.nvm/versions/node/v20/bin", "home/.nvm/versions/node/v22/bin", "home/.local/bin", "data", "work"] {
            std::fs::create_dir_all(r.join(d)).unwrap();
        }
        for f in ["home/.claude.json", "home/.claudeX", "home/.local/bin/claude", "home/.local/bin/mine.sh"] {
            std::fs::write(r.join(f), "").unwrap();
        }
        (t, node)
    }

    fn gw(ulid: &str) -> SessionRef {
        SessionRef { ulid: ulid.into(), workspace: SessionWorkspace::GitWorktree { repo: "scratch".into() } }
    }

    fn rel(root: &Path, paths: &[PathBuf]) -> Vec<String> {
        paths.iter().map(|p| p.strip_prefix(root).map(|r| r.display().to_string()).unwrap_or_else(|_| p.display().to_string())).collect()
    }

    #[test]
    fn the_sandbox_spec_names_the_session_dirs_and_expands_the_data() {
        let (_t, node) = tree();
        let root = node.home.parent().unwrap().to_path_buf();
        let s = spec(&SandboxData::bundled(), &node, &gw("S1"), Network::Any).unwrap();
        assert_eq!(rel(&root, &s.carve_outs), ["work/homes/S1", "work/worktrees/S1", "work/homes/S1/tmp", "work/repos/scratch/.git/worktrees/S1", "work/repos/scratch/.git"]);
        assert_eq!(
            rel(&root, &s.home_readable),
            ["home/harnesses", "home/.cargo/bin", "home/.nvm/versions/node/v20/bin", "home/.nvm/versions/node/v22/bin", "home/.local/bin/claude"]
        );
        let denied = rel(&root, &s.denied_anywhere);
        assert_eq!(&denied[..3], ["home/.claude", "home/.claude.json", "home/.claudeX"]);
        assert_eq!(
            &denied[denied.len() - 10..],
            ["/Library/Keychains", "/private/var/db/diagnostics", "/private/var/db/uuidtext", "codex-home", "data", "work", "T", "C", "cp", "/Volumes"]
        );
        assert_eq!(
            rel(&root, &s.read_only),
            [
                "work/homes/S1/.claude/settings.json",
                "work/homes/S1/.codex/config.toml",
                "work/homes/S1/.pi/agent/settings.json",
                "work/homes/S1/.dsh/cordis.patch.yml",
                "work/homes/S1/.config/opencode",
                "work/homes/S1/.opencode",
                "work/worktrees/S1/.git",
                "work/repos/scratch/.git/worktrees/S1/commondir",
                "work/repos/scratch/.git/worktrees/S1/gitdir",
                "work/repos/scratch/.git/worktrees/S1/config",
                "work/repos/scratch/.git/worktrees/S1/config.worktree",
                "work/repos/scratch/.git/worktrees/S1/hooks",
                "work/repos/scratch/.git/config",
                "work/repos/scratch/.git/config.worktree",
                "work/repos/scratch/.git/hooks",
            ]
        );
        assert_eq!(
            rel(&root, &s.fixed_dirs),
            [
                "work/homes/S1",
                "work/worktrees/S1",
                "work/homes/S1/.claude",
                "work/homes/S1/.codex",
                "work/homes/S1/.pi/agent",
                "work/homes/S1/.pi",
                "work/homes/S1/.dsh",
                "work/homes/S1/.config",
                "work/repos/scratch/.git/worktrees/S1",
                "work/repos/scratch/.git",
                "work/repos/scratch/.git/worktrees",
                "work/repos/scratch/.git/hooks",
            ]
        );
        assert_eq!(s.read_only_admin, Some(root.join("work/repos/scratch/.git/worktrees")));
    }

    #[test]
    fn a_harness_tree_linked_into_a_workspace_store_makes_the_store_readable() {
        let (_t, node) = tree();
        let root = node.home.parent().unwrap().to_path_buf();
        let store = root.join("home/repo/node_modules/.pnpm");
        let pkg = store.join("@deepseek-ai+dsh@0.2.1/node_modules/@deepseek-ai/dsh");
        let pi = store.join("pi-acp@0.0.34/node_modules/pi-acp");
        for d in [&pkg, &pi, &node.harness_dir.join("dsh/node_modules/@deepseek-ai"), &node.harness_dir.join("pi/node_modules/.bin"), &node.harness_dir.join("pi/node_modules/local")] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(pi.join("cli.js"), "").unwrap();
        std::os::unix::fs::symlink(&pkg, node.harness_dir.join("dsh/node_modules/@deepseek-ai/dsh")).unwrap();
        std::os::unix::fs::symlink(&pi, node.harness_dir.join("pi/node_modules/pi-acp")).unwrap();
        std::os::unix::fs::symlink("../pi-acp/cli.js", node.harness_dir.join("pi/node_modules/.bin/pi-acp")).unwrap();
        std::os::unix::fs::symlink(node.harness_dir.join("pi/node_modules/local"), node.harness_dir.join("pi/node_modules/inside")).unwrap();
        let s = spec(&SandboxData::bundled(), &node, &gw("S4"), Network::Any).unwrap();
        assert_eq!(&rel(&root, &s.home_readable)[..2], ["home/harnesses", "home/repo/node_modules"]);
        assert_eq!(s.home_readable.iter().filter(|p| p.starts_with(root.join("home/repo"))).count(), 1, "one store root, not each package");
    }

    #[test]
    fn a_repo_provider_session_has_its_git_dir_as_both_gitdirs_and_fixed() {
        let (_t, node) = tree();
        let root = node.home.parent().unwrap().to_path_buf();
        let s = spec(&SandboxData::bundled(), &node, &SessionRef { ulid: "S2".into(), workspace: SessionWorkspace::Repo }, Network::Any).unwrap();
        assert_eq!(rel(&root, &s.carve_outs), ["work/homes/S2", "work/worktrees/S2", "work/homes/S2/tmp", "work/worktrees/S2/.git"]);
        assert!(!s.read_only.contains(&root.join("work/worktrees/S2/.git")), "a repo-provider .git is a dir its agent writes");
        assert!(s.fixed_dirs.contains(&root.join("work/worktrees/S2/.git")));
    }

    #[test]
    fn a_session_id_or_repo_name_that_could_leave_the_work_root_is_refused() {
        let (_t, node) = tree();
        let data = SandboxData::bundled();
        for bad in ["..", "a/b", ""] {
            assert_eq!(spec(&data, &node, &gw(bad), Network::Any).unwrap_err(), format!("bad session id {bad:?}"));
        }
        let r = SessionRef { ulid: "S3".into(), workspace: SessionWorkspace::GitWorktree { repo: "../x".into() } };
        assert_eq!(spec(&data, &node, &r, Network::Any).unwrap_err(), "bad repo name \"../x\"");
    }

    #[test]
    fn a_path_that_does_not_exist_resolves_through_its_longest_existing_ancestor() {
        let t = tempfile::tempdir().unwrap();
        let real = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir(real.join("a")).unwrap();
        std::os::unix::fs::symlink(real.join("a"), real.join("link")).unwrap();
        assert_eq!(real_path(&t.path().join("link/not/yet")), real.join("a/not/yet"));
        assert_eq!(real_path(&t.path().join("link")), real.join("a"));
    }

    #[test]
    fn a_resumed_session_whose_git_file_was_rewritten_gets_the_same_spec() {
        let (_t, node) = tree();
        let id = alethio_protocol::NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
        let ws = crate::workspace::Workspace::new(&node.work_root, id.clone());
        let repo = alethio_protocol::RepoRef::NodeLocal { node: id, name: "scratch".into() };
        ws.prepare(&repo, "S1").unwrap();
        let data = SandboxData::bundled();
        let before = spec(&data, &node, &gw("S1"), Network::LoopbackOnly).unwrap();
        let wt = node.work_root.join("worktrees/S1");
        std::fs::write(wt.join(".git"), "gitdir: /tmp/elsewhere\n").unwrap();
        std::fs::write(node.work_root.join("repos/scratch/.git/worktrees/S1/commondir"), "/tmp/elsewhere\n").unwrap();
        let after = spec(&data, &node, &gw("S1"), Network::LoopbackOnly).unwrap();
        assert_eq!(after, before);
        assert_eq!(after.carve_outs[3], real_path(&node.work_root).join("repos/scratch/.git/worktrees/S1"));
    }

    #[test]
    fn desktop_harness_symlinks_allow_the_bundled_adapter_without_exposing_siblings() {
        let (_temp, mut node) = tree();
        let bundle = node.home.join("development-app/resources/harness/codex");
        std::fs::create_dir_all(bundle.join("node_modules/adapter/dist")).unwrap();
        std::fs::write(bundle.join("node_modules/adapter/dist/index.js"), "adapter").unwrap();
        std::fs::create_dir_all(&node.harness_dir).unwrap();
        let link = node.harness_dir.join("codex");
        std::os::unix::fs::symlink(&bundle, &link).unwrap();
        node.harness_dir = real_path(&node.harness_dir);
        let access = spec(&SandboxData::bundled(), &node, &gw("S1"), Network::LoopbackOnly).unwrap();
        assert!(access.home_readable.contains(&real_path(&bundle)));
        assert!(!access.home_readable.contains(&node.home.join("development-app")));
        assert!(!access.home_readable.contains(&node.home));
    }

    #[test]
    fn data_with_a_relative_path_or_the_security_server_is_refused() {
        let paths = include_str!("../../../data/sandbox-paths.json");
        assert_eq!(SandboxData::parse(r#"{"env":[],"paths":["~/../x"]}"#, paths).unwrap_err(), "\"~/../x\" has an empty, . or .. component");
        assert_eq!(SandboxData::parse(r#"{"env":[],"paths":[".ssh"]}"#, paths).unwrap_err(), "\".ssh\" is neither ~/ nor absolute");
        let bad = paths.replace("\"com.apple.logd\"", "\"com.apple.SecurityServer\"");
        assert_eq!(SandboxData::parse(r#"{"env":[],"paths":[]}"#, &bad).unwrap_err(), "mach_allow names the Security server (com.apple.SecurityServer)");
    }
}
