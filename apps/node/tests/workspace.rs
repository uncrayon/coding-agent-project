//! Fork and share workspaces for child sessions (M3 §1.12), and the brief's file checks.

use std::path::Path;

use alethio_node::workspace::{Workspace, file_checks};
use alethio_protocol::*;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git").current_dir(dir).args(args).env("GIT_CONFIG_GLOBAL", "/dev/null").output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn sid() -> (SessionId, String) {
    let u = ulid::Ulid::generate().to_string();
    (SessionId::parse(format!("session:{u}")).unwrap(), u)
}

#[test]
fn fork_snapshots_uncommitted_and_untracked_files_without_touching_the_parent() {
    let root = tempfile::tempdir().unwrap();
    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
    let ws = Workspace::new(root.path(), node.clone());
    let (parent, pu) = sid();
    let p = ws.prepare_for(&RepoRef::NodeLocal { node: node.clone(), name: "scratch".into() }, &pu, &parent).unwrap();
    std::fs::write(p.worktree.join("tracked.txt"), "v1").unwrap();
    git(&p.worktree, &["add", "tracked.txt"]);
    std::fs::write(p.worktree.join("tracked.txt"), "v2 uncommitted").unwrap();
    std::fs::write(p.worktree.join("new.txt"), "untracked").unwrap();
    std::fs::write(p.worktree.join(".env"), "SECRET=1").unwrap();
    std::fs::create_dir_all(p.worktree.join(".alethio")).unwrap();
    std::fs::write(p.worktree.join("CLAUDE.md"), "generated").unwrap();
    std::fs::write(p.worktree.join(".alethio/generated.json"), r#"{"files":[{"path":"CLAUDE.md","sha256":"x"}]}"#).unwrap();
    let status_before = git(&p.worktree, &["status", "--porcelain"]);
    let head_before = git(&p.worktree, &["rev-parse", "HEAD"]);

    let (child, cu) = sid();
    let c = ws.prepare_for(&RepoRef::SessionFork { node: node.clone(), parent: parent.clone() }, &cu, &parent).unwrap();
    assert_eq!(c.worktree, root.path().join("worktrees").join(&cu));
    let (snapshot, excluded) = c.fork.clone().unwrap();
    assert_eq!(std::fs::read_to_string(c.worktree.join("tracked.txt")).unwrap(), "v2 uncommitted");
    assert_eq!(std::fs::read_to_string(c.worktree.join("new.txt")).unwrap(), "untracked");
    assert!(!c.worktree.join(".env").exists() && !c.worktree.join("CLAUDE.md").exists() && !c.worktree.join(".alethio").exists());
    assert!(excluded.contains(&".env".to_string()) && excluded.contains(&"CLAUDE.md".to_string()), "{excluded:?}");
    assert_eq!(git(&c.worktree, &["symbolic-ref", "HEAD"]), format!("refs/heads/alethio/{cu}"));
    let msg = git(&c.worktree, &["log", "-1", "--format=%B", &snapshot]);
    assert!(msg.contains(&format!("Agent-Session: {parent}")) && msg.contains("Causation-Id:"), "{msg}");
    assert_eq!(git(&p.worktree, &["status", "--porcelain"]), status_before, "parent index and files unchanged");
    assert_eq!(git(&p.worktree, &["rev-parse", "HEAD"]), head_before);

    let (_, su) = sid();
    let s = ws.prepare_for(&RepoRef::SessionShare { node: node.clone(), parent: child.clone() }, &su, &child).unwrap();
    assert!(s.share && s.worktree == c.worktree, "a share child works in its owner's worktree");

    let (_, gu) = sid();
    let g = ws.prepare_for(&RepoRef::SessionFork { node, parent: child }, &gu, &parent).unwrap();
    assert_ne!(git(&g.worktree, &["symbolic-ref", "HEAD"]), git(&c.worktree, &["symbolic-ref", "HEAD"]), "every fork gets its own branch");
}

#[test]
fn file_checks_read_the_worktree_and_refuse_symlinks() {
    let wt = tempfile::tempdir().unwrap();
    std::fs::write(wt.path().join("a.txt"), "NA 41").unwrap();
    std::os::unix::fs::symlink("/etc/hostname", wt.path().join("link.txt")).unwrap();
    let check = |criterion: &str, kind, path: &str, text: Option<&str>| FileCheck { criterion: criterion.into(), kind, path: path.into(), text: text.map(str::to_string) };
    let out = file_checks(
        wt.path(),
        &[
            check("a1", FileCheckKind::FileContains, "a.txt", Some("NA 41")),
            check("a2", FileCheckKind::FileContains, "a.txt", Some("NB")),
            check("a3", FileCheckKind::FileExists, "missing.txt", None),
            check("a4", FileCheckKind::FileExists, "link.txt", None),
        ],
    );
    assert_eq!(out.iter().map(|c| c.ok).collect::<Vec<_>>(), vec![true, false, false, false]);
    assert!(out[3].detail.as_deref().unwrap().contains("symlink"));
}
