use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

static NEXT_FILE: AtomicU64 = AtomicU64::new(0);
const EXCLUDED: [&str; 4] = [".agent", ".alethio", ".codex", ".claude"];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RegisteredWorkspace {
    pub id: String,
    pub name: String,
    pub label: String,
    pub source: String,
    pub base: String,
    pub status: String,
    pub source_head: String,
    #[serde(default)]
    pub source_branch: Option<String>,
    #[serde(default)]
    pub source_root: Option<String>,
    source_fingerprint: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct WorkspaceContext {
    pub project: RegisteredWorkspace,
    pub working_copy: String,
    pub working_branch: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ReviewFile {
    pub path: String,
    pub status: String,
    pub added: usize,
    pub removed: usize,
    pub diff: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkspaceReview {
    pub state: String,
    pub source: Option<String>,
    pub branch: Option<String>,
    pub base: Option<String>,
    pub files: Vec<ReviewFile>,
    pub reason: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Decision {
    state: String,
    base: String,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn private_dir(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path).map_err(err)?;
    if fs::symlink_metadata(path).map_err(err)?.file_type().is_symlink() {
        return Err("A managed workspace directory is a symbolic link".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(err)?;
    }
    Ok(())
}

fn registry(work_root: &Path) -> Result<PathBuf, String> {
    private_dir(work_root)?;
    let root = work_root.canonicalize().map_err(err)?;
    let path = root.join("selected-projects");
    private_dir(&path)?;
    Ok(path)
}

fn lock(path: &Path) -> Result<File, String> {
    let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path).map_err(err)?;
    file.lock().map_err(err)?;
    Ok(file)
}

fn atomic_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let tmp = path.with_extension(format!("tmp-{}-{}", std::process::id(), NEXT_FILE.fetch_add(1, Ordering::Relaxed)));
    let bytes = serde_json::to_vec_pretty(value).map_err(err)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut f = options.open(&tmp).map_err(err)?;
    f.write_all(&bytes).map_err(err)?;
    f.sync_all().map_err(err)?;
    fs::rename(&tmp, path).map_err(err)
}

fn git_command(dir: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new("git");
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("GIT_") {
            cmd.env_remove(key);
        }
    }
    cmd.env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_AUTHOR_NAME", "Workspace")
        .env("GIT_AUTHOR_EMAIL", "workspace@alethio.local")
        .env("GIT_COMMITTER_NAME", "Workspace")
        .env("GIT_COMMITTER_EMAIL", "workspace@alethio.local")
        .args([
            "--literal-pathspecs",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.autocrlf=false",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "protocol.ext.allow=never",
            "-c",
            "protocol.file.allow=always",
            "-C",
        ])
        .arg(dir)
        .args(args);
    cmd
}

fn output(mut cmd: Command) -> Result<Vec<u8>, String> {
    let out = cmd.output().map_err(err)?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(out.stdout)
}

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    String::from_utf8(output(git_command(dir, args))?).map(|s| s.trim_end_matches('\n').to_string()).map_err(err)
}

fn safe_relative(path: &str) -> bool {
    !path.is_empty() && Path::new(path).components().all(|c| matches!(c, Component::Normal(_))) && !path.split('/').any(|c| c.eq_ignore_ascii_case(".git"))
}

fn excluded(path: &str) -> bool {
    EXCLUDED.iter().any(|prefix| path == *prefix || path.starts_with(&format!("{prefix}/")))
}

fn secretish(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.starts_with(".env") || name.ends_with(".pem") || name.ends_with(".key") || name.starts_with("id_rsa") || name.starts_with("id_ed25519") || name.ends_with(".p12")
}

fn paths(dir: &Path, args: &[&str]) -> Result<BTreeSet<String>, String> {
    output(git_command(dir, args))?
        .split(|b| *b == 0)
        // Git lists an untracked nested repository as "dir/"; it is another project, not part of this snapshot.
        .filter(|b| !b.is_empty() && !b.ends_with(b"/"))
        .map(|b| {
            let path = String::from_utf8(b.to_vec()).map_err(err)?;
            if !safe_relative(&path) {
                return Err("The project contains an unsupported file path".into());
            }
            Ok(path)
        })
        .collect()
}

fn no_symlink(root: &Path, path: &str) -> Result<(), String> {
    let mut at = root.to_path_buf();
    for part in Path::new(path).components() {
        at.push(part);
        match fs::symlink_metadata(&at) {
            Ok(m) if m.file_type().is_symlink() => {
                return Err(format!("Symbolic links are not supported in selected project snapshots: {path}"));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(err(e)),
        }
    }
    Ok(())
}

fn fingerprint(source: &Path) -> Result<String, String> {
    let mut hash = Sha256::new();
    hash.update(git(source, &["rev-parse", "HEAD"])?);
    hash.update(git(source, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_default());
    hash.update(output(git_command(source, &["ls-files", "--stage", "-z", "--", "."]))?);
    hash.update(output(git_command(source, &["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."]))?);
    for path in paths(source, &["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."])? {
        no_symlink(source, &path)?;
        hash.update(path.as_bytes());
        hash.update([0]);
        #[cfg(unix)]
        if let Ok(metadata) = fs::metadata(source.join(&path)) {
            use std::os::unix::fs::PermissionsExt;
            hash.update(metadata.permissions().mode().to_le_bytes());
        }
        match fs::read(source.join(&path)) {
            Ok(bytes) => {
                hash.update(bytes);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                hash.update(b"<deleted>");
            }
            Err(e) => return Err(err(e)),
        }
        hash.update([0]);
    }
    Ok(hex(&hash.finalize()))
}

pub fn list(work_root: &Path) -> Result<Vec<RegisteredWorkspace>, String> {
    let mut all = vec![];
    for entry in fs::read_dir(registry(work_root)?).map_err(err)? {
        let entry = entry.map_err(err)?;
        if entry.path().extension().is_some_and(|s| s == "json") && entry.file_type().map_err(err)?.is_file() {
            let item: RegisteredWorkspace = serde_json::from_slice(&fs::read(entry.path()).map_err(err)?).map_err(err)?;
            if item.id == item.name && valid_name(&item.name) {
                all.push(item);
            }
        }
    }
    all.sort_by(|a, b| a.label.cmp(&b.label).then(a.id.cmp(&b.id)));
    Ok(all)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub fn register(work_root: &Path, selected: &Path) -> Result<RegisteredWorkspace, String> {
    let registrations = registry(work_root)?;
    let _lock = lock(&registrations.join("registry.lock"))?;
    let root = work_root.canonicalize().map_err(err)?;
    let source = selected.canonicalize().map_err(err)?;
    if source.starts_with(&root) || root.starts_with(&source) {
        return Err("Choose a project outside the application's data".into());
    }
    let top = PathBuf::from(git(&source, &["rev-parse", "--show-toplevel"])?).canonicalize().map_err(err)?;
    if !source.starts_with(&top) {
        return Err("The selected project is outside its Git repository".into());
    }
    let source_head = git(&source, &["rev-parse", "HEAD"])?;
    let source_fingerprint = fingerprint(&source)?;
    let label = source.file_name().ok_or("The project has no folder name")?.to_string_lossy().to_string();
    let hash = hex(&Sha256::digest(format!("{}\0{source_fingerprint}", source.display()).as_bytes()));
    let slug: String = label.to_ascii_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).take(24).collect();
    let name = format!("project-{slug}-{}", &hash[..24]);
    let registration_file = registrations.join(format!("{name}.json"));
    if registration_file.is_file() {
        return serde_json::from_slice(&fs::read(registration_file).map_err(err)?).map_err(err);
    }
    let repos = root.join("repos");
    private_dir(&repos)?;
    let managed = repos.join(&name);
    if managed.exists() {
        return Err("An unfinished project import exists. Select a changed project snapshot or remove the incomplete import from the application's data folder.".into());
    }
    let temp = repos.join(format!("import-{}-{}", std::process::id(), NEXT_FILE.fetch_add(1, Ordering::Relaxed)));
    let result = (|| {
        if top == source {
            git(
                &root,
                &[
                    "clone",
                    "--no-local",
                    "--no-hardlinks",
                    "--no-checkout",
                    "--",
                    source.to_str().ok_or("The selected path is not UTF-8")?,
                    temp.to_str().ok_or("The managed path is not UTF-8")?,
                ],
            )?;
            git(&temp, &["remote", "remove", "origin"])?;
            git(&temp, &["read-tree", "HEAD"])?;
        } else {
            // A parent clone would expose sibling files through its Git objects and history.
            private_dir(&temp)?;
            git(&temp, &["init", "-q", "-b", "main"])?;
        }
        let tracked = paths(&source, &["ls-files", "--cached", "-z", "--", "."])?;
        let files = paths(&source, &["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."])?;
        for path in &files {
            no_symlink(&source, path)?;
            no_symlink(&temp, path)?;
            let dest = temp.join(path);
            if excluded(path) || (!tracked.contains(path) && secretish(path)) {
                if dest.is_file() {
                    fs::remove_file(&dest).map_err(err)?;
                }
                continue;
            }
            let src = source.join(path);
            if src.is_file() {
                fs::create_dir_all(dest.parent().ok_or("The file has no parent")?).map_err(err)?;
                fs::copy(&src, &dest).map_err(err)?;
                fs::set_permissions(&dest, fs::metadata(src).map_err(err)?.permissions()).map_err(err)?;
            } else if !src.exists() && dest.is_file() {
                fs::remove_file(dest).map_err(err)?;
            } else if src.is_dir() {
                return Err(format!("Submodules are not yet supported in project snapshots: {path}"));
            }
        }
        git(&temp, &["add", "-A", "--", "."])?;
        let force: Vec<u8> = tracked.iter().filter(|path| !excluded(path) && source.join(path).is_file()).flat_map(|path| path.bytes().chain(std::iter::once(0))).collect();
        if !force.is_empty() {
            let pathspecs = temp.join(".git/alethio-source-paths");
            fs::write(&pathspecs, force).map_err(err)?;
            let staged = git(&temp, &["add", "--force", "--pathspec-file-nul", "--pathspec-from-file=.git/alethio-source-paths"]);
            let _ = fs::remove_file(pathspecs);
            staged?;
        }
        git(&temp, &["commit", "--allow-empty", "--no-verify", "--no-gpg-sign", "-m", "Selected project snapshot"])?;
        let base = git(&temp, &["rev-parse", "HEAD"])?;
        if fingerprint(&source)? != source_fingerprint {
            return Err("The source changed while importing. Select the folder again.".into());
        }
        let item = RegisteredWorkspace {
            id: name.clone(),
            name: name.clone(),
            label,
            source: source.display().to_string(),
            base,
            status: git(&source, &["status", "--short", "--branch", "--untracked-files=all", "--", "."])?,
            source_head,
            source_branch: git(&source, &["symbolic-ref", "--short", "-q", "HEAD"]).ok(),
            source_root: Some(top.display().to_string()),
            source_fingerprint,
        };
        fs::rename(&temp, &managed).map_err(err)?;
        atomic_json(&registration_file, &item)?;
        Ok(item)
    })();
    if result.is_err() && temp.exists() {
        let _ = fs::remove_dir_all(&temp);
    }
    result
}

fn session_path(work_root: &Path, session: &str) -> Result<PathBuf, String> {
    if session.len() != 26 || !session.bytes().all(|b| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&b)) {
        return Err("Invalid session ID".into());
    }
    let root = work_root.canonicalize().map_err(err)?;
    let path = root.join("worktrees").join(session);
    no_symlink(&root, &format!("worktrees/{session}"))?;
    Ok(path)
}

fn registered_session(work_root: &Path, session: &str) -> Result<(PathBuf, RegisteredWorkspace), String> {
    let path = session_path(work_root, session)?;
    let actual = PathBuf::from(git(&path, &["rev-parse", "--show-toplevel"])?).canonicalize().map_err(err)?;
    if actual != path {
        return Err("The session worktree is outside its managed directory".into());
    }
    let common = PathBuf::from(git(&path, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?).canonicalize().map_err(err)?;
    let root = work_root.canonicalize().map_err(err)?;
    for item in list(&root)? {
        let expected = root.join("repos").join(&item.name).join(".git");
        no_symlink(&root, &format!("repos/{}/.git", item.name))?;
        if expected == common {
            return Ok((path, item));
        }
    }
    Err("This session has no selected source project. Start a task after choosing a project folder.".into())
}

pub fn context(work_root: &Path, session: &str) -> Result<WorkspaceContext, String> {
    let (path, project) = registered_session(work_root, session)?;
    let working_branch = git(&path, &["symbolic-ref", "--short", "-q", "HEAD"]).ok();
    Ok(WorkspaceContext { project, working_copy: path.display().to_string(), working_branch })
}

struct IndexFile(PathBuf);
impl Drop for IndexFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn snapshot_tree(path: &Path, item: &RegisteredWorkspace, registrations: &Path) -> Result<String, String> {
    let index = IndexFile(registrations.join(format!("review-{}-{}.index", std::process::id(), NEXT_FILE.fetch_add(1, Ordering::Relaxed))));
    let run = |args: &[&str]| {
        let mut c = git_command(path, args);
        c.env("GIT_INDEX_FILE", &index.0);
        String::from_utf8(output(c)?).map(|s| s.trim_end_matches('\n').to_string()).map_err(err)
    };
    run(&["read-tree", "HEAD"])?;
    for file in paths(path, &["ls-files", "--cached", "--others", "--exclude-standard", "-z"])? {
        no_symlink(path, &file)?;
    }
    run(&["add", "-A", "--", "."])?;
    let tracked = paths(path, &["ls-files", "--cached", "-z"])?;
    let mut generated: BTreeSet<String> =
        paths(path, &["ls-files", "--cached", "--others", "--exclude-standard", "-z"])?.into_iter().filter(|p| excluded(p) || (!tracked.contains(p) && secretish(p))).collect();
    if let Ok(bytes) = fs::read(path.join(".alethio/generated.json")) {
        if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            if let Some(files) = value.get("files").and_then(serde_json::Value::as_array) {
                for f in files {
                    if let Some(name) = f.get("path").and_then(serde_json::Value::as_str) {
                        if safe_relative(name) {
                            generated.insert(name.into());
                        }
                    }
                }
            }
        }
    }
    for file in generated {
        if git(path, &["cat-file", "-e", &format!("{}:{file}", item.base)]).is_ok() {
            run(&["restore", "--source", &item.base, "--staged", "--", &file])?;
        } else {
            run(&["rm", "--cached", "--ignore-unmatch", "--", &file])?;
        }
    }
    run(&["write-tree"])
}

fn unavailable(reason: String) -> WorkspaceReview {
    WorkspaceReview { state: "unavailable".into(), source: None, branch: None, base: None, files: vec![], reason: Some(reason) }
}

fn review_inner(work_root: &Path, session: &str, path: &Path, item: &RegisteredWorkspace) -> Result<WorkspaceReview, String> {
    let registrations = registry(work_root)?;
    let tree = snapshot_tree(path, item, &registrations)?;
    let raw = output(git_command(path, &["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", &item.base, &tree, "--"]))?;
    let mut files = vec![];
    for row in raw.split(|b| *b == 0).filter(|b| !b.is_empty()) {
        let text = String::from_utf8(row.to_vec()).map_err(err)?;
        let mut parts = text.splitn(3, '\t');
        let added = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        let removed = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        let file = parts.next().ok_or("Malformed change summary")?;
        if !safe_relative(file) {
            return Err("An attempt has an unsupported file path".into());
        }
        let diff = git(path, &["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", &item.base, &tree, "--", file])?;
        let status = if diff.contains("\nnew file mode ") {
            "added"
        } else if diff.contains("\ndeleted file mode ") {
            "deleted"
        } else {
            "modified"
        };
        files.push(ReviewFile { path: file.into(), status: status.into(), added, removed, diff });
    }
    let decision_path = registrations.join(format!("decision-{session}.state"));
    let decision: Option<Decision> = fs::read(decision_path).ok().and_then(|b| serde_json::from_slice(&b).ok());
    let token = format!("{}:{tree}", item.base);
    let changed_after_decision = decision.as_ref().is_some_and(|d| d.state == "accepted" && d.base != token);
    Ok(WorkspaceReview {
        state: if changed_after_decision { "unavailable".into() } else { decision.map_or_else(|| "ready".into(), |d| d.state) },
        source: Some(item.source.clone()),
        branch: Some(git(path, &["branch", "--show-current"])?),
        base: Some(token),
        files,
        reason: changed_after_decision.then(|| "This attempt changed after it was accepted. Start a new task to review further changes.".into()),
    })
}

pub fn review(work_root: &Path, session: &str) -> Result<WorkspaceReview, String> {
    let (path, item) = match registered_session(work_root, session) {
        Ok(v) => v,
        Err(e) => return Ok(unavailable(e)),
    };
    let registrations = registry(work_root)?;
    let _lock = lock(&registrations.join("registry.lock"))?;
    review_inner(work_root, session, &path, &item)
}

fn apply_patch(source: &Path, patch: &[u8], check: bool) -> Result<(), String> {
    let top = PathBuf::from(git(source, &["rev-parse", "--show-toplevel"])?).canonicalize().map_err(err)?;
    let prefix = source.strip_prefix(&top).map_err(err)?;
    let directory = if prefix.as_os_str().is_empty() { None } else { Some(format!("--directory={}", prefix.to_str().ok_or("The project path is not UTF-8")?)) };
    let mut args = vec!["apply", "--binary", "--whitespace=nowarn"];
    if let Some(directory) = &directory {
        args.push(directory);
    }
    if check {
        args.push("--check");
    }
    args.push("-");
    let mut cmd = git_command(&top, &args);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(err)?;
    child.stdin.take().ok_or("Git did not open its input")?.write_all(patch).map_err(err)?;
    let out = child.wait_with_output().map_err(err)?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(())
}

pub fn accept(work_root: &Path, session: &str, base: &str) -> Result<WorkspaceReview, String> {
    let registrations = registry(work_root)?;
    let _lock = lock(&registrations.join("registry.lock"))?;
    let (path, item) = registered_session(work_root, session)?;
    let review = review_inner(work_root, session, &path, &item)?;
    if review.base.as_deref() != Some(base) {
        return Err("The reviewed project snapshot changed. Refresh the review.".into());
    }
    if review.state == "accepted" {
        return Ok(review);
    }
    if review.state == "dropped" {
        return Err("This attempt was dropped".into());
    }
    if review.state != "ready" {
        return Err(review.reason.unwrap_or_else(|| "This attempt is unavailable".into()));
    }
    let source = Path::new(&item.source);
    if source.canonicalize().map_err(err)? != source || fingerprint(source)? != item.source_fingerprint {
        return Err("Your project changed since this task started. No changes were applied. Start a new attempt from the current project.".into());
    }
    let patch = review.files.iter().map(|f| f.diff.as_str()).collect::<Vec<_>>().join("\n");
    if !patch.is_empty() {
        let patch = format!("{patch}\n");
        apply_patch(source, patch.as_bytes(), true)?;
        if fingerprint(source)? != item.source_fingerprint {
            return Err("Your project changed during review. No changes were applied.".into());
        }
        apply_patch(source, patch.as_bytes(), false)?;
    }
    atomic_json(&registrations.join(format!("decision-{session}.state")), &Decision { state: "accepted".into(), base: base.into() })?;
    review_inner(work_root, session, &path, &item)
}

pub fn drop_attempt(work_root: &Path, session: &str, base: &str) -> Result<WorkspaceReview, String> {
    let registrations = registry(work_root)?;
    let _lock = lock(&registrations.join("registry.lock"))?;
    let (path, item) = registered_session(work_root, session)?;
    let current = review_inner(work_root, session, &path, &item)?;
    if current.base.as_deref() != Some(base) {
        return Err("The reviewed project snapshot changed. Refresh the review.".into());
    }
    if current.state == "accepted" {
        return Err("This attempt was already accepted".into());
    }
    atomic_json(&registrations.join(format!("decision-{session}.state")), &Decision { state: "dropped".into(), base: base.into() })?;
    review_inner(work_root, session, &path, &item)
}
