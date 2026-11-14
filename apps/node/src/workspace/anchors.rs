//! The git paths the node recorded when it created a session's worktree. The node's git is
//! pointed at them through `GIT_DIR`, `GIT_WORK_TREE` and `GIT_COMMON_DIR`, so a rewritten
//! `.git` pointer, `commondir` or `gitdir` file in the worktree changes nothing for it.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Anchors {
    pub work_tree: PathBuf,
    pub git_dir: PathBuf,
    pub common_dir: PathBuf,
    /// The `repo` provider's loopback origin, whose credential helper the audit expects.
    pub origin: Option<String>,
}

impl Anchors {
    /// Where a worktree's record lives: `<root>/anchors/<worktree dir name>.json`, outside every
    /// dir an agent can write. `None` unless `dir` is `<root>/worktrees/<name>`.
    pub fn record_path(root: &Path, dir: &Path) -> Option<PathBuf> {
        let name = dir.file_name()?;
        (dir.parent()? == root.join("worktrees")).then(|| root.join("anchors").join(format!("{}.json", name.to_string_lossy())))
    }

    pub fn load(record: &Path) -> Result<Option<Anchors>, String> {
        match std::fs::read(record) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| format!("{}: {e}", record.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("{}: {e}", record.display())),
        }
    }

    pub fn store(&self, record: &Path) -> Result<(), String> {
        let dir = record.parent().ok_or("record has no parent")?;
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let tmp = dir.join(format!(".{}.tmp", ulid::Ulid::generate()));
        std::fs::write(&tmp, serde_json::to_vec(self).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, record).map_err(|e| e.to_string())
    }

    /// The `commondir` file git would follow if it names a repo other than the recorded one.
    /// `GIT_COMMON_DIR` does not cover it: git's refs backend reads the file whatever the env
    /// says, so a rewritten one points `HEAD` and every ref at another repo.
    pub fn commondir_problem(&self) -> Option<PathBuf> {
        let file = self.git_dir.join("commondir");
        let names = std::fs::read_to_string(&file).ok().map(|s| self.git_dir.join(s.trim()));
        let same = |a: &Path, b: &Path| std::fs::canonicalize(a).ok().is_some_and(|a| Some(a) == std::fs::canonicalize(b).ok());
        let ok = match names {
            Some(target) => self.git_dir != self.common_dir && same(&target, &self.common_dir),
            None => self.git_dir == self.common_dir && !file.exists(),
        };
        (!ok).then_some(file)
    }

    pub fn env(&self) -> [(&'static str, String); 3] {
        [("GIT_DIR", self.git_dir.display().to_string()), ("GIT_WORK_TREE", self.work_tree.display().to_string()), ("GIT_COMMON_DIR", self.common_dir.display().to_string())]
    }
}
