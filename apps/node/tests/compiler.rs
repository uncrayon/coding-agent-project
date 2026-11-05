//! The skills compiler: native layouts, markers, the manifest, and the refusal rules.

use std::path::Path;

use alethio_node::compiler::{MANIFEST, compile};
use alethio_node::hub::trust::sha256_hex;
use alethio_protocol::*;
use serde_json::{Value, json};

fn snapshot(files: Value) -> RegistrySnapshot {
    serde_json::from_value(json!({"version": 4, "sha256": "abc", "items": [
        {"kind": "instruction", "name": "house-rules", "body": "Keep answers short.", "harnesses": null},
        {"kind": "instruction", "name": "codex-only", "body": "Only for codex.", "harnesses": ["codex"]},
        {"kind": "skill", "name": "stamp", "description": "Stamp a \"nonce\".", "body": "Call the ticket tool.", "files": files},
    ]}))
    .unwrap()
}

fn h(s: &str) -> HarnessId {
    HarnessId::parse(s).unwrap()
}

fn read(dir: &Path, p: &str) -> String {
    std::fs::read_to_string(dir.join(p)).unwrap()
}

#[test]
fn golden_native_paths_per_harness_with_markers_and_manifest() {
    for (harness, skills, instructions, has_codex_only) in [
        ("claude-code", ".claude/skills", "CLAUDE.md", false),
        ("codex", ".agents/skills", "AGENTS.md", true),
        ("dsh", ".agents/skills", "AGENTS.md", false),
        ("pi", ".agents/skills", "AGENTS.md", false),
    ] {
        let wt = tempfile::tempdir().unwrap();
        let c = compile(&h(harness), &snapshot(json!([{"path": "ref/notes.md", "content": "notes"}])), wt.path()).unwrap();
        let paths: Vec<&str> = c.files.iter().map(|f| f.path.as_str()).collect();
        let skill = format!("{skills}/stamp/SKILL.md");
        assert_eq!(paths, vec![skill.as_str(), &format!("{skills}/stamp/ref/notes.md"), instructions, MANIFEST], "{harness}");
        let md = read(wt.path(), &skill);
        assert!(md.starts_with("---\n# alethio-generated registry=4 sha256="), "{harness}: marker inside the frontmatter");
        assert!(md.contains("name: stamp\ndescription: \"Stamp a \\\"nonce\\\".\"\n---\n\nCall the ticket tool.\n"), "{md}");
        let ins = read(wt.path(), instructions);
        assert!(ins.starts_with("<!-- alethio-generated registry=4 sha256="), "{harness}: marker first line");
        assert!(ins.contains("## house-rules\n\nKeep answers short.\n"));
        assert_eq!(ins.contains("## codex-only"), has_codex_only, "{harness}: harness filter");
        let manifest: Value = serde_json::from_str(&read(wt.path(), MANIFEST)).unwrap();
        assert_eq!(manifest["registry_version"], 4);
        let listed: Vec<&str> = manifest["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
        assert_eq!(listed, paths[..3].to_vec(), "manifest lists exactly the written files");
        for f in &c.files {
            assert_eq!(f.sha256, sha256_hex(&std::fs::read(wt.path().join(&f.path)).unwrap()));
        }
    }
}

#[test]
fn rerun_is_byte_identical() {
    let wt = tempfile::tempdir().unwrap();
    let a = compile(&h("codex"), &snapshot(json!([])), wt.path()).unwrap();
    let before = read(wt.path(), ".agents/skills/stamp/SKILL.md");
    let b = compile(&h("codex"), &snapshot(json!([])), wt.path()).unwrap();
    assert_eq!(a, b);
    assert_eq!(before, read(wt.path(), ".agents/skills/stamp/SKILL.md"));
}

#[test]
fn user_claude_md_skipped_and_reported() {
    let wt = tempfile::tempdir().unwrap();
    std::fs::write(wt.path().join("CLAUDE.md"), "the user's own").unwrap();
    let c = compile(&h("claude-code"), &snapshot(json!([])), wt.path()).unwrap();
    assert_eq!(c.skipped, vec![SkippedFile { path: "CLAUDE.md".into(), reason: SkipReason::ExistsNotGenerated }]);
    assert_eq!(read(wt.path(), "CLAUDE.md"), "the user's own");
}

#[test]
fn symlinked_claude_dir_refused() {
    let wt = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(outside.path(), wt.path().join(".claude")).unwrap();
    let c = compile(&h("claude-code"), &snapshot(json!([])), wt.path()).unwrap();
    assert!(c.skipped.iter().any(|s| s.path == ".claude/skills/stamp/SKILL.md" && s.reason == SkipReason::SymlinkInPath));
    assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0, "nothing written through the link");
}

#[test]
fn skill_file_path_with_dotdot_backslash_nul_or_alethio_and_case_fold_collision_rejected() {
    for bad in [json!([{"path": "../x", "content": ""}]), json!([{"path": "a\\b", "content": ""}]), json!([{"path": "a\u{0}b", "content": ""}]), json!([{"path": ".alethio/generated.json", "content": ""}]), json!([{"path": "A.md", "content": ""}, {"path": "a.MD", "content": ""}])] {
        let r: Result<RegistrySnapshot, _> = serde_json::from_value(json!({"version": 1, "sha256": "", "items": [{"kind": "skill", "name": "s", "description": "", "body": "", "files": bad.clone()}]}));
        assert!(r.is_err(), "{bad} parses");
        let unchecked = RegistrySnapshot {
            version: RegistryVersion(1),
            sha256: String::new(),
            items: vec![RegistryItem::Skill { name: SkillName::parse("s").unwrap(), description: String::new(), body: String::new(), files: serde_json::from_value::<Vec<Value>>(bad.clone()).unwrap().into_iter().map(|f| SkillFile_from(&f)).collect() }],
        };
        let wt = tempfile::tempdir().unwrap();
        assert!(compile(&h("codex"), &unchecked, wt.path()).is_err(), "{bad} compiles");
    }
}

#[allow(non_snake_case)]
fn SkillFile_from(f: &Value) -> SkillFile {
    let mut file: SkillFile = serde_json::from_value(json!({"path": "ok.md", "content": ""})).unwrap();
    file.path = f["path"].as_str().unwrap().into();
    file
}
