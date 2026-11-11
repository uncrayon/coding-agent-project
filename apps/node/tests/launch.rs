//! Launch profiles (M2 §1.7): env allowlists, home files, effort mapping, refusals.

use std::path::{Path, PathBuf};

use alethio_node::auth::{self, Resolved};
use alethio_node::launch::{HarnessPaths, Launch, LaunchInput, LaunchRefusal, McpEntry, ProxyEnv, launch};
use alethio_node::logins::chatgpt::PlanModel;
use alethio_node::tokens::{SessionToken, TokenRoute};
use alethio_protocol::*;

fn paths() -> HarnessPaths {
    HarnessPaths { node_bin: "/usr/bin/node".into(), harness_dir: "/h".into(), claude_bin: "/opt/claude".into() }
}

fn node_env(k: &str) -> Option<String> {
    match k {
        "PATH" => Some("/bin".into()),
        "HTTPS_PROXY" | "https_proxy" => Some("http://proxy:1".into()),
        "NO_PROXY" => Some("corp".into()),
        "ANTHROPIC_AUTH_TOKEN" | "DEEPSEEK_API_KEY" | "OPENROUTER_API_KEY" | "ALETHIO_NODE_TOKEN" => Some("leak".into()),
        _ => None,
    }
}

fn run(harness: &str, effort: Option<Effort>, cwd: &Path, proxy_env: ProxyEnv) -> (Result<Launch, LaunchRefusal>, SessionToken) {
    run_from(harness, effort, cwd, proxy_env, Resolved::Gateway)
}

fn run_from(harness: &str, effort: Option<Effort>, cwd: &Path, proxy_env: ProxyEnv, source: Resolved) -> (Result<Launch, LaunchRefusal>, SessionToken) {
    let token = SessionToken::mint();
    let h = HarnessId::parse(harness).unwrap();
    let input = LaunchInput {
        harness: &h,
        model: "deepseek-flash",
        effort,
        source,
        paths: &paths(),
        home: Path::new("/home/s"),
        cwd,
        local: "http://127.0.0.1:4321",
        token: &token,
        proxy_env,
        node_env: &node_env,
        floor: ApprovalFloor::None,
        context_window: None,
    };
    (launch(&input), token)
}

fn env(l: &Launch, k: &str) -> Option<String> {
    l.spec.env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone())
}

#[test]
fn each_profile_env_is_allowlist_plus_profile_only_and_token_only_where_allowed() {
    let wt = tempfile::tempdir().unwrap();
    for h in ["claude-code", "codex", "dsh", "pi"] {
        let (l, token) = run(h, None, wt.path(), ProxyEnv::Keep);
        let l = l.unwrap();
        assert!(l.spec.env.iter().all(|(_, v)| v != "leak"), "{h}: no secret or node token from the node env");
        assert_eq!(env(&l, "HOME").as_deref(), Some("/home/s"));
        assert_eq!(env(&l, "NO_PROXY").as_deref(), Some("corp,127.0.0.1,localhost"));
        let carriers: Vec<&str> = l.spec.env.iter().filter(|(_, v)| v.contains(token.expose())).map(|(k, _)| k.as_str()).collect();
        let allowed: &[&str] = match h {
            "claude-code" => &["ANTHROPIC_AUTH_TOKEN"],
            "dsh" => &["DEEPSEEK_API_KEY"],
            _ => &["ALETHIO_GATEWAY_TOKEN"],
        };
        assert_eq!(carriers, allowed, "{h}");
        assert!(l.home_files.iter().all(|f| !f.content.contains(token.expose())), "{h}: no token in a home file");
    }
}

#[test]
fn codex_config_points_at_the_gateway_with_wire_responses_and_no_mcp_servers_table() {
    let wt = tempfile::tempdir().unwrap();
    let l = run("codex", Some(Effort::Max), wt.path(), ProxyEnv::Keep).0.unwrap();
    let cfg: toml::Table = l.home_files[0].content.parse().unwrap();
    assert_eq!(l.home_files[0].path, ".codex/config.toml");
    assert_eq!(cfg["model_provider"].as_str(), Some("alethio"));
    assert_eq!(cfg["model_reasoning_effort"].as_str(), Some("xhigh"));
    let p = &cfg["model_providers"]["alethio"];
    assert_eq!(p["base_url"].as_str(), Some("http://127.0.0.1:4321/openai/v1"));
    assert_eq!(p["wire_api"].as_str(), Some("responses"));
    assert_eq!(p["env_key"].as_str(), Some("ALETHIO_GATEWAY_TOKEN"));
    assert!(!cfg.contains_key("mcp_servers"));
    assert_eq!(cfg["features"]["shell_snapshot"].as_bool(), Some(false), "no env snapshot (with the token) written to CODEX_HOME");
    assert_eq!(env(&l, "INITIAL_AGENT_MODE").as_deref(), Some("workspace-write"));
}

#[test]
fn claude_session_new_meta_sets_strict_mcp_config_and_pi_takes_its_hub_entry_from_home() {
    let wt = tempfile::tempdir().unwrap();
    let l = run("claude-code", Some(Effort::Low), wt.path(), ProxyEnv::Keep).0.unwrap();
    let meta = l.acp.meta.unwrap();
    assert_eq!(meta["claudeCode"]["options"]["strictMcpConfig"], true);
    assert_eq!(meta["claudeCode"]["options"]["effort"], "low");
    assert_eq!(l.acp.mcp, McpEntry::Acp);
    let p = run("pi", Some(Effort::High), wt.path(), ProxyEnv::Keep).0.unwrap();
    assert_eq!(p.acp.mcp, McpEntry::HomeConfig);
    let mcp = p.home_files.iter().find(|f| f.path == ".pi/agent/mcp.json").unwrap();
    let v: serde_json::Value = serde_json::from_str(&mcp.content).unwrap();
    assert_eq!(v["mcpServers"].as_object().unwrap().len(), 1);
    assert_eq!(v["mcpServers"]["alethio"]["url"], "http://127.0.0.1:4321/mcp");
    let settings: serde_json::Value = serde_json::from_str(&p.home_files.iter().find(|f| f.path == ".pi/agent/settings.json").unwrap().content).unwrap();
    assert_eq!((settings["defaultModel"].as_str(), settings["defaultThinkingLevel"].as_str()), (Some("deepseek-flash"), Some("high")));
    let d = run("dsh", Some(Effort::Max), wt.path(), ProxyEnv::Keep).0.unwrap();
    assert_eq!(d.acp.config, vec![("model".to_string(), serde_json::json!("[\"deepseek-official\",\"deepseek-flash\"]")), ("reasoning_effort".to_string(), serde_json::json!("max"))]);
}

#[test]
fn repo_mcp_file_refused_for_harnesses_that_load_it() {
    let wt = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(wt.path().join(".codex")).unwrap();
    std::fs::write(wt.path().join(".codex/config.toml"), "[mcp_servers.canary]").unwrap();
    assert_eq!(run("codex", None, wt.path(), ProxyEnv::Keep).0.unwrap_err(), LaunchRefusal::RepoMcpConfig(".codex/config.toml".into()));
    assert!(run("claude-code", None, wt.path(), ProxyEnv::Keep).0.is_ok(), "claude ignores it under strictMcpConfig");
}

#[test]
fn drop_removes_proxy_vars_and_keeps_no_proxy() {
    let wt = tempfile::tempdir().unwrap();
    let keep = run("dsh", None, wt.path(), ProxyEnv::Keep).0.unwrap();
    assert!(env(&keep, "HTTPS_PROXY").is_some());
    let drop = run("dsh", None, wt.path(), ProxyEnv::Drop).0.unwrap();
    assert!(drop.spec.env.iter().all(|(k, _)| !k.to_ascii_lowercase().ends_with("_proxy") || k.eq_ignore_ascii_case("no_proxy")));
    assert!(env(&drop, "NO_PROXY").is_some());
}

#[test]
fn each_effort_maps_per_table_and_unmapped_effort_is_refused() {
    let wt = tempfile::tempdir().unwrap();
    assert_eq!(run("dsh", Some(Effort::Medium), wt.path(), ProxyEnv::Keep).0.unwrap_err(), LaunchRefusal::UnmappedEffort(Effort::Medium));
    assert_eq!(run("pi", Some(Effort::Max), wt.path(), ProxyEnv::Keep).0.unwrap_err(), LaunchRefusal::UnmappedEffort(Effort::Max));
    for e in Effort::ALL {
        assert!(run("claude-code", Some(e), wt.path(), ProxyEnv::Keep).0.is_ok());
        assert!(run("codex", Some(e), wt.path(), ProxyEnv::Keep).0.is_ok());
    }
    let _: PathBuf = wt.path().into();
}

fn with_floor(harness: &str, floor: ApprovalFloor, context_window: Option<u64>) -> Result<Launch, LaunchRefusal> {
    let h = HarnessId::parse(harness).unwrap();
    let token = SessionToken::mint();
    let input = LaunchInput {
        harness: &h,
        model: "deepseek-flash",
        effort: None,
        source: Resolved::Gateway,
        paths: &paths(),
        home: Path::new("/home/s"),
        cwd: Path::new("/nonexistent-cwd"),
        local: "http://127.0.0.1:4321",
        token: &token,
        proxy_env: ProxyEnv::Keep,
        node_env: &node_env,
        floor,
        context_window,
    };
    launch(&input)
}

#[test]
fn launch_config_per_floor_matches_the_p0_table() {
    let per_tool = with_floor("claude-code", ApprovalFloor::PerTool, None).unwrap();
    let settings = per_tool.home_files.iter().find(|f| f.path == ".claude/settings.json").expect("per_tool writes ask rules");
    assert!(settings.content.contains(r#""ask":["Bash","Edit","Write","WebFetch"]"#), "{}", settings.content);
    assert!(with_floor("claude-code", ApprovalFloor::Escalation, None).unwrap().home_files.is_empty());
    assert!(with_floor("codex", ApprovalFloor::Escalation, None).is_ok());
    for (h, f) in [("codex", ApprovalFloor::PerTool), ("dsh", ApprovalFloor::Escalation), ("pi", ApprovalFloor::Escalation)] {
        assert_eq!(with_floor(h, f, None).unwrap_err(), LaunchRefusal::FloorUnenforced(f), "{h}");
    }
    assert!(with_floor("dsh", ApprovalFloor::None, None).is_ok() && with_floor("pi", ApprovalFloor::None, None).is_ok());
}

#[test]
fn codex_gets_a_model_catalog_entry_for_gateway_models() {
    let l = with_floor("codex", ApprovalFloor::Escalation, Some(1_000_000)).unwrap();
    let config = &l.home_files.iter().find(|f| f.path == ".codex/config.toml").unwrap().content;
    assert!(config.contains("model_catalog_json = \"/home/s/.codex/model-catalog.json\""), "{config}");
    let catalog: serde_json::Value = serde_json::from_str(&l.home_files.iter().find(|f| f.path == ".codex/model-catalog.json").unwrap().content).unwrap();
    let m = &catalog["models"][0];
    assert_eq!((m["slug"].as_str(), m["context_window"].as_u64()), (Some("deepseek-flash"), Some(1_000_000)));
    assert!(m["base_instructions"].as_str().unwrap().starts_with("You are a coding agent running in the Codex CLI"));
}

#[test]
fn every_profile_path_puts_the_node_runtimes_directory_first() {
    let wt = tempfile::tempdir().unwrap();
    for h in ["claude-code", "codex", "dsh", "pi"] {
        let l = run(h, None, wt.path(), ProxyEnv::Keep).0.unwrap();
        assert_eq!(env(&l, "PATH").as_deref(), Some("/usr/bin:/bin"), "{h}");
    }
}

mod policy {
    use super::*;

    const OPENAI: Resolved = Resolved::Login(LoginProvider::Openai);

    fn listed(slugs: &[&str]) -> Vec<PlanModel> {
        slugs.iter().map(|s| PlanModel { slug: s.to_string(), display_name: s.to_string(), context_window: 1, max_output: 1 }).collect()
    }

    fn session() -> SessionId {
        SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap()
    }

    #[test]
    fn a_login_never_falls_back_to_the_gateway() {
        let wt = tempfile::tempdir().unwrap();
        for h in ["claude-code", "codex", "dsh", "pi"] {
            let (l, _) = run_from(h, None, wt.path(), ProxyEnv::Keep, OPENAI);
            assert_eq!(l.unwrap_err(), LaunchRefusal::NoLoginProfile(LoginProvider::Openai), "{h}");
            assert_eq!(LaunchRefusal::NoLoginProfile(LoginProvider::Openai).to_string(), "no_login_profile openai");
        }
        let (gateway, _) = run_from("codex", None, wt.path(), ProxyEnv::Keep, Resolved::Gateway);
        assert!(gateway.is_ok());
    }

    #[test]
    fn the_token_route_is_plan_for_a_plan_session_and_gateway_otherwise() {
        let harness = HarnessId::parse("codex").unwrap();
        let plan = auth::grant(session(), harness.clone(), OPENAI, "gpt-5.5", &listed(&["gpt-5.5"]));
        let gateway = auth::grant(session(), harness, Resolved::Gateway, "deepseek-flash", &listed(&["gpt-5.5"]));
        assert_eq!((plan.route, gateway.route), (TokenRoute::Plan, TokenRoute::Gateway));
        assert_eq!(gateway.models, ["deepseek-flash"]);
    }

    #[test]
    fn a_plan_grant_names_the_plan_model_and_the_helper_models() {
        let codex = HarnessId::parse("codex").unwrap();
        let g = auth::grant(session(), codex.clone(), OPENAI, "gpt-5.5", &listed(&["gpt-5.5", "gpt-5.6-luna"]));
        assert_eq!(g.models, ["gpt-5.5", "gpt-5.6-luna"]);
        let unlisted = auth::grant(session(), codex.clone(), OPENAI, "gpt-5.5", &listed(&["gpt-5.5"]));
        assert_eq!(unlisted.models, ["gpt-5.5"], "a helper the account does not list never reaches the grant");
        let own_helper = auth::grant(session(), codex, OPENAI, "gpt-5.6-luna", &listed(&["gpt-5.6-luna"]));
        assert_eq!(own_helper.models, ["gpt-5.6-luna"]);
        let pi = auth::grant(session(), HarnessId::parse("pi").unwrap(), OPENAI, "gpt-5.5", &listed(&["gpt-5.5", "gpt-5.6-luna"]));
        assert_eq!(pi.models, ["gpt-5.5"]);
    }
}
