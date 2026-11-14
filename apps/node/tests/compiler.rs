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
        let c = compile(&h(harness), &snapshot(json!([{"path": "ref/notes.md", "content": "notes"}])), wt.path(), None).unwrap();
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
    let a = compile(&h("codex"), &snapshot(json!([])), wt.path(), None).unwrap();
    let before = read(wt.path(), ".agents/skills/stamp/SKILL.md");
    let b = compile(&h("codex"), &snapshot(json!([])), wt.path(), None).unwrap();
    assert_eq!(a, b);
    assert_eq!(before, read(wt.path(), ".agents/skills/stamp/SKILL.md"));
}

#[test]
fn user_claude_md_skipped_and_reported() {
    let wt = tempfile::tempdir().unwrap();
    std::fs::write(wt.path().join("CLAUDE.md"), "the user's own").unwrap();
    let c = compile(&h("claude-code"), &snapshot(json!([])), wt.path(), None).unwrap();
    assert_eq!(c.skipped, vec![SkippedFile { path: "CLAUDE.md".into(), reason: SkipReason::ExistsNotGenerated }]);
    assert_eq!(read(wt.path(), "CLAUDE.md"), "the user's own");
}

#[test]
fn symlinked_claude_dir_refused() {
    let wt = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(outside.path(), wt.path().join(".claude")).unwrap();
    let c = compile(&h("claude-code"), &snapshot(json!([])), wt.path(), None).unwrap();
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
        assert!(compile(&h("codex"), &unchecked, wt.path(), None).is_err(), "{bad} compiles");
    }
}

#[allow(non_snake_case)]
fn SkillFile_from(f: &Value) -> SkillFile {
    let mut file: SkillFile = serde_json::from_value(json!({"path": "ok.md", "content": ""})).unwrap();
    file.path = f["path"].as_str().unwrap().into();
    file
}

fn agent(brief: Option<&str>, skills: Option<Vec<&str>>) -> AgentSetup {
    AgentSetup {
        required_api_lease: None,
        root: SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap(),
        parent: None,
        name: AgentName::parse("alpha").unwrap(),
        depth: 1,
        profile: Some(ProfileName::parse("coder-codex").unwrap()),
        role: Some("You implement one board task.".into()),
        skills: skills.map(|v| v.into_iter().map(|s| SkillName::parse(s).unwrap()).collect()),
        brief_md: brief.map(str::to_string),
        checks: vec![],
        limits: SessionLimits::default(),
        floor: ApprovalFloor::Escalation,
        deny: vec![],
        tools: vec![],
    }
}

#[test]
fn agent_setup_adds_the_primer_role_brief_and_skills_list() {
    for (harness, skills, instructions, tool) in [("claude-code", ".claude/skills", "CLAUDE.md", "mcp__alethio__agents__spawn"), ("codex", ".agents/skills", "AGENTS.md", "`agents__spawn`")] {
        let wt = tempfile::tempdir().unwrap();
        let c = compile(&h(harness), &snapshot(json!([])), wt.path(), Some(&agent(Some("# Brief for alpha\n"), None))).unwrap();
        let primer = read(wt.path(), &format!("{skills}/alethio-coordination/SKILL.md"));
        assert!(primer.contains("# alethio-generated") && primer.contains(tool), "{harness}: {primer}");
        assert_eq!(read(wt.path(), ".agent/brief.md"), "# Brief for alpha\n");
        let ins = read(wt.path(), instructions);
        assert!(ins.contains("## Role (profile coder-codex)\n\nYou implement one board task."));
        assert!(ins.contains("## Skills\n") && ins.contains("`stamp`") && ins.contains("`alethio-coordination`"), "{ins}");
        assert!(c.files.iter().any(|f| f.path == ".agent/brief.md"), "the brief is a generated file, kept out of checkpoints");
    }
}

#[test]
fn a_profile_skills_subset_compiles_only_those_and_home_layout_targets_the_session_home() {
    let wt = tempfile::tempdir().unwrap();
    compile(&h("dsh"), &snapshot(json!([])), wt.path(), Some(&agent(None, Some(vec![])))).unwrap();
    assert!(!wt.path().join(".agents/skills/stamp").exists());
    assert!(wt.path().join(".agents/skills/alethio-coordination/SKILL.md").exists());
    let home = tempfile::tempdir().unwrap();
    alethio_node::compiler::compile_home(&h("codex"), &snapshot(json!([])), home.path(), Some(&agent(Some("brief"), None))).unwrap();
    assert!(home.path().join(".codex/AGENTS.md").exists() && home.path().join(".codex/skills/alethio-coordination/SKILL.md").exists());
    assert_eq!(read(home.path(), ".agent/brief.md"), "brief");
}
