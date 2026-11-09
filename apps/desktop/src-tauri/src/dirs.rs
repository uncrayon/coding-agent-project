//! Everything the app writes lives under one app-data root, each directory mode 0700.

use std::io;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq)]
pub struct AppDirs {
    pub root: PathBuf,
    /// workerd's `do-disk`: the control plane's SQLite files.
    pub cp: PathBuf,
    /// The node's `--data`: `node.sqlite`, provider keys included.
    pub node: PathBuf,
    /// The node's `--work-root`; `work/repos/scratch` is the first repo.
    pub work: PathBuf,
    pub logs: PathBuf,
    /// `run/lock` and `run/state.json`.
    pub run: PathBuf,
    /// `TMPDIR` for both sidecars.
    pub tmp: PathBuf,
    /// The webview's data directory (Linux; WebKit on macOS keeps its own under ~/Library).
    pub webview: PathBuf,
    /// `--harness-dir`: links into the bundle plus the assembled `claude-code` tree.
    pub harness: PathBuf,
}

impl AppDirs {
    pub fn new(root: &Path) -> Self {
        let d = |n: &str| root.join(n);
        AppDirs { root: root.to_path_buf(), cp: d("cp"), node: d("node"), work: d("work"), logs: d("logs"), run: d("run"), tmp: d("tmp"), webview: d("webview"), harness: d("harness") }
    }

    pub fn all(&self) -> [&Path; 9] {
        [&self.root, &self.cp, &self.node, &self.work, &self.logs, &self.run, &self.tmp, &self.webview, &self.harness]
    }

    /// Creates every directory and sets it to 0700, also when it already existed with a wider mode.
    pub fn create(&self) -> io::Result<()> {
        for d in self.all() {
            std::fs::create_dir_all(d)?;
            set_private(d)?;
        }
        Ok(())
    }

    pub fn config_file(&self) -> PathBuf {
        self.root.join("desktop.json")
    }

    pub fn state_file(&self) -> PathBuf {
        self.run.join("state.json")
    }

    pub fn lock_file(&self) -> PathBuf {
        self.run.join("lock")
    }

    /// The viewer credential (view power only), mode 0600. The desktop credential has no file.
    pub fn viewer_cred(&self) -> PathBuf {
        self.run.join("viewer.cred")
    }

    pub fn log(&self, name: &str) -> PathBuf {
        self.logs.join(format!("{name}.log"))
    }
}

#[cfg(unix)]
fn set_private(d: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn set_private(_: &Path) -> io::Result<()> {
    Ok(())
}

/// Writes `bytes` to `path` through a temporary file and a rename, mode 0600 on Unix.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    {
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
        let mut f = o.open(&tmp)?;
        std::io::Write::write_all(&mut f, bytes)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)
}
