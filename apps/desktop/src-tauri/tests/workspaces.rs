#[path = "../src/workspaces.rs"]
mod workspaces;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;
use workspaces::*;

const SESSION: &str = "01JC0000000000000000000001";

fn git(path: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.invalid")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.invalid")
        .args(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-C"])
        .arg(path)
        .args(args)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim_end_matches('\n').into()
}

struct Fixture {
    _temp: TempDir,
    source: PathBuf,
    work: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("my project with spaces");
        let work = temp.path().join("app-work");
        fs::create_dir(&source).unwrap();
        git(&source, &["init", "-q", "-b", "main"]);
        fs::write(source.join("code.txt"), "original\n").unwrap();
        fs::write(source.join("deleted.txt"), "remove this\n").unwrap();
        git(&source, &["add", "."]);
        git(&source, &["commit", "-q", "-m", "Original"]);
        Self { _temp: temp, source, work }
    }
    fn start(&self, selected: &RegisteredWorkspace) -> PathBuf {
        let repo = self.work.join("repos").join(&selected.name);
        let target = self.work.join("worktrees").join(SESSION);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        git(&repo, &["worktree", "add", "-q", "-b", &format!("alethio/{SESSION}"), target.to_str().unwrap(), "HEAD"]);
        target
    }
}

#[test]
fn selected_project_snapshot_preserves_dirty_files_without_touching_the_source() {
    let f = Fixture::new();
    fs::write(f.source.join("code.txt"), "existing user edits\n").unwrap();
    fs::write(f.source.join("notes.txt"), "untracked notes\n").unwrap();
    fs::write(f.source.join(".env.local"), "SECRET=not-for-agent\n").unwrap();
    fs::remove_file(f.source.join("deleted.txt")).unwrap();
    let before = git(&f.source, &["status", "--porcelain=v1"]);
    let original_index = fs::read(f.source.join(".git/index")).unwrap();
    let item = register(&f.work, &f.source).unwrap();
    assert_eq!(fs::read(f.source.join(".git/index")).unwrap(), original_index);
    let path = f.start(&item);
    assert!(git(&path, &["remote"]).is_empty(), "the task copy cannot push to the selected source as origin");
    assert_eq!(fs::read_to_string(path.join("code.txt")).unwrap(), "existing user edits\n");
    assert_eq!(fs::read_to_string(path.join("notes.txt")).unwrap(), "untracked notes\n");
    assert!(!path.join("deleted.txt").exists());
    assert!(!path.join(".env.local").exists());
    assert_eq!(git(&f.source, &["status", "--porcelain=v1"]), before);
    assert_eq!(list(&f.work).unwrap().len(), 1);
    assert_eq!(register(&f.work, &f.source).unwrap().id, item.id);
    assert!(item.status.contains(" M code.txt"));
    assert_eq!(review(&f.work, SESSION).unwrap().files.len(), 0);
}

#[test]
fn context_separates_the_recorded_project_branch_from_the_actual_working_copy_branch() {
    let f = Fixture::new();
    fs::write(f.source.join("code.txt"), "existing user edits\n").unwrap();
    let source_head = git(&f.source, &["rev-parse", "HEAD"]);
    let source_index = fs::read(f.source.join(".git/index")).unwrap();
    let source_status = git(&f.source, &["status", "--porcelain=v1"]);
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    let expected_branch = format!("alethio/{SESSION}");
    let value = context(&f.work, SESSION).unwrap();
    assert_eq!(value.project.source_branch.as_deref(), Some("main"));
    assert_eq!(value.working_branch.as_deref(), Some(expected_branch.as_str()));
    assert_eq!(git(&f.source, &["branch", "--show-current"]), "main");
    assert_eq!(git(&f.source, &["rev-parse", "HEAD"]), source_head);
    assert!(git(&f.source, &["branch", "--list", "alethio/*"]).is_empty());
    assert_eq!(fs::read(f.source.join(".git/index")).unwrap(), source_index);
    assert_eq!(git(&f.source, &["status", "--porcelain=v1"]), source_status);

    git(&f.source, &["switch", "-q", "-c", "later-project-work"]);
    git(&path, &["branch", "-m", "separate-copy"]);
    let later = context(&f.work, SESSION).unwrap();
    assert_eq!(later.project.source_branch.as_deref(), Some("main"));
    assert_eq!(later.working_branch.as_deref(), Some("separate-copy"));
}

#[test]
fn detached_context_does_not_invent_a_project_or_working_copy_branch() {
    let f = Fixture::new();
    git(&f.source, &["checkout", "-q", "--detach"]);
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    git(&path, &["checkout", "-q", "--detach"]);
    let value = context(&f.work, SESSION).unwrap();
    assert_eq!(value.project.source_branch, None);
    assert_eq!(value.working_branch, None);
}

#[test]
fn a_review_includes_real_uncommitted_and_untracked_changes_and_accepts_once() {
    let f = Fixture::new();
    fs::write(f.source.join("code.txt"), "user edits\n").unwrap();
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    fs::write(path.join("code.txt"), "user edits\nagent change\n").unwrap();
    fs::write(path.join("new file.txt"), "new code\n").unwrap();
    let value = review(&f.work, SESSION).unwrap();
    assert_eq!(value.state, "ready");
    assert_eq!(value.files.len(), 2);
    assert!(value.files.iter().any(|f| f.path == "code.txt" && f.added == 1 && f.diff.contains("+agent change")));
    assert!(value.files.iter().any(|f| f.path == "new file.txt" && f.status == "added"));
    let token = value.base.unwrap();
    assert_eq!(accept(&f.work, SESSION, &token).unwrap().state, "accepted");
    assert_eq!(fs::read_to_string(f.source.join("code.txt")).unwrap(), "user edits\nagent change\n");
    assert_eq!(fs::read_to_string(f.source.join("new file.txt")).unwrap(), "new code\n");
    assert_eq!(accept(&f.work, SESSION, &token).unwrap().state, "accepted");
    assert_eq!(fs::read_to_string(f.source.join("code.txt")).unwrap(), "user edits\nagent change\n");
    assert!(drop_attempt(&f.work, SESSION, &token).is_err());
}

#[test]
fn changed_source_or_snapshot_refuses_accept_without_overwriting_it() {
    let f = Fixture::new();
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    fs::write(path.join("code.txt"), "agent edits\n").unwrap();
    assert!(accept(&f.work, SESSION, "wrong base").unwrap_err().contains("snapshot changed"));
    let token = review(&f.work, SESSION).unwrap().base.unwrap();
    fs::write(f.source.join("code.txt"), "new independent edits\n").unwrap();
    assert!(accept(&f.work, SESSION, &token).unwrap_err().contains("project changed"));
    assert_eq!(fs::read_to_string(f.source.join("code.txt")).unwrap(), "new independent edits\n");
    assert_eq!(review(&f.work, SESSION).unwrap().state, "ready");
}

#[test]
fn dropping_an_attempt_is_idempotent_and_keeps_both_directories() {
    let f = Fixture::new();
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    fs::write(path.join("code.txt"), "agent edits\n").unwrap();
    let token = review(&f.work, SESSION).unwrap().base.unwrap();
    assert_eq!(drop_attempt(&f.work, SESSION, &token).unwrap().state, "dropped");
    assert_eq!(drop_attempt(&f.work, SESSION, &token).unwrap().state, "dropped");
    assert!(path.is_dir());
    assert_eq!(fs::read_to_string(f.source.join("code.txt")).unwrap(), "original\n");
    assert!(accept(&f.work, SESSION, &token).is_err());
}

#[test]
fn an_attempt_changed_after_review_cannot_be_accepted_with_the_old_token() {
    let f = Fixture::new();
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    fs::write(path.join("code.txt"), "reviewed change\n").unwrap();
    let token = review(&f.work, SESSION).unwrap().base.unwrap();
    fs::write(path.join("code.txt"), "unseen change\n").unwrap();
    assert!(accept(&f.work, SESSION, &token).unwrap_err().contains("snapshot changed"));
    assert_eq!(fs::read_to_string(f.source.join("code.txt")).unwrap(), "original\n");
}

#[test]
fn changes_to_the_sources_staged_content_are_also_detected() {
    let f = Fixture::new();
    fs::write(f.source.join("code.txt"), "first staged edit\n").unwrap();
    git(&f.source, &["add", "code.txt"]);
    fs::write(f.source.join("code.txt"), "working dirty edit\n").unwrap();
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    fs::write(path.join("code.txt"), "working dirty edit\nagent edit\n").unwrap();
    let token = review(&f.work, SESSION).unwrap().base.unwrap();
    fs::write(f.source.join("code.txt"), "second staged edit\n").unwrap();
    git(&f.source, &["add", "code.txt"]);
    fs::write(f.source.join("code.txt"), "working dirty edit\n").unwrap();
    assert!(accept(&f.work, SESSION, &token).unwrap_err().contains("project changed"));
    assert_eq!(git(&f.source, &["show", ":code.txt"]), "second staged edit");
    assert_eq!(fs::read_to_string(f.source.join("code.txt")).unwrap(), "working dirty edit\n");
}

#[test]
fn generated_agent_instructions_never_enter_the_source_diff() {
    let f = Fixture::new();
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    fs::create_dir(path.join(".alethio")).unwrap();
    fs::write(path.join("AGENTS.md"), "generated agent context\n").unwrap();
    fs::write(path.join(".alethio/generated.json"), r#"{"files":[{"path":"AGENTS.md"}]}"#).unwrap();
    fs::write(path.join("code.txt"), "desired change\n").unwrap();
    let review = review(&f.work, SESSION).unwrap();
    assert_eq!(review.files.len(), 1);
    assert_eq!(review.files[0].path, "code.txt");
}

#[test]
fn path_traversal_unregistered_repositories_and_moved_sources_are_refused() {
    let f = Fixture::new();
    let item = register(&f.work, &f.source).unwrap();
    f.start(&item);
    assert!(review(&f.work, "../../outside").unwrap().state == "unavailable");
    assert!(accept(&f.work, "../../outside", &item.base).is_err());
    let moved = f.source.with_file_name("moved source");
    fs::rename(&f.source, &moved).unwrap();
    assert!(accept(&f.work, SESSION, &item.base).is_err());
    assert_eq!(fs::read_to_string(moved.join("code.txt")).unwrap(), "original\n");
}

#[cfg(unix)]
#[test]
fn symlinks_cannot_expose_a_sibling_source_or_replace_a_managed_worktree() {
    let f = Fixture::new();
    let sibling = f.source.with_file_name("private sibling");
    fs::write(&sibling, "private\n").unwrap();
    std::os::unix::fs::symlink(&sibling, f.source.join("escape")).unwrap();
    assert!(register(&f.work, &f.source).unwrap_err().contains("Symbolic links"));
    fs::remove_file(f.source.join("escape")).unwrap();
    let item = register(&f.work, &f.source).unwrap();
    let path = f.work.join("worktrees").join(SESSION);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(&f.source, &path).unwrap();
    assert_eq!(review(&f.work, SESSION).unwrap().state, "unavailable");
    assert!(accept(&f.work, SESSION, &item.base).is_err());
}

#[cfg(unix)]
#[test]
fn historical_symlinks_replaced_by_dirty_regular_files_cannot_write_to_a_sibling() {
    let f = Fixture::new();
    let sibling = f.source.with_file_name("outside target");
    fs::write(&sibling, "outside content must stay unchanged\n").unwrap();
    std::os::unix::fs::symlink(&sibling, f.source.join("escape")).unwrap();
    git(&f.source, &["add", "escape"]);
    git(&f.source, &["commit", "-q", "-m", "Historical symbolic link"]);
    fs::remove_file(f.source.join("escape")).unwrap();
    fs::write(f.source.join("escape"), "new regular source file\n").unwrap();
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    assert_eq!(fs::read_to_string(&sibling).unwrap(), "outside content must stay unchanged\n");
    assert_eq!(fs::read_to_string(path.join("escape")).unwrap(), "new regular source file\n");
    assert!(!fs::symlink_metadata(path.join("escape")).unwrap().file_type().is_symlink());
}

#[test]
fn staged_deletions_are_absent_from_the_imported_project() {
    let f = Fixture::new();
    git(&f.source, &["rm", "--", "deleted.txt"]);
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    assert!(!path.join("deleted.txt").exists());
    assert!(!git(&path, &["ls-files"]).lines().any(|name| name == "deleted.txt"));
    assert_eq!(git(&f.source, &["status", "--porcelain=v1"]), "D  deleted.txt");
}

#[test]
fn staged_renames_preserve_the_selected_working_tree() {
    let f = Fixture::new();
    git(&f.source, &["mv", "code.txt", "renamed code.txt"]);
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    assert!(!path.join("code.txt").exists());
    assert_eq!(fs::read_to_string(path.join("renamed code.txt")).unwrap(), "original\n");
}

#[test]
fn staged_additions_stay_tracked_even_when_they_match_gitignore() {
    let f = Fixture::new();
    fs::write(f.source.join(".gitignore"), "*.log\n").unwrap();
    fs::write(f.source.join("kept.log"), "intentionally staged\n").unwrap();
    git(&f.source, &["add", ".gitignore"]);
    git(&f.source, &["add", "--force", "kept.log"]);
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    assert_eq!(fs::read_to_string(path.join("kept.log")).unwrap(), "intentionally staged\n");
    assert!(git(&path, &["ls-files"]).lines().any(|name| name == "kept.log"));
}

#[test]
fn a_selected_subdirectory_imports_only_its_files_and_history_and_accepts_inside_it() {
    let f = Fixture::new();
    let selected = f.source.join("nested project");
    fs::create_dir(&selected).unwrap();
    fs::write(selected.join("code.txt"), "selected original\n").unwrap();
    fs::write(selected.join("removed.txt"), "delete this\n").unwrap();
    fs::write(f.source.join("sibling-sentinel.txt"), "sibling content must stay private\n").unwrap();
    git(&f.source, &["add", "."]);
    git(&f.source, &["commit", "-q", "-m", "Selected project and sibling"]);
    let source_head = git(&f.source, &["rev-parse", "HEAD"]);
    fs::write(selected.join("code.txt"), "selected staged\n").unwrap();
    git(&selected, &["add", "code.txt"]);
    fs::write(selected.join("code.txt"), "selected user edits\n").unwrap();
    git(&selected, &["rm", "removed.txt"]);
    fs::write(selected.join("notes.txt"), "selected untracked notes\n").unwrap();
    fs::write(selected.join(".env.local"), "SECRET=not-for-agent\n").unwrap();
    fs::write(f.source.join("sibling-sentinel.txt"), "sibling independent edits\n").unwrap();
    let index_before = fs::read(f.source.join(".git/index")).unwrap();
    let status_before = git(&f.source, &["status", "--porcelain=v1"]);
    let item = register(&f.work, &selected).unwrap();
    assert_eq!(item.source, selected.canonicalize().unwrap().display().to_string());
    assert_eq!(item.source_head, source_head);
    assert!(item.status.contains("MM code.txt"));
    assert!(item.status.contains("D  removed.txt"));
    assert!(item.status.contains("?? notes.txt"));
    assert!(!item.status.contains("sibling-sentinel"));
    assert_eq!(fs::read(f.source.join(".git/index")).unwrap(), index_before);
    assert_eq!(git(&f.source, &["status", "--porcelain=v1"]), status_before);
    let path = f.start(&item);
    assert_eq!(fs::read_to_string(path.join("code.txt")).unwrap(), "selected user edits\n");
    assert_eq!(fs::read_to_string(path.join("notes.txt")).unwrap(), "selected untracked notes\n");
    assert!(!path.join("removed.txt").exists());
    assert!(!path.join(".env.local").exists());
    assert!(!path.join("sibling-sentinel.txt").exists());
    assert!(!path.join("nested project").exists());
    assert!(git(&path, &["remote"]).is_empty());
    assert_eq!(git(&path, &["rev-list", "--count", "HEAD"]), "1");
    assert!(!git(&path, &["rev-list", "--objects", "--all"]).contains("sibling-sentinel"));
    let live = context(&f.work, SESSION).unwrap();
    assert_eq!(live.project.source, item.source);
    assert_eq!(live.working_copy, path.canonicalize().unwrap().display().to_string());
    assert_eq!(live.project.source_branch.as_deref(), Some("main"));
    assert_eq!(live.project.source_root.as_deref(), Some(f.source.canonicalize().unwrap().to_str().unwrap()));
    fs::write(path.join("code.txt"), "selected user edits\nagent change\n").unwrap();
    fs::write(path.join("added.txt"), "new selected file\n").unwrap();
    fs::write(f.source.join("sibling-sentinel.txt"), "newer sibling independent edits\n").unwrap();
    let token = review(&f.work, SESSION).unwrap().base.unwrap();
    assert_eq!(accept(&f.work, SESSION, &token).unwrap().state, "accepted");
    assert_eq!(fs::read_to_string(selected.join("code.txt")).unwrap(), "selected user edits\nagent change\n");
    assert_eq!(fs::read_to_string(selected.join("added.txt")).unwrap(), "new selected file\n");
    assert_eq!(fs::read_to_string(selected.join("notes.txt")).unwrap(), "selected untracked notes\n");
    assert_eq!(fs::read_to_string(f.source.join("sibling-sentinel.txt")).unwrap(), "newer sibling independent edits\n");
    assert!(!f.source.join("added.txt").exists());
    assert_eq!(fs::read(f.source.join(".git/index")).unwrap(), index_before);
}

#[test]
fn a_subdirectory_source_change_or_parent_commit_refuses_a_stale_accept() {
    let f = Fixture::new();
    let selected = f.source.join("project");
    fs::create_dir(&selected).unwrap();
    fs::write(selected.join("code.txt"), "selected original\n").unwrap();
    git(&f.source, &["add", "."]);
    git(&f.source, &["commit", "-q", "-m", "Selected project"]);
    let item = register(&f.work, &selected).unwrap();
    let path = f.start(&item);
    fs::write(path.join("code.txt"), "agent change\n").unwrap();
    let token = review(&f.work, SESSION).unwrap().base.unwrap();
    fs::write(selected.join("code.txt"), "independent selected edits\n").unwrap();
    assert!(accept(&f.work, SESSION, &token).unwrap_err().contains("project changed"));
    fs::write(selected.join("code.txt"), "selected original\n").unwrap();
    git(&f.source, &["commit", "--allow-empty", "-q", "-m", "Parent repository changed"]);
    assert!(accept(&f.work, SESSION, &token).unwrap_err().contains("project changed"));
    assert_eq!(fs::read_to_string(selected.join("code.txt")).unwrap(), "selected original\n");
}

#[test]
fn an_untracked_nested_repository_is_left_out_of_the_snapshot_instead_of_failing() {
    let f = Fixture::new();
    let nested = f.source.join("other-project");
    fs::create_dir(&nested).unwrap();
    git(&nested, &["init", "-q", "-b", "main"]);
    fs::write(nested.join("theirs.txt"), "another repository\n").unwrap();
    fs::write(f.source.join("notes.txt"), "untracked notes\n").unwrap();
    let item = register(&f.work, &f.source).unwrap();
    let path = f.start(&item);
    assert_eq!(fs::read_to_string(path.join("notes.txt")).unwrap(), "untracked notes\n");
    assert!(!path.join("other-project").exists());
    assert_eq!(register(&f.work, &f.source).unwrap().id, item.id);
}
