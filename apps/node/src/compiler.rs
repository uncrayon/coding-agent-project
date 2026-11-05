//! The skills compiler (M2 §1.9): renders a registry snapshot into one harness's native layout
//! in the session's fresh worktree. Every generated file carries a marker, `.alethio/generated.json`
//! lists them, and a file without the marker is never overwritten.

use std::fs::OpenOptions;
use std::io::Write as _;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf};

use alethio_protocol::*;
use serde_json::json;

use crate::hub::trust::{canonical_json, sha256_hex};

/// Where each harness reads skills and instructions (M2 §1.7, as P0 settled it).
pub struct Layout {
    pub harness: &'static str,
    pub skills_dir: &'static str,
    pub instructions: &'static str,
}

pub const LAYOUTS: [Layout; 4] = [
    Layout { harness: "claude-code", skills_dir: ".claude/skills", instructions: "CLAUDE.md" },
    Layout { harness: "codex", skills_dir: ".agents/skills", instructions: "AGENTS.md" },
    Layout { harness: "dsh", skills_dir: ".agents/skills", instructions: "AGENTS.md" },
    Layout { harness: "pi", skills_dir: ".agents/skills", instructions: "AGENTS.md" },
];

pub const MANIFEST: &str = ".alethio/generated.json";
const MARKER: &str = "alethio-generated";

pub fn layout(harness: &HarnessId) -> Option<&'static Layout> {
    #[cfg(feature = "test-auto-allow")]
    if harness.as_str() == "test-panic" {
        return Some(&LAYOUTS[0]);
    }
    LAYOUTS.iter().find(|l| l.harness == harness.as_str())
}

#[derive(Debug, PartialEq)]
pub struct CompileError(pub String);

impl std::fmt::Display for CompileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

fn item_sha(item: &RegistryItem) -> String {
    sha256_hex(canonical_json(&serde_json::to_value(item).expect("json")).as_bytes())
}

/// One file to write: worktree-relative path, bytes, and the registry item it came from.
struct Planned {
    path: String,
    content: String,
    item: String,
    /// Replaced only when the existing file carries the marker.
    marked: bool,
}

fn skill_md(version: RegistryVersion, sha: &str, name: &SkillName, description: &str, body: &str) -> String {
    let desc = serde_json::to_string(description).expect("json");
    format!("---\n# {MARKER} registry={} sha256={sha}\nname: {name}\ndescription: {desc}\n---\n\n{body}\n", version.0)
}

fn plan(harness: &HarnessId, snapshot: &RegistrySnapshot, l: &Layout) -> Result<Vec<Planned>, CompileError> {
    let mut out = Vec::new();
    let mut instructions: Vec<(&str, &str, &RegistryItem)> = Vec::new();
    for item in &snapshot.items {
        match item {
            RegistryItem::Skill { name, description, body, files } => {
                let sha = item_sha(item);
                let dir = format!("{}/{name}", l.skills_dir);
                out.push(Planned { path: format!("{dir}/SKILL.md"), content: skill_md(snapshot.version, &sha, name, description, body), item: format!("skill:{name}"), marked: true });
                let mut seen = std::collections::HashSet::from(["skill.md".to_string()]);
                for f in files {
                    if let Some(why) = skill_path_problem(&f.path) {
                        return Err(CompileError(format!("skill {name} file {:?}: {why}", f.path)));
                    }
                    if !seen.insert(fold_path(&f.path)) {
                        return Err(CompileError(format!("skill {name} file {:?} collides after case folding", f.path)));
                    }
                    out.push(Planned { path: format!("{dir}/{}", f.path), content: f.content.clone(), item: format!("skill:{name}"), marked: false });
                }
            }
            RegistryItem::Instruction { name, body, harnesses } if harnesses.as_ref().is_none_or(|h| h.contains(harness)) => {
                instructions.push((name, body, item));
            }
            _ => {}
        }
    }
    if !instructions.is_empty() {
        instructions.sort_by(|a, b| a.0.cmp(b.0));
        let sha = sha256_hex(instructions.iter().map(|(_, _, i)| item_sha(i)).collect::<Vec<_>>().join(",").as_bytes());
        let mut text = format!("<!-- {MARKER} registry={} sha256={sha}; do not edit -->\n", snapshot.version.0);
        for (name, body, _) in &instructions {
            text.push_str(&format!("\n## {name}\n\n{body}\n"));
        }
        let names: Vec<&str> = instructions.iter().map(|(n, _, _)| *n).collect();
        out.push(Planned { path: l.instructions.into(), content: text, item: format!("instruction:{}", names.join("+")), marked: true });
    }
    Ok(out)
}

/// A symlink anywhere between the worktree root and `rel` (the target included).
fn symlink_in_path(root: &Path, rel: &str) -> bool {
    let mut p = root.to_path_buf();
    for c in Path::new(rel).components() {
        let Component::Normal(c) = c else { return true };
        p.push(c);
        if std::fs::symlink_metadata(&p).is_ok_and(|m| m.file_type().is_symlink()) {
            return true;
        }
    }
    false
}

fn has_marker(existing: &str) -> bool {
    existing.lines().take(2).any(|l| l.contains(MARKER))
}

enum Wrote {
    Written,
    Skipped(SkipReason),
}

fn write(root: &Path, p: &Planned) -> Result<Wrote, CompileError> {
    let io = |e: std::io::Error| CompileError(format!("{}: {e}", p.path));
    if symlink_in_path(root, &p.path) {
        return Ok(Wrote::Skipped(SkipReason::SymlinkInPath));
    }
    let target = root.join(&p.path);
    let dir = target.parent().expect("relative path has a parent");
    std::fs::create_dir_all(dir).map_err(io)?;
    if symlink_in_path(root, &p.path) {
        return Ok(Wrote::Skipped(SkipReason::SymlinkInPath));
    }
    match OpenOptions::new().write(true).create_new(true).custom_flags(libc::O_NOFOLLOW).mode(0o644).open(&target) {
        Ok(mut f) => {
            f.write_all(p.content.as_bytes()).map_err(io)?;
            return Ok(Wrote::Written);
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(io(e)),
    }
    let existing = OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&target).and_then(std::io::read_to_string).map_err(io)?;
    if existing == p.content {
        return Ok(Wrote::Written);
    }
    if !p.marked || !has_marker(&existing) {
        return Ok(Wrote::Skipped(SkipReason::ExistsNotGenerated));
    }
    let tmp: PathBuf = dir.join(format!(".alethio-tmp-{}", ulid::Ulid::generate()));
    let mut f = OpenOptions::new().write(true).create_new(true).custom_flags(libc::O_NOFOLLOW).mode(0o644).open(&tmp).map_err(io)?;
    f.write_all(p.content.as_bytes()).map_err(io)?;
    std::fs::rename(&tmp, &target).map_err(io)?;
    Ok(Wrote::Written)
}

/// Renders `snapshot` for `harness` into `worktree`. Rerunning on the same snapshot is
/// byte-identical. `Compiled.mcp` and `home_files` are filled by the supervisor.
pub fn compile(harness: &HarnessId, snapshot: &RegistrySnapshot, worktree: &Path) -> Result<Compiled, CompileError> {
    let l = layout(harness).ok_or_else(|| CompileError(format!("no layout for harness {harness}")))?;
    let mut files = Vec::new();
    let mut skipped = Vec::new();
    for p in plan(harness, snapshot, l)? {
        match write(worktree, &p)? {
            Wrote::Written => files.push(CompiledFile { path: p.path.clone(), sha256: sha256_hex(p.content.as_bytes()), item: p.item.clone() }),
            Wrote::Skipped(reason) => skipped.push(SkippedFile { path: p.path.clone(), reason }),
        }
    }
    let manifest = json!({ "registry_version": snapshot.version, "files": files.iter().map(|f| json!({"path": f.path, "sha256": f.sha256})).collect::<Vec<_>>() });
    let manifest = Planned { path: MANIFEST.into(), content: format!("{}\n", serde_json::to_string_pretty(&manifest).expect("json")), item: "manifest".into(), marked: false };
    if symlink_in_path(worktree, MANIFEST) {
        return Err(CompileError(format!("{MANIFEST}: symlink in path")));
    }
    let _ = std::fs::remove_file(worktree.join(MANIFEST));
    match write(worktree, &manifest)? {
        Wrote::Written => files.push(CompiledFile { path: MANIFEST.into(), sha256: sha256_hex(manifest.content.as_bytes()), item: "manifest".into() }),
        Wrote::Skipped(reason) => skipped.push(SkippedFile { path: MANIFEST.into(), reason }),
    }
    Ok(Compiled {
        harness: harness.clone(),
        registry_version: snapshot.version,
        registry_sha256: snapshot.sha256.clone(),
        files,
        home_files: vec![],
        skipped,
        mcp: CompiledMcp { name: "alethio".into(), transport: McpTransport::Http, tools: vec![], untrusted: vec![], dropped: vec![] },
    })
}
