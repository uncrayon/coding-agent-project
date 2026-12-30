//! Launch profiles (M2 §1.7): env allowlists, home files, effort mapping, refusals. The
//! `lifecycle` tests run whole sessions on a login (M5.2 §1.4 to §1.9).

mod common;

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
        sandboxed: false,
        plan_models: &[],
    };
    (launch(&input), token)
}

fn env(l: &Launch, k: &str) -> Option<String> {
    l.spec.env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone())
}

#[test]
fn claude_shell_scratch_uses_the_session_temp_directory() {
    let wt = tempfile::tempdir().unwrap();
    let l = run("claude-code", None, wt.path(), ProxyEnv::Keep).0.unwrap();
    assert_eq!(env(&l, "CLAUDE_CODE_TMPDIR").as_deref(), Some("/home/s/tmp"));
    assert_eq!(env(&l, "CLAUDE_CODE_TMPDIR"), env(&l, "TMPDIR"));
    assert_eq!(env(&l, "TMPPREFIX").as_deref(), Some("/home/s/tmp/zsh"));
}

#[test]
fn each_profile_env_is_allowlist_plus_profile_only_and_token_only_where_allowed() {
    let wt = tempfile::tempdir().unwrap();
    for h in ["claude-code", "codex", "dsh", "opencode", "pi"] {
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
fn every_codex_launch_turns_off_analytics_and_the_curated_plugin_sync() {
    let wt = tempfile::tempdir().unwrap();
    for source in [Resolved::Gateway, Resolved::Login(LoginProvider::Openai)] {
        let l = run_from("codex", None, wt.path(), ProxyEnv::Keep, source).0.unwrap();
        let cfg: toml::Table = l.home_files[0].content.parse().unwrap();
        assert_eq!(cfg["analytics"].as_table().unwrap(), &toml::Table::from_iter([("enabled".to_string(), false.into())]), "{source:?}");
        assert_eq!(cfg["features"]["plugins"].as_bool(), Some(false), "{source:?}");
    }
}

#[test]
fn claude_session_new_meta_sets_strict_mcp_config_and_pi_takes_its_hub_entry_from_home() {
    let wt = tempfile::tempdir().unwrap();
    let l = run("claude-code", Some(Effort::Low), wt.path(), ProxyEnv::Keep).0.unwrap();
    let meta = l.acp.meta.unwrap();
    assert_eq!(meta["claudeCode"]["options"]["strictMcpConfig"], true);
    assert_eq!(meta["claudeCode"]["options"]["promptSuggestions"], false, "a suggestion is one more paid call nothing reads");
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
        sandboxed: false,
        plan_models: &[],
    };
    launch(&input)
}

#[test]
fn launch_config_per_floor_matches_the_p0_table() {
    let per_tool = with_floor("claude-code", ApprovalFloor::PerTool, None).unwrap();
    let settings = per_tool.home_files.iter().find(|f| f.path == ".claude/settings.json").expect("per_tool writes ask rules");
    assert!(settings.content.contains(r#""ask":["Bash","Edit","Write","WebFetch"]"#), "{}", settings.content);
    let workspace = with_floor("claude-code", ApprovalFloor::None, None).unwrap();
    let reads = workspace.home_files.iter().find(|f| f.path == ".claude/settings.json").expect("workspace launch writes narrow read rules");
    let policy: serde_json::Value = serde_json::from_str(&reads.content).unwrap();
    assert_eq!(policy, serde_json::from_str::<serde_json::Value>(include_str!("../data/claude-read-permissions.json")).unwrap());
    assert!(policy["permissions"]["allow"].as_array().unwrap().iter().all(|rule| !rule.as_str().unwrap().contains('*')));
    assert_eq!(workspace.acp.config, vec![("mode".into(), serde_json::json!("default"))]);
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
    for h in ["claude-code", "codex", "dsh", "opencode", "pi"] {
        let l = run(h, None, wt.path(), ProxyEnv::Keep).0.unwrap();
        assert_eq!(env(&l, "PATH").as_deref(), Some("/usr/bin:/bin"), "{h}");
    }
}

fn opencode_config(l: &Launch) -> serde_json::Value {
    serde_json::from_str(&l.home_files.iter().find(|f| f.path == ".config/opencode/opencode.json").expect("opencode config").content).unwrap()
}

#[test]
fn opencode_runs_as_opencode_acp_with_home_and_xdg_under_the_session_home() {
    let wt = tempfile::tempdir().unwrap();
    let l = run("opencode", None, wt.path(), ProxyEnv::Keep).0.unwrap();
    let bin = l.spec.program.display().to_string();
    assert!(bin.starts_with("/h/opencode/node_modules/opencode-") && bin.ends_with("/bin/opencode"), "the platform binary, not the postinstall wrapper: {bin}");
    assert_eq!(l.spec.args, ["acp", "--pure"]);
    for (k, v) in [("HOME", "/home/s"), ("XDG_CONFIG_HOME", "/home/s/.config"), ("XDG_DATA_HOME", "/home/s/.local/share"), ("XDG_STATE_HOME", "/home/s/.local/state"), ("XDG_CACHE_HOME", "/home/s/.cache"), ("TMPDIR", "/home/s/tmp")] {
        assert_eq!(env(&l, k).as_deref(), Some(v), "{k}");
    }
    assert_eq!(l.acp.mcp, McpEntry::Acp, "the hub comes through ACP session/new");
    assert_eq!(
        l.home_files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
        [".config/opencode/opencode.json", ".config/opencode/.gitignore", ".config/opencode/package.json", ".config/opencode/package-lock.json", ".config/opencode/node_modules/.alethio"],
        "the plugin install's own check finds node_modules and a matching lock, so it never reaches the npm registry"
    );
}

#[test]
fn the_opencode_config_enables_only_alethio_and_turns_project_config_off() {
    let wt = tempfile::tempdir().unwrap();
    let l = run("opencode", None, wt.path(), ProxyEnv::Keep).0.unwrap();
    let cfg = opencode_config(&l);
    assert_eq!(cfg["enabled_providers"], serde_json::json!(["alethio"]));
    assert_eq!(cfg["provider"].as_object().unwrap().keys().collect::<Vec<_>>(), ["alethio"]);
    let p = &cfg["provider"]["alethio"];
    assert_eq!(p["npm"], "@ai-sdk/openai");
    assert_eq!(p["options"]["baseURL"], "http://127.0.0.1:4321/openai/v1");
    assert_eq!(p["options"]["apiKey"], "{env:ALETHIO_GATEWAY_TOKEN}", "the token stays in the env, not the file");
    assert_eq!((cfg["model"].as_str(), cfg["small_model"].as_str()), (Some("alethio/deepseek-flash"), Some("alethio/deepseek-flash")), "the title helper is the session's own model");
    assert!(cfg.get("mcp").is_none(), "no MCP server but the hub, which comes over ACP");
    assert_eq!(cfg["instructions"], serde_json::json!([wt.path().join("AGENTS.md").display().to_string()]));
    assert_eq!(cfg["skills"]["paths"], serde_json::json!([wt.path().join(".agents/skills").display().to_string(), "/home/s/.config/opencode/skills"]));
    assert_eq!(env(&l, "OPENCODE_DISABLE_PROJECT_CONFIG").as_deref(), Some("1"), "the worktree's opencode.json and .opencode/ are never read");
}

#[test]
fn opencode_updates_sharing_lsp_downloads_and_the_models_fetch_are_off() {
    let wt = tempfile::tempdir().unwrap();
    let l = run("opencode", None, wt.path(), ProxyEnv::Keep).0.unwrap();
    let cfg = opencode_config(&l);
    assert_eq!((cfg["autoupdate"].as_bool(), cfg["share"].as_str(), cfg["lsp"].as_bool(), cfg["formatter"].as_bool()), (Some(false), Some("disabled"), Some(false), Some(false)));
    for k in ["OPENCODE_DISABLE_MODELS_FETCH", "OPENCODE_DISABLE_AUTOUPDATE", "OPENCODE_DISABLE_LSP_DOWNLOAD", "OPENCODE_DISABLE_DEFAULT_PLUGINS", "OPENCODE_DISABLE_CLAUDE_CODE", "OPENCODE_DISABLE_EXTERNAL_SKILLS"] {
        assert_eq!(env(&l, k).as_deref(), Some("1"), "{k}");
    }
    assert!(l.spec.args.contains(&"--pure".to_string()), "no external plugins");
}

#[test]
fn opencode_effort_reaches_the_model_options_and_each_floor_sets_its_permissions() {
    let wt = tempfile::tempdir().unwrap();
    for (e, wire) in [(Effort::Low, "low"), (Effort::Medium, "medium"), (Effort::High, "high"), (Effort::Max, "xhigh")] {
        let cfg = opencode_config(&run("opencode", Some(e), wt.path(), ProxyEnv::Keep).0.unwrap());
        let m = &cfg["provider"]["alethio"]["models"]["deepseek-flash"];
        assert_eq!(m["options"]["reasoningEffort"], wire, "{e:?}");
        assert!(m.get("reasoning").is_none(), "reasoning: true would make opencode pick its own variant");
    }
    assert!(opencode_config(&run("opencode", None, wt.path(), ProxyEnv::Keep).0.unwrap())["provider"]["alethio"]["models"]["deepseek-flash"].get("options").is_none());
    let ask = serde_json::json!({ "bash": "ask", "edit": "ask", "webfetch": "ask" });
    for f in [ApprovalFloor::PerTool, ApprovalFloor::Escalation] {
        assert_eq!(opencode_config(&with_floor("opencode", f, None).unwrap())["permission"], ask, "{f:?}");
    }
    assert!(opencode_config(&with_floor("opencode", ApprovalFloor::None, Some(64000)).unwrap()).get("permission").is_none(), "none keeps opencode's own defaults");
    assert_eq!(opencode_config(&with_floor("opencode", ApprovalFloor::None, Some(64000)).unwrap())["provider"]["alethio"]["models"]["deepseek-flash"]["limit"]["context"], 64000);
}

#[test]
fn opencode_has_no_login_profile_so_neither_chatgpt_nor_claude_plans_reach_it() {
    let wt = tempfile::tempdir().unwrap();
    let (l, _) = run_from("opencode", None, wt.path(), ProxyEnv::Keep, Resolved::Login(LoginProvider::Openai));
    assert_eq!(l.unwrap_err(), LaunchRefusal::NoLoginProfile(LoginProvider::Openai));
    assert!(auth::LOGIN_PAIRS.iter().all(|(_, h)| *h != "opencode"));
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
        let (claude, _) = run_from("claude-code", None, wt.path(), ProxyEnv::Keep, OPENAI);
        assert_eq!(claude.unwrap_err(), LaunchRefusal::NoLoginProfile(LoginProvider::Openai));
        assert_eq!(LaunchRefusal::NoLoginProfile(LoginProvider::Openai).to_string(), "no_login_profile openai");
        let provider_keys = |source| {
            let cfg = codex_config_of(&run_from("codex", None, wt.path(), ProxyEnv::Keep, source).0.unwrap());
            cfg["model_providers"]["alethio"].as_table().unwrap().keys().cloned().collect::<Vec<_>>()
        };
        assert_eq!(provider_keys(OPENAI), ["base_url", "env_key", "name", "requires_openai_auth", "supports_websockets", "wire_api"], "a login builds the plan profile");
        assert_eq!(provider_keys(Resolved::Gateway), ["base_url", "env_key", "name", "wire_api"]);
        let (dsh, _) = run_from("dsh", None, wt.path(), ProxyEnv::Keep, OPENAI);
        assert!(env(&dsh.unwrap(), "DEEPSEEK_BASE_URL").is_none());
    }

    const CLAUDE: Resolved = Resolved::Login(LoginProvider::Anthropic);

    /// A Claude-plan launch on a node whose own HOME is `/Users/me`, at `floor`.
    fn claude_plan(model: &str, floor: ApprovalFloor, wt: &Path) -> Result<Launch, LaunchRefusal> {
        let token = SessionToken::mint();
        let h = HarnessId::parse("claude-code").unwrap();
        let env_with_home = |k: &str| if k == "HOME" { Some("/Users/me".to_string()) } else { node_env(k) };
        let input = LaunchInput {
            harness: &h,
            model,
            effort: None,
            source: CLAUDE,
            paths: &paths(),
            home: Path::new("/home/s"),
            cwd: wt,
            local: "http://127.0.0.1:4321",
            token: &token,
            proxy_env: ProxyEnv::Drop,
            node_env: &env_with_home,
            floor,
            context_window: None,
            sandboxed: false,
            plan_models: &[],
        };
        launch(&input)
    }

    /// docs/CLAUDE-PLAN-LOGIN.md §7.4: the user's own `claude` with its own login, nothing of ours.
    #[test]
    fn a_claude_plan_session_runs_the_users_claude_with_no_gateway_and_no_credential() {
        let wt = tempfile::tempdir().unwrap();
        let l = claude_plan("sonnet", ApprovalFloor::None, wt.path()).unwrap();
        assert_eq!(env(&l, "HOME").as_deref(), Some("/Users/me"), "the real home, where Claude Code's own login is found");
        assert_eq!(l.spec.env.iter().filter(|(k, _)| k == "HOME").count(), 1);
        assert_eq!(env(&l, "CLAUDE_CODE_EXECUTABLE").as_deref(), Some("/opt/claude"));
        assert_eq!(env(&l, "ANTHROPIC_MODEL").as_deref(), Some("sonnet"));
        for k in ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR", "DEEPSEEK_API_KEY", "ALETHIO_NODE_TOKEN"] {
            assert!(env(&l, k).is_none(), "{k} is not set");
        }
        assert!(l.spec.env.iter().all(|(_, v)| !v.contains("alt_") && v != "leak"), "no session token and no node secret in the env");
        assert!(!l.spec.args.iter().any(|a| a == alethio_node::launch::HIDE_CLAUDE_AUTH), "the plan session is the one that may bill the plan");
        assert!(l.home_files.is_empty(), "nothing is written into the user's Claude Code settings");
        let options = &l.acp.meta.as_ref().unwrap()["claudeCode"]["options"];
        assert_eq!(options["promptSuggestions"], false);
        assert_eq!(options["settingSources"], serde_json::json!(["user"]), "the worktree's settings, which could redirect the plan's credential, are not loaded");
        assert_eq!(options["strictMcpConfig"], serde_json::json!(true));
        assert!(options["settings"]["permissions"].is_object(), "the approval rules go in inline");
        let per_tool = claude_plan("opus", ApprovalFloor::PerTool, wt.path()).unwrap();
        assert_eq!(per_tool.acp.meta.as_ref().unwrap()["claudeCode"]["options"]["settings"]["permissions"]["ask"], serde_json::json!(["Bash", "Edit", "Write", "WebFetch"]));
    }

    #[test]
    fn a_gateway_claude_code_session_refuses_to_bill_a_claude_plan() {
        let wt = tempfile::tempdir().unwrap();
        let l = run("claude-code", None, wt.path(), ProxyEnv::Keep).0.unwrap();
        assert!(l.spec.args.iter().any(|a| a == alethio_node::launch::HIDE_CLAUDE_AUTH), "{:?}", l.spec.args);
        assert_eq!(env(&l, "HOME").as_deref(), Some("/home/s"));
    }

    /// Even past `auth::check`, a profile launches only on its own provider's login.
    #[test]
    fn no_harness_but_claude_code_launches_on_the_claude_login_and_claude_code_launches_on_no_other() {
        let wt = tempfile::tempdir().unwrap();
        for harness in ["codex", "pi", "dsh"] {
            let (r, _) = run_from(harness, None, wt.path(), ProxyEnv::Keep, CLAUDE);
            assert_eq!(r.unwrap_err(), LaunchRefusal::NoLoginProfile(LoginProvider::Anthropic), "{harness}");
        }
        let (r, _) = run_from("claude-code", None, wt.path(), ProxyEnv::Keep, OPENAI);
        assert_eq!(r.unwrap_err(), LaunchRefusal::NoLoginProfile(LoginProvider::Openai));
        assert_eq!(LaunchRefusal::NoLoginProfile(LoginProvider::Anthropic).to_string(), "no_login_profile anthropic");
    }

    #[test]
    fn a_claude_plan_grant_is_hub_only() {
        let g = auth::grant(session(), HarnessId::parse("claude-code").unwrap(), CLAUDE, "sonnet", &listed(&["sonnet"]));
        assert_eq!((g.route, g.models.len()), (TokenRoute::HubOnly, 0));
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

mod lifecycle {
    #[cfg(target_os = "macos")]
    use std::sync::Arc;
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};

    use alethio_node::supervisor::Start;
    use alethio_protocol::*;

    use super::common::sandboxed::{self, Rig};

    const OPENAI: ModelSource = ModelSource::Login { provider: LoginProvider::Openai };

    fn new_session() -> SessionId {
        SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap()
    }

    fn setup(root: &SessionId, parent: Option<SessionId>) -> AgentSetup {
        AgentSetup {
            required_api_lease: None,
            root: root.clone(),
            depth: u64::from(parent.is_some()),
            parent,
            name: AgentName::parse("root").unwrap(),
            profile: None,
            role: None,
            skills: None,
            brief_md: None,
            checks: vec![],
            limits: SessionLimits::default(),
            floor: ApprovalFloor::Escalation,
            deny: vec![],
            tools: vec![],
        }
    }

    /// A session on the ChatGPT plan, run by `test-panic` (the fake agent under a shell), the one
    /// profile that launches on a login before the real plan profiles exist.
    fn plan(prompt: &str, repo: RepoRef, agent: Option<AgentSetup>) -> Start {
        Start { prompt: prompt.into(), harness: HarnessId::parse("test-panic").unwrap(), model: "gpt-5.5".into(), effort: None, repo, registry: RegistrySnapshot::empty(), agent, source: OPENAI }
    }

    /// A plan session in a tree: it runs turn after turn until a close.
    fn tree(r: &Rig, prompt: &str) -> SessionId {
        let s = new_session();
        r.sup.start(s.clone(), plan(prompt, r.scratch(), Some(setup(&s, None)))).unwrap().unwrap();
        s
    }

    fn statuses(r: &Rig, s: &SessionId) -> Vec<StatusChange> {
        r.store.events(s).unwrap().into_iter().filter_map(|e| if let EventBody::Status(st) = e.body { Some(st) } else { None }).collect()
    }

    async fn until(what: &str, ok: impl Fn() -> bool) {
        let t = Instant::now();
        while !ok() {
            assert!(t.elapsed() < Duration::from_secs(30), "timed out waiting: {what}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn until_status(r: &Rig, s: &SessionId, what: &str, ok: impl Fn(&StatusChange) -> bool) -> StatusChange {
        until(what, || statuses(r, s).iter().any(&ok)).await;
        statuses(r, s).into_iter().find(ok).unwrap()
    }

    fn has_event(r: &Rig, s: &SessionId, ty: &str) -> bool {
        r.store.events(s).unwrap().iter().any(|e| e.body.type_name() == ty)
    }

    fn idle(turn: u64) -> impl Fn(&StatusChange) -> bool {
        move |st| st.state == StatusState::Idle && st.turn == Some(turn)
    }

    fn running(turn: u64) -> impl Fn(&StatusChange) -> bool {
        move |st| st.state == StatusState::Running && st.turn == Some(turn)
    }

    fn terminal(st: &StatusChange) -> bool {
        matches!(st.state, StatusState::Done | StatusState::Failed | StatusState::Cancelled)
    }

    async fn close(r: &Rig, s: &SessionId) {
        assert_eq!(r.sup.handle_job(s.clone(), Job::Close { reason: CloseReason::Done }).await, JobResult::Ok);
        until_status(r, s, "the session ends", terminal).await;
    }

    fn wire(r: &Rig, s: &SessionId) -> String {
        std::fs::read_to_string(r.dir.join("data/wire").join(format!("{}.jsonl", Rig::ulid(s)))).unwrap()
    }

    mod launch {
        use super::*;

        #[test]
        fn a_node_restart_fails_a_live_login_session_as_m5_1_does_and_nothing_relaunches_it_on_another_source() {
            let first = tokio::runtime::Runtime::new().unwrap();
            let (dir, node, s, start, pgid) = first.block_on(async {
                let r = sandboxed::rig("lifecycle-restart", false).await;
                let s = new_session();
                let start = plan("create hello.txt", r.scratch(), None);
                r.sup.start(s.clone(), start.clone()).unwrap().unwrap();
                until("approval pending", || has_event(&r, &s, "approval_request")).await;
                assert_eq!(r.sup.login_live(LoginProvider::Openai), 1);
                let pgid = r.guard_pid(&s).await;
                (r.dir.clone(), r.node.clone(), s, start, pgid)
            });
            drop(first);
            assert!(!alethio_node::process::group_members(pgid).is_empty(), "the harness group outlives the node");

            let second = tokio::runtime::Runtime::new().unwrap();
            second.block_on(async {
                let store = alethio_node::outbox::Store::open(&dir.join("node.sqlite"), node.clone()).unwrap();
                alethio_node::supervisor::recover(&store, &dir.join("work")).unwrap();
                until("the group is reaped", || alethio_node::process::group_members(pgid).is_empty()).await;
                let r = sandboxed::rig_in(dir, node, false).await;
                let last = statuses(&r, &s).pop().unwrap();
                assert_eq!((last.state, last.detail.as_deref(), last.login), (StatusState::Failed, Some("node restarted mid-turn"), None));
                let events = r.store.events(&s).unwrap().len();
                let Start { prompt, harness, model, effort, repo, registry, agent, .. } = start;
                let job = Job::StartSession { prompt, harness, model, effort, repo, registry, agent, source: None };
                assert_eq!(r.sup.handle_job(s.clone(), job).await, JobResult::Ok);
                tokio::time::sleep(Duration::from_millis(300)).await;
                assert_eq!(r.store.events(&s).unwrap().len(), events, "a redelivered start, here on the gateway, runs nothing");
                assert_eq!((r.logins.decisions.load(Ordering::SeqCst), r.sup.login_live(LoginProvider::Openai)), (0, 0));
            });
        }

        #[cfg(target_os = "macos")]
        mod mac {
            use std::path::PathBuf;
            use std::sync::Weak;

            use alethio_node::launch::HarnessPaths;
            use alethio_node::logins::LoginSessions;
            use alethio_node::outbox::Store;
            use alethio_node::supervisor::{Config, Confine, Policy, Supervisor};
            use alethio_node::tokens::{TokenRoute, TokenState};

            use super::*;
            use crate::common::logins::{LoginsRig, next, outcome};

            /// A supervisor over the real `Logins` and broker, against the fake OAuth, with the
            /// real sandbox.
            struct Real {
                rig: LoginsRig,
                sup: Arc<Supervisor>,
                store: Arc<Store>,
                node: NodeId,
                root: PathBuf,
            }

            impl Real {
                async fn new(name: &str) -> Real {
                    let rig = LoginsRig::unattached(name).await;
                    let root = rig.data.parent().unwrap().to_path_buf();
                    let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
                    let store = Arc::new(Store::open(&rig.node_db(), node.clone()).unwrap());
                    let paths = HarnessPaths { node_bin: crate::common::node_bin(), harness_dir: crate::common::fake_harness_dir(&root), claude_bin: "/bin/false".into() };
                    let local = crate::common::local(&root, &store).await;
                    let cfg = Config { data_dir: rig.data.clone(), work_root: root.join("work"), paths, policy: Policy::AskUser, local };
                    let sup = Supervisor::new(store.clone(), cfg);
                    let sessions: Weak<dyn LoginSessions> = Arc::downgrade(&sup) as _;
                    rig.logins.attach(sessions);
                    sup.set_confine(Confine { logins: rig.logins.clone(), sandbox: Ok(rig.sandbox.clone().unwrap()), no_sandbox: false, env_capture: None });
                    Real { rig, sup, store, node, root }
                }

                /// A gateway session that waits on its approval.
                fn launch(&self) -> (SessionId, tokio::task::JoinHandle<alethio_node::supervisor::TurnReport>) {
                    let s = new_session();
                    let repo = RepoRef::NodeLocal { node: self.node.clone(), name: "scratch".into() };
                    let h = self.sup.start(s.clone(), sandboxed::start("create hello.txt", repo)).unwrap().unwrap();
                    (s, h)
                }

                async fn launched(&self, s: &SessionId) {
                    until("the harness is up", || self.store.session(s).unwrap().and_then(|r| r.adapter_pgid).is_some()).await;
                }

                async fn cancel(&self, s: &SessionId, h: tokio::task::JoinHandle<alethio_node::supervisor::TurnReport>) {
                    self.sup.handle_job(s.clone(), Job::Cancel).await;
                    h.await.unwrap();
                }
            }

            #[tokio::test(flavor = "multi_thread")]
            async fn a_launch_racing_a_sign_in_start_in_a_forced_interleaving_either_takes_the_profile_or_blocks_the_sign_in_never_neither() {
                let a = Real::new("lifecycle-race-a").await;
                let (mut steps, url) = a.rig.begin().await;
                let (s, h) = a.launch();
                a.launched(&s).await;
                let took_profile = a.sup.unsandboxed_live() == 0;
                a.rig.fake.approve(&url).await;
                let signed_in = outcome(next(&mut steps).await).is_ok();
                assert_eq!((took_profile, signed_in), (true, true), "a sign-in waiting for its browser: the launch takes the profile");
                drop(steps);
                a.cancel(&s, h).await;

                let b = Real::new("lifecycle-race-b").await;
                let gate = b.rig.logins.launch_gate().await;
                let mut attempt = std::pin::pin!(b.rig.steps());
                tokio::select! {
                    _ = &mut attempt => panic!("the sign-in passed the held gate"),
                    _ = tokio::time::sleep(Duration::from_millis(300)) => {}
                }
                let (s, h) = b.launch();
                tokio::time::sleep(Duration::from_millis(300)).await;
                drop(gate);
                let blocked = attempt.await.err();
                b.launched(&s).await;
                let took_profile = b.sup.unsandboxed_live() == 0;
                assert_eq!((took_profile, blocked), (false, Some(LoginRefusal::UnsandboxedSessionsLive)), "the sign-in's admit first at the gate: it sees the launch and is refused");
                b.cancel(&s, h).await;

                let c = Real::new("lifecycle-race-c").await;
                let gate = c.rig.logins.launch_gate().await;
                let (s, h) = c.launch();
                tokio::time::sleep(Duration::from_millis(300)).await;
                let blocked = c.rig.steps().await.err();
                drop(gate);
                c.launched(&s).await;
                let took_profile = c.sup.unsandboxed_live() == 0;
                assert_eq!((took_profile, blocked), (false, Some(LoginRefusal::UnsandboxedSessionsLive)), "the launch first at the gate: the sign-in is refused");
                c.cancel(&s, h).await;
            }

            #[tokio::test(flavor = "multi_thread")]
            async fn a_launch_whose_self_test_fails_after_it_registered_is_unregistered_and_fails_sandbox_failed() {
                let r = sandboxed::rig_with("lifecycle-selftest", true, |s| s.exec = "/nonexistent/sandbox-exec".into()).await;
                let (s, h) = r.launch(plan("create hello.txt", r.scratch(), None));
                h.await.unwrap();
                let last = r.last_status(&s);
                assert_eq!((last.state, last.login), (StatusState::Failed, Some(LoginFailure::SandboxFailed)));
                assert!(last.detail.as_deref().unwrap_or_default().starts_with("sandbox_failed"), "{:?}", last.detail);
                assert_eq!(*r.logins.checked_under_gate.lock().unwrap(), [true], "checked and registered under the gate");
                assert_eq!((r.sup.login_live(LoginProvider::Openai), r.sup.unsandboxed_live()), (0, 0), "unregistered");
                assert!(!has_event(&r, &s, "compiled"), "nothing launched");
            }

            #[tokio::test(flavor = "multi_thread")]
            async fn the_spawn_time_check_makes_no_upstream_call() {
                let real = Real::new("lifecycle-no-upstream").await;
                real.rig.sign_in().await.expect("signed in on the fake");
                let seen = real.rig.fake.all_seen().len();
                let s = new_session();
                let start = Start { harness: HarnessId::parse("codex").unwrap(), model: "gpt-unlisted".into(), ..plan("hi", RepoRef::NodeLocal { node: real.node.clone(), name: "scratch".into() }, None) };
                real.sup.start(s.clone(), start).unwrap().unwrap().await.unwrap();
                let last = real.store.events(&s).unwrap().into_iter().rev().find_map(|e| if let EventBody::Status(st) = e.body { Some(st) } else { None }).unwrap();
                assert_eq!((last.state, last.detail.as_deref()), (StatusState::Failed, Some("login_unavailable unavailable")), "signed in, but the broker's cache does not list the model");
                assert_eq!(real.rig.fake.all_seen().len(), seen, "no request reached the fake OpenAI");
            }

            #[tokio::test(flavor = "multi_thread")]
            async fn unsandboxed_live_counts_only_sessions_launched_without_the_profile() {
                let r = sandboxed::rig("lifecycle-unsandboxed", false).await;
                let (a, ha) = r.launch(sandboxed::start("create hello.txt", r.scratch()));
                r.guard_pid(&a).await;
                assert_eq!(r.sup.unsandboxed_live(), 1);
                r.logins.on.store(true, Ordering::SeqCst);
                let (b, hb) = r.launch(plan("create hello.txt", r.scratch(), None));
                r.guard_pid(&b).await;
                assert_eq!(r.sup.unsandboxed_live(), 1, "the plan session took the profile");
                *r.logins.refuse.lock().unwrap() = Some(LoginRefusal::SignedOut);
                let (c, hc) = r.launch(plan("create hello.txt", r.scratch(), None));
                hc.await.unwrap();
                assert_eq!(r.last_status(&c).detail.as_deref(), Some("login_unavailable signed_out"));
                assert_eq!(r.sup.unsandboxed_live(), 1, "a refused start is not counted");
                r.sup.handle_job(a.clone(), Job::Cancel).await;
                ha.await.unwrap();
                assert_eq!(r.sup.unsandboxed_live(), 0);
                r.sup.handle_job(b.clone(), Job::Cancel).await;
                hb.await.unwrap();
            }

            /// docs/CLAUDE-PLAN-LOGIN.md §7.4: the plan session has the real home, so a container
            /// (which would mount it) is refused even with no login putting launches under the profile.
            #[tokio::test(flavor = "multi_thread")]
            async fn a_claude_plan_session_is_refused_in_a_container_workspace() {
                let r = sandboxed::rig("lifecycle-claude-container", false).await;
                let claude = ModelSource::Login { provider: LoginProvider::Anthropic };
                let repo = RepoRef::Container { node: r.node.clone(), name: "box".into() };
                let start = Start { harness: HarnessId::parse("claude-code").unwrap(), model: "sonnet".into(), source: claude, ..plan("hi", repo, None) };
                let (s, h) = r.launch(start);
                h.await.unwrap();
                assert_eq!(r.last_status(&s).detail.as_deref(), Some("login_unavailable forbidden_by_policy"));
                assert!(!has_event(&r, &s, "compiled"), "nothing launched");
            }

            /// docs/CLAUDE-PLAN-LOGIN.md §7.7: Claude Code's own login needs the keychain the
            /// profile denies, so no Claude-plan session starts while launches take the profile.
            #[tokio::test(flavor = "multi_thread")]
            async fn a_claude_plan_session_is_refused_while_a_login_puts_launches_under_the_profile() {
                let r = sandboxed::rig("lifecycle-claude-excluded", true).await;
                let claude = ModelSource::Login { provider: LoginProvider::Anthropic };
                let start = Start { harness: HarnessId::parse("claude-code").unwrap(), model: "sonnet".into(), source: claude, ..plan("hi", r.scratch(), None) };
                let (s, h) = r.launch(start);
                h.await.unwrap();
                assert_eq!(r.last_status(&s).detail.as_deref(), Some("login_unavailable excludes_other_login"));
                assert_eq!((r.sup.login_live(LoginProvider::Anthropic), r.sup.unsandboxed_live()), (0, 0), "nothing registered");
                assert!(!has_event(&r, &s, "compiled"), "nothing launched");
            }

            #[tokio::test(flavor = "multi_thread")]
            async fn the_launch_holds_launch_gate_before_the_broker_mutex_and_runs_no_child_process_under_it() {
                use std::os::unix::fs::PermissionsExt as _;
                let real = Real::new("lifecycle-gate").await;
                real.rig.sign_in().await.expect("signed in, so every launch takes the profile");
                let (log, latch) = (real.root.join("exec.log"), real.root.join("exec.latch"));
                let exec = &real.rig.sandbox.as_ref().unwrap().exec;
                let script = format!("#!/bin/sh\necho run >> '{}'\nwhile [ ! -e '{}' ]; do sleep 0.05; done\nexec /usr/bin/sandbox-exec \"$@\"\n", log.display(), latch.display());
                std::fs::write(exec, script).unwrap();
                std::fs::set_permissions(exec, std::fs::Permissions::from_mode(0o755)).unwrap();

                let gate = real.rig.logins.launch_gate().await;
                let (s, h) = real.launch();
                tokio::time::sleep(Duration::from_millis(300)).await;
                assert!(!log.exists(), "no sandboxed child, the self-test's included, runs while the launch waits on the gate");
                assert!(real.store.session(&s).unwrap().unwrap().adapter_pgid.is_none());
                assert!(tokio::time::timeout(Duration::from_millis(200), real.rig.broker.cancel()).await.is_ok(), "the waiting launch holds no broker mutex");
                drop(gate);

                until("the self-test's first child starts", || log.exists()).await;
                assert!(tokio::time::timeout(Duration::from_millis(500), real.rig.logins.launch_gate()).await.is_ok(), "the self-test runs with the gate released");
                std::fs::write(&latch, "").unwrap();
                real.launched(&s).await;
                assert_eq!(real.sup.unsandboxed_live(), 0);
                real.cancel(&s, h).await;
            }

            #[tokio::test(flavor = "multi_thread")]
            async fn a_child_spawned_by_a_plan_session_is_launched_gateway_and_profiled() {
                let r = sandboxed::rig("lifecycle-child", true).await;
                let parent = tree(&r, "create hello.txt");
                until("the parent waits on its approval", || has_event(&r, &parent, "approval_request")).await;
                let child = new_session();
                let job = Job::StartSession {
                    prompt: "noperm child".into(),
                    harness: HarnessId::parse("claude-code").unwrap(),
                    model: "deepseek-flash".into(),
                    effort: None,
                    repo: r.scratch(),
                    registry: RegistrySnapshot::empty(),
                    agent: Some(setup(&parent, Some(parent.clone()))),
                    source: None,
                };
                assert_eq!(r.sup.handle_job(child.clone(), job).await, JobResult::Ok);
                until_status(&r, &child, "the child's first turn", idle(1)).await;
                let env = r.captured_env(&child);
                let token = env.iter().find_map(|kv| kv.strip_prefix("ANTHROPIC_AUTH_TOKEN=")).expect("the child's token");
                let Some(TokenState::Live(grant)) = r.local.tokens.lookup(token) else { panic!("a live token") };
                assert_eq!((grant.route, grant.models), (TokenRoute::Gateway, vec!["deepseek-flash".to_string()]));
                assert_eq!((r.sup.unsandboxed_live(), r.logins.decisions.load(Ordering::SeqCst)), (0, 2), "both under the profile");
                assert_eq!(r.sup.login_live(LoginProvider::Openai), 1, "only the parent is on the plan");
                close(&r, &child).await;
                until("the child's task ends", || !r.dir.join("work/homes").join(Rig::ulid(&child)).exists()).await;
                assert!(!r.dir.join("work/hub").join(Rig::ulid(&child)).exists(), "the home sweep took the hub dir with the home");
                assert!(r.dir.join("work/homes").join(Rig::ulid(&parent)).exists(), "the live parent keeps its home");
                close(&r, &parent).await;
            }
        }
    }

    mod turns {
        use super::*;

        #[tokio::test(flavor = "multi_thread")]
        async fn stop_login_sessions_fails_each_live_session_with_its_reason() {
            let r = sandboxed::rig("lifecycle-stop", false).await;
            let (a, ha) = r.launch(plan("create hello.txt", r.scratch(), None));
            until("the scratch repo exists before the other starts", || has_event(&r, &a, "approval_request")).await;
            let (b, hb) = r.launch(plan("create hello.txt", r.scratch(), None));
            let t = tree(&r, "noperm idle");
            let (g, hg) = r.launch(sandboxed::start("create hello.txt", r.scratch()));
            for s in [&b, &g] {
                until("approval pending", || has_event(&r, s, "approval_request")).await;
            }
            until_status(&r, &t, "the tree session idles", idle(1)).await;

            assert_eq!(r.sup.stop_login_sessions(LoginProvider::Openai, LoginFailure::SignedOut).await, 3);
            ha.await.unwrap();
            hb.await.unwrap();
            until_status(&r, &t, "the tree session ends", terminal).await;
            for s in [&a, &b, &t] {
                let last = statuses(&r, s).pop().unwrap();
                assert_eq!((last.state, last.login), (StatusState::Failed, Some(LoginFailure::SignedOut)), "{s}");
            }
            assert!(!statuses(&r, &g).iter().any(terminal), "the gateway session runs on");
            until("the tree session's task ends", || r.sup.login_live(LoginProvider::Openai) == 0).await;
            assert_eq!(r.sup.stop_login_sessions(LoginProvider::Openai, LoginFailure::Expired).await, 0);
            r.sup.handle_job(g.clone(), Job::Cancel).await;
            hg.await.unwrap();
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn fail_turn_ends_the_turn_once_sends_acp_cancel_and_leaves_the_session_open() {
            let r = sandboxed::rig("lifecycle-fail-turn", false).await;
            let t = tree(&r, "create hello.txt");
            until("approval pending", || has_event(&r, &t, "approval_request")).await;
            r.sup.fail_turn(&t, LoginFailure::RateLimited { until: None }).await;
            r.sup.fail_turn(&t, LoginFailure::Unavailable).await;
            let ended = until_status(&r, &t, "turn 1 ends", idle(1)).await;
            assert_eq!((ended.stop_reason.as_deref(), ended.login), (Some("cancelled"), Some(LoginFailure::RateLimited { until: None })));
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert_eq!(statuses(&r, &t).iter().filter(|st| idle(1)(st)).count(), 1, "the turn ended once");
            assert_eq!(wire(&r, &t).lines().filter(|l| l.contains(r#""method":"session/cancel""#)).count(), 1, "one ACP cancel");

            assert_eq!(r.sup.handle_job(t.clone(), Job::Prompt { text: "noperm next".into(), turn: 2 }).await, JobResult::Ok);
            let next = until_status(&r, &t, "turn 2 ends", idle(2)).await;
            assert_eq!((next.stop_reason.as_deref(), next.login), (Some("end_turn"), None));
            assert!(!statuses(&r, &t).iter().any(terminal), "the session stayed open");
            close(&r, &t).await;
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn a_harness_that_keeps_calling_after_fail_turn_gets_plan_outside_turn_after_the_grace() {
            let r = sandboxed::rig("lifecycle-keeps-calling", false).await;
            let t = tree(&r, "noperm slow");
            until_status(&r, &t, "turn 1 runs", running(1)).await;
            let failed_at = Instant::now();
            r.sup.fail_turn(&t, LoginFailure::Unavailable).await;
            until_status(&r, &t, "turn 1 ends", idle(1)).await;
            assert!(failed_at.elapsed() < Duration::from_millis(1000), "the turn ended without waiting for the harness, which answers after 1.5 s");
            assert!(r.local.tokens.turn_active(&t), "a call inside the grace is still in the turn");
            tokio::time::sleep(Duration::from_millis(2300).saturating_sub(failed_at.elapsed())).await;
            assert!(!r.local.tokens.turn_active(&t), "after the grace the gateway reads no turn, so a plan call is plan_outside_turn");
            close(&r, &t).await;
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn the_turn_flag_is_set_at_turn_start_and_cleared_after_the_grace() {
            let r = sandboxed::rig("lifecycle-flag", false).await;
            let t = tree(&r, "noperm slow");
            until_status(&r, &t, "turn 1 runs", running(1)).await;
            assert!(r.local.tokens.turn_active(&t));
            until_status(&r, &t, "turn 1 ends", idle(1)).await;
            let ended_at = Instant::now();
            assert!(r.local.tokens.turn_active(&t), "set through the grace");
            until("the flag clears", || !r.local.tokens.turn_active(&t)).await;
            let cleared = ended_at.elapsed();
            assert!(cleared >= Duration::from_millis(1800) && cleared < Duration::from_millis(3000), "cleared {cleared:?} after the turn, the grace is 2 s");
            close(&r, &t).await;
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn a_late_clear_from_the_last_turn_does_not_end_the_next_one() {
            let r = sandboxed::rig("lifecycle-late-clear", false).await;
            let t = tree(&r, "noperm first");
            until_status(&r, &t, "turn 1 ends", idle(1)).await;
            assert_eq!(r.sup.handle_job(t.clone(), Job::Prompt { text: "create hello.txt".into(), turn: 2 }).await, JobResult::Ok);
            until_status(&r, &t, "turn 2 runs", running(2)).await;
            tokio::time::sleep(Duration::from_millis(2500)).await;
            assert!(r.local.tokens.turn_active(&t), "turn 1's clear came and went; turn 2 is still running");
            r.sup.handle_job(t.clone(), Job::Cancel).await;
            until_status(&r, &t, "turn 2 ends", idle(2)).await;
            close(&r, &t).await;
        }
    }
}

fn launch_with(harness: &str, floor: ApprovalFloor, sandboxed: bool, cwd: &Path) -> Result<(Launch, SessionToken), LaunchRefusal> {
    let h = HarnessId::parse(harness).unwrap();
    let token = SessionToken::mint();
    let input = LaunchInput {
        harness: &h,
        model: "deepseek-flash",
        effort: None,
        source: Resolved::Gateway,
        paths: &paths(),
        home: Path::new("/home/s"),
        cwd,
        local: "http://127.0.0.1:4321",
        token: &token,
        proxy_env: ProxyEnv::Keep,
        node_env: &node_env,
        floor,
        context_window: Some(1_000_000),
        sandboxed,
        plan_models: &[],
    };
    launch(&input).map(|l| (l, token))
}

fn codex_config_of(l: &Launch) -> toml::Table {
    l.home_files.iter().find(|f| f.path == ".codex/config.toml").unwrap().content.parse().unwrap()
}

mod credential {
    use super::*;

    const HARNESSES: [&str; 4] = ["claude-code", "codex", "dsh", "pi"];

    #[test]
    fn no_launch_has_an_oauth_or_login_store_a_subscription_provider_entry_a_keychain_path_or_acp_authenticate() {
        let wt = tempfile::tempdir().unwrap();
        let secret_name = |k: &str| ["KEY", "TOKEN", "SECRET", "AUTH", "PASSWORD", "CREDENTIAL"].iter().any(|w| k.to_ascii_uppercase().contains(w));
        for h in HARNESSES {
            for sandboxed in [false, true] {
                let (l, token) = launch_with(h, ApprovalFloor::None, sandboxed, wt.path()).unwrap();
                let who = format!("{h} sandboxed {sandboxed}");
                for f in &l.home_files {
                    let name = Path::new(&f.path).file_name().unwrap().to_str().unwrap();
                    assert!(!["auth.json", ".credentials.json", "credentials.json", "oauth.json", "login.sqlite"].contains(&name), "{who}: login store {}", f.path);
                }
                let text: Vec<String> = l
                    .home_files
                    .iter()
                    .filter(|f| !f.path.ends_with("model-catalog.json"))
                    .map(|f| f.content.clone())
                    .chain(l.spec.env.iter().flat_map(|(k, v)| [k.clone(), v.clone()]))
                    .chain(l.spec.args.clone())
                    .chain([serde_json::to_string(&l.acp.config).unwrap(), serde_json::to_string(&l.acp.meta).unwrap()])
                    .map(|t| t.to_ascii_lowercase())
                    .collect();
                for bad in ["keychain", "authenticate", "auth.json", "openai-codex", "oauth", "subscription", "chatgpt"] {
                    assert!(text.iter().all(|t| !t.contains(bad)), "{who}: {bad}");
                }
                for (k, v) in &l.spec.env {
                    assert!(!secret_name(k) || v == token.expose(), "{who}: {k} holds something other than the session token");
                    assert!(!["OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"].contains(&k.as_str()), "{who}: {k}");
                }
                for k in ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "DSH_HOME", "DSH_AGENTS_HOME", "HOME", "TMPDIR"] {
                    if let Some(v) = env(&l, k) {
                        assert!(v.starts_with("/home/s"), "{who}: {k}={v} leaves the session home");
                    }
                }
            }
        }
    }

    #[test]
    fn no_launch_declares_a_provider_other_than_the_gateway() {
        let wt = tempfile::tempdir().unwrap();
        for sandboxed in [false, true] {
            let (codex, _) = launch_with("codex", ApprovalFloor::None, sandboxed, wt.path()).unwrap();
            let cfg = codex_config_of(&codex);
            let providers = cfg["model_providers"].as_table().unwrap();
            assert_eq!(providers.keys().collect::<Vec<_>>(), ["alethio"]);
            assert_eq!(providers["alethio"].as_table().unwrap().keys().collect::<Vec<_>>(), ["base_url", "env_key", "name", "wire_api"]);
            assert_eq!(cfg["model_provider"].as_str(), Some("alethio"));

            let (pi, _) = launch_with("pi", ApprovalFloor::None, sandboxed, wt.path()).unwrap();
            let file = |p: &str| -> serde_json::Value { serde_json::from_str(&pi.home_files.iter().find(|f| f.path == p).unwrap().content).unwrap() };
            let models = file(".pi/agent/models.json");
            assert_eq!(models["providers"].as_object().unwrap().keys().collect::<Vec<_>>(), ["alethio"]);
            assert_eq!(models["providers"]["alethio"]["apiKey"], "$ALETHIO_GATEWAY_TOKEN");
            assert_eq!(file(".pi/agent/settings.json")["defaultProvider"], "alethio");
            assert_eq!(pi.home_files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), [".pi/agent/models.json", ".pi/agent/settings.json", ".pi/agent/mcp.json"]);

            let (claude, _) = launch_with("claude-code", ApprovalFloor::PerTool, sandboxed, wt.path()).unwrap();
            assert_eq!(claude.home_files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), [".claude/settings.json"]);
        }
    }

    #[test]
    fn a_gateway_dsh_launch_keeps_its_local_anthropic_route() {
        let wt = tempfile::tempdir().unwrap();
        for sandboxed in [false, true] {
            let (l, token) = launch_with("dsh", ApprovalFloor::None, sandboxed, wt.path()).unwrap();
            assert_eq!(env(&l, "DEEPSEEK_BASE_URL").as_deref(), Some("http://127.0.0.1:4321/anthropic"));
            assert_eq!(env(&l, "DEEPSEEK_API_KEY").as_deref(), Some(token.expose()));
            assert!(l.home_files.is_empty());
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_session_profile_grants_no_path_under_the_keychains_and_denies_them() {
        use alethio_node::process::sandbox::{Network, NodeDirs, Sandbox, SandboxData, SessionRef, SessionWorkspace};

        let dir = std::fs::canonicalize(common::temp_dir("credential-keychain")).unwrap();
        let (data, work) = (dir.join("data"), dir.join("work"));
        std::fs::create_dir_all(&data).unwrap();
        let sandbox_data = SandboxData::bundled();
        let node = NodeDirs::from_env(&sandbox_data, &data, &work, &dir.join("harness"), None).unwrap();
        let sandbox = Sandbox::new(sandbox_data, node, PathBuf::from(env!("CARGO_BIN_EXE_alethio-node")));
        let session = SessionRef { ulid: ulid::Ulid::generate().to_string(), workspace: SessionWorkspace::GitWorktree { repo: "scratch".into() } };
        for network in [Network::Any, Network::LoopbackOnly] {
            let spec = sandbox.session_spec(&session, network).unwrap();
            let keychains = |paths: &[PathBuf]| paths.iter().filter(|p| p.to_string_lossy().contains("Library/Keychains")).count();
            assert_eq!([keychains(&spec.writable), keychains(&spec.home_readable), keychains(&spec.carve_outs)], [0, 0, 0], "{network:?}");
            assert!(keychains(&spec.denied_anywhere) >= 1, "{network:?}: the Keychains dir is denied wherever it is read");
        }
    }

    /// A `node` that copies everything the node writes to the harness into `log`.
    fn spying_node(dir: &Path, log: &Path) -> PathBuf {
        let spy = dir.join("spy-node");
        std::fs::write(&spy, format!("#!/bin/sh\ntee '{}' | exec '{}' \"$@\"\n", log.display(), common::node_bin().display())).unwrap();
        std::fs::set_permissions(&spy, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        spy
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_node_never_sends_acp_authenticate() {
        use alethio_node::outbox::Store;
        use alethio_node::supervisor::{Config, Policy, Supervisor};
        use std::sync::Arc;

        let dir = std::fs::canonicalize(common::temp_dir("credential-acp")).unwrap();
        let log = dir.join("to-harness.log");
        let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
        let store = Arc::new(Store::open(&dir.join("node.sqlite"), node.clone()).unwrap());
        let paths = HarnessPaths { node_bin: spying_node(&dir, &log), harness_dir: common::fake_harness_dir(&dir), claude_bin: "/bin/false".into() };
        let local = common::local(&dir, &store).await;
        let cfg = Config { data_dir: dir.join("data"), work_root: dir.join("work"), paths, policy: Policy::AskUser, local };
        let sup = Supervisor::new(store.clone(), cfg);
        let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
        let repo = RepoRef::NodeLocal { node, name: "scratch".into() };
        let start = alethio_node::supervisor::Start {
            prompt: "noperm hello".into(),
            harness: HarnessId::parse("claude-code").unwrap(),
            model: "deepseek-flash".into(),
            effort: None,
            repo,
            registry: RegistrySnapshot::empty(),
            agent: None,
            source: ModelSource::Gateway,
        };
        sup.start(session, start).unwrap().unwrap().await.unwrap();
        let mut methods: Vec<String> = std::fs::read_to_string(&log)
            .unwrap()
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .filter_map(|v| v["method"].as_str().map(str::to_string))
            .collect();
        methods.sort();
        methods.dedup();
        assert!(methods.contains(&"initialize".to_string()) && methods.contains(&"session/new".to_string()) && methods.contains(&"session/prompt".to_string()), "{methods:?}");
        assert!(!methods.iter().any(|m| m.contains("authenticate")), "{methods:?}");
    }
}

mod codex_sandbox {
    use super::*;

    #[test]
    fn codexs_sandbox_mode_under_the_profile_follows_row_6a() {
        let wt = tempfile::tempdir().unwrap();
        let got = |sandboxed| {
            let (l, _) = launch_with("codex", ApprovalFloor::None, sandboxed, wt.path()).unwrap();
            let c = codex_config_of(&l);
            (c["sandbox_mode"].as_str().unwrap().to_string(), c["approval_policy"].as_str().unwrap().to_string(), env(&l, "INITIAL_AGENT_MODE").unwrap())
        };
        assert_eq!(got(false), ("workspace-write".into(), "on-request".into(), "workspace-write".into()));
        assert_eq!(got(true), ("danger-full-access".into(), "never".into(), "agent-full-access".into()));
        for h in ["claude-code", "pi"] {
            let shape = |sandboxed| {
                let (l, token) = launch_with(h, ApprovalFloor::None, sandboxed, wt.path()).unwrap();
                let env: Vec<_> = l.spec.env.iter().map(|(k, v)| (k.clone(), v.replace(token.expose(), "<token>"))).collect();
                (env, l.home_files, l.acp)
            };
            assert_eq!(shape(false), shape(true), "{h}: the profile changes only Codex's and dsh's launches");
        }
    }

    /// dsh 0.2.1-rc.5 confines each shell call with its own Seatbelt profile, which cannot nest
    /// under the node's, and then refuses to run the command at all.
    #[test]
    fn dsh_runs_its_shell_calls_unconfined_by_its_own_sandbox_only_under_the_profile() {
        let wt = tempfile::tempdir().unwrap();
        let mode = |sandboxed| env(&launch_with("dsh", ApprovalFloor::None, sandboxed, wt.path()).unwrap().0, "DSH_PERMISSION_MODE");
        assert_eq!((mode(false), mode(true)), (None, Some("danger-full-access".into())));
    }

    #[test]
    fn the_floor_mapping_holds_under_the_chosen_codex_sandbox_mode() {
        let wt = tempfile::tempdir().unwrap();
        for sandboxed in [false, true] {
            for (floor, want) in [(ApprovalFloor::None, Ok(())), (ApprovalFloor::Escalation, Ok(())), (ApprovalFloor::PerTool, Err("floor_unenforceable per_tool".to_string()))] {
                let got = launch_with("codex", floor, sandboxed, wt.path()).map(|_| ()).map_err(|e| e.to_string());
                assert_eq!(got, want, "floor {floor:?} sandboxed {sandboxed}");
            }
        }
    }

    /// The pinned Codex adapter under the real profile, against a scripted model upstream behind
    /// the real gateway: what a Codex tree can do when it runs `danger-full-access` (row 6a).
    #[cfg(target_os = "macos")]
    mod tree {
        use std::collections::BTreeMap;
        use std::sync::Arc;
        use std::time::Duration;

        use alethio_node::gateway::{Gateway, GatewayProfile, KeyHeader, ModelRoute, ProviderAuth, ProviderRoute, pricing::PriceTable};
        use alethio_node::outbox::Store;
        use alethio_node::process::sandbox::{NodeDirs, Sandbox, SandboxData};
        use alethio_node::supervisor::{Config, Confine, Local, Policy, Start, Supervisor};
        use alethio_node::{hub, local_http, secrets, tokens::Tokens};
        use serde_json::{Value, json};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        use super::*;
        use crate::common::seams::LoginsOn;

        const HARNESS_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/harness");

        fn sse(out: &mut String, ev: Value) {
            out.push_str(&format!("event: {}\ndata: {ev}\n\n", ev["type"].as_str().unwrap()));
        }

        fn answer(call: Option<(&str, Value)>) -> String {
            let mut out = String::new();
            let base = json!({ "id": "resp_1", "object": "response", "model": "deepseek-flash", "status": "in_progress", "output": [] });
            sse(&mut out, json!({ "type": "response.created", "sequence_number": 0, "response": base }));
            let item = match call {
                Some((name, args)) => {
                    let args = args.to_string();
                    let item = json!({ "id": "fc_1", "type": "function_call", "status": "completed", "call_id": "call_1", "name": name, "arguments": args });
                    sse(&mut out, json!({ "type": "response.output_item.added", "sequence_number": 1, "output_index": 0, "item": { "id": "fc_1", "type": "function_call", "status": "in_progress", "call_id": "call_1", "name": name, "arguments": "" } }));
                    sse(&mut out, json!({ "type": "response.function_call_arguments.done", "sequence_number": 2, "item_id": "fc_1", "output_index": 0, "arguments": args }));
                    sse(&mut out, json!({ "type": "response.output_item.done", "sequence_number": 3, "output_index": 0, "item": item }));
                    item
                }
                None => {
                    let item = json!({ "id": "msg_1", "type": "message", "status": "completed", "role": "assistant", "content": [{ "type": "output_text", "text": "done", "annotations": [] }] });
                    sse(&mut out, json!({ "type": "response.output_item.added", "sequence_number": 1, "output_index": 0, "item": { "id": "msg_1", "type": "message", "status": "in_progress", "role": "assistant", "content": [] } }));
                    sse(&mut out, json!({ "type": "response.output_text.delta", "sequence_number": 2, "item_id": "msg_1", "output_index": 0, "content_index": 0, "delta": "done" }));
                    sse(&mut out, json!({ "type": "response.output_item.done", "sequence_number": 3, "output_index": 0, "item": item }));
                    item
                }
            };
            let usage = json!({ "input_tokens": 100, "input_tokens_details": { "cached_tokens": 0 }, "output_tokens": 10, "output_tokens_details": { "reasoning_tokens": 0 }, "total_tokens": 110 });
            sse(&mut out, json!({ "type": "response.completed", "sequence_number": 4, "response": { "id": "resp_1", "object": "response", "model": "deepseek-flash", "status": "completed", "output": [item], "usage": usage } }));
            out
        }

        /// A model upstream that has the session's `exec_command` tool run `commands` (with or without asking for escalation) one per request, then says "done".
        async fn upstream(commands: Vec<(String, bool)>) -> String {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", l.local_addr().unwrap());
            tokio::spawn(async move {
                loop {
                    let (mut sock, _) = l.accept().await.unwrap();
                    let commands = commands.clone();
                    tokio::spawn(async move {
                        let mut buf = Vec::new();
                        let mut chunk = [0u8; 65536];
                        let (head, start) = loop {
                            let n = sock.read(&mut chunk).await.unwrap();
                            buf.extend_from_slice(&chunk[..n]);
                            if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                break (String::from_utf8_lossy(&buf[..i]).to_string(), i + 4);
                            }
                        };
                        let len: usize = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
                        while buf.len() < start + len {
                            let n = sock.read(&mut chunk).await.unwrap();
                            buf.extend_from_slice(&chunk[..n]);
                        }
                        let body: Value = serde_json::from_slice(&buf[start..start + len]).unwrap();
                        let ran = body["input"].as_array().into_iter().flatten().filter(|i| i["type"] == "function_call_output").count();
                        let shell = body["tools"].as_array().into_iter().flatten().find(|t| t["type"] == "function" && t["name"] == "exec_command");
                        let call = match (commands.get(ran), shell) {
                            (Some((cmd, escalate)), Some(_)) => {
                                let permissions = if *escalate { "require_escalated" } else { "use_default" };
                                Some(("exec_command", json!({ "cmd": cmd, "login": false, "yield_time_ms": 20000, "sandbox_permissions": permissions, "justification": "needed" })))
                            }
                            _ => None,
                        };
                        let sse = answer(call);
                        let resp = format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{sse}", sse.len());
                        let _ = sock.write_all(resp.as_bytes()).await;
                    });
                }
            });
            url
        }

        async fn local(dir: &Path, store: &Arc<Store>, up: String) -> Local {
            let db = dir.join("node.sqlite");
            secrets::set(&db, "provider/deepseek", "sk-test-key").unwrap();
            let (providers, mcp) = secrets::open(&db).unwrap();
            let deepseek = ProviderId::parse("deepseek").unwrap();
            let profile = GatewayProfile {
                providers: vec![ProviderRoute { id: deepseek.clone(), base: BTreeMap::from([(Wire::OpenaiResponses, up)]), auth: ProviderAuth::Key(KeyHeader::Bearer) }],
                models: vec![ModelRoute { id: "deepseek-flash".into(), provider: deepseek, upstream_model: "deepseek-flash".into(), display_name: None, price_id: None, context_window: Some(1_000_000), max_output_tokens: None }],
                helper_models: vec![],
            };
            let tokens = Arc::new(Tokens::default());
            let gateway = Gateway::new(store.clone(), profile, PriceTable::bundled(), providers, None, tokens.clone());
            let hub = hub::Hub::new(store.clone(), mcp, hub::trust::TrustTable::new(&db));
            let server = local_http::bind(0, tokens.clone(), gateway.clone(), hub.clone(), None).await.unwrap();
            Local { tokens, gateway, hub, url: format!("http://{}", server.addr), proxy_env: ProxyEnv::Drop }
        }

        struct Ran {
            worktree: PathBuf,
            store: Arc<Store>,
            session: SessionId,
        }

        impl Ran {
            fn worktree_file(&self, name: &str) -> String {
                std::fs::read_to_string(self.worktree.join(name)).unwrap_or_default()
            }

            fn approvals(&self) -> usize {
                self.store.events(&self.session).unwrap().iter().filter(|e| e.body.type_name() == "approval_request").count()
            }
        }

        /// One Codex session under the real profile whose model has the shell run `commands` in turn.
        async fn run(name: &str, commands: Vec<(String, bool)>) -> Ran {
            let entry = PathBuf::from(HARNESS_DIR).join("codex/node_modules/@agentclientprotocol/codex-acp/dist/index.js");
            assert!(entry.is_file(), "{} is missing: run pnpm install", entry.display());
            let dir = std::fs::canonicalize(common::temp_dir(name)).unwrap();
            let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
            let store = Arc::new(Store::open(&dir.join("node.sqlite"), node.clone()).unwrap());
            let paths = HarnessPaths { node_bin: common::node_bin(), harness_dir: HARNESS_DIR.into(), claude_bin: "/bin/false".into() };
            let local = local(&dir, &store, upstream(commands).await).await;
            let (data, work) = (dir.join("data"), dir.join("work"));
            std::fs::create_dir_all(&data).unwrap();
            let sandbox_data = SandboxData::bundled();
            let node_dirs = NodeDirs::from_env(&sandbox_data, &data, &work, &paths.harness_dir, None).unwrap();
            let sandbox = Arc::new(Sandbox::new(sandbox_data, node_dirs, PathBuf::from(env!("CARGO_BIN_EXE_alethio-node"))));
            let cfg = Config { data_dir: data, work_root: work, paths, policy: Policy::AskUser, local };
            let sup = Supervisor::new(store.clone(), cfg);
            sup.set_confine(Confine { logins: LoginsOn::new(true), sandbox: Ok(sandbox), no_sandbox: false, env_capture: None });

            let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
            let repo = RepoRef::NodeLocal { node, name: "scratch".into() };
            let start = Start {
                prompt: "run the commands".into(),
                harness: HarnessId::parse("codex").unwrap(),
                model: "deepseek-flash".into(),
                effort: None,
                repo,
                registry: RegistrySnapshot::empty(),
                agent: None,
                source: ModelSource::Gateway,
            };
            let handle = sup.start(session.clone(), start).unwrap().unwrap();
            let report = tokio::time::timeout(Duration::from_secs(120), handle).await.expect("the session ends").unwrap();
            let last = store.events(&session).unwrap().into_iter().rev().find_map(|e| if let EventBody::Status(s) = e.body { Some(s) } else { None }).unwrap();
            assert_eq!(last.state, StatusState::Done, "{last:?}: {:?}", store.events(&session).unwrap().into_iter().filter_map(|e| if let EventBody::Error(x) = e.body { Some(x.message) } else { None }).collect::<Vec<_>>());
            Ran { worktree: report.worktree, store, session }
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn a_codex_tree_under_danger_full_access_reaches_only_loopback() {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let script = format!("nc -z -w 2 127.0.0.1 {port} > net.txt 2>&1; echo \"loopback=$?\" >> net.txt; nc -v -z -G 1 192.0.2.1 443 >> net.txt 2>&1; echo \"other=$?\" >> net.txt");
            let ran = run("codex-sandbox-net", vec![(script, false)]).await;
            let net = ran.worktree_file("net.txt");
            assert!(net.contains("loopback=0"), "{net}");
            assert!(net.contains("Operation not permitted") && net.contains("other=1"), "{net}");
            drop(listener);
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn under_danger_full_access_a_write_outside_the_worktree_asks_no_approval_and_the_profile_denies_it() {
            let outside = common::temp_dir("codex-sandbox-outside");
            let target = std::fs::canonicalize(&outside).unwrap().join("escaped.txt");
            let script = format!("echo inside > inside.txt; {{ echo escaped > '{}'; }} 2> err.txt; echo \"exit=$?\" > result.txt", target.display());
            let ran = run("codex-sandbox-write", vec![(script, false)]).await;
            assert_eq!(ran.worktree_file("inside.txt"), "inside\n", "a write in the worktree works");
            assert_eq!(ran.worktree_file("result.txt"), "exit=1\n");
            assert!(ran.worktree_file("err.txt").to_ascii_lowercase().contains("operation not permitted"), "{}", ran.worktree_file("err.txt"));
            assert!(!target.exists(), "the profile let the write through");
            assert_eq!(ran.approvals(), 0, "Codex asked for no approval");
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn a_command_that_asks_for_escalation_under_danger_full_access_is_refused_by_codex_without_a_prompt() {
            let outside = common::temp_dir("codex-sandbox-escalated");
            let target = std::fs::canonicalize(&outside).unwrap().join("escaped.txt");
            let script = format!("{{ echo escaped > '{}'; }} 2> err.txt; echo \"exit=$?\" > result.txt", target.display());
            let ran = run("codex-sandbox-escalated", vec![(script, true)]).await;
            assert_eq!(ran.worktree_file("result.txt"), "", "Codex ran the command");
            assert!(!target.exists());
            assert_eq!(ran.approvals(), 0);
        }
    }
}

mod plan {
    use super::*;
    use serde_json::{Value, json};

    const OPENAI: Resolved = Resolved::Login(LoginProvider::Openai);
    const HARNESS_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/harness");

    fn listed(slugs: &[&str]) -> Vec<PlanModel> {
        slugs.iter().map(|s| PlanModel { slug: s.to_string(), display_name: format!("{s} name"), context_window: 200_000, max_output: 64_000 }).collect()
    }

    /// The plan models a session's grant names, as the supervisor hands them to the launch.
    fn granted(harness: &HarnessId, model: &str, listed: &[PlanModel]) -> Vec<PlanModel> {
        let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
        let grant = auth::grant(session, harness.clone(), OPENAI, model, listed);
        grant.models.iter().filter_map(|g| listed.iter().find(|m| m.slug == *g).cloned()).collect()
    }

    struct Planned {
        launch: Result<Launch, LaunchRefusal>,
        token: SessionToken,
    }

    struct At<'a> {
        paths: HarnessPaths,
        home: &'a Path,
        local: &'a str,
    }

    fn here() -> At<'static> {
        At { paths: paths(), home: Path::new("/home/s"), local: "http://127.0.0.1:4321" }
    }

    fn plan_launch(harness: &str, model: &str, effort: Option<Effort>, account: &[&str], source: Resolved, at: &At) -> Planned {
        let token = SessionToken::mint();
        let h = HarnessId::parse(harness).unwrap();
        let account = listed(account);
        let plan_models = if source == OPENAI { granted(&h, model, &account) } else { vec![] };
        let input = LaunchInput {
            harness: &h,
            model,
            effort,
            source,
            paths: &at.paths,
            home: at.home,
            cwd: Path::new("/nonexistent-cwd"),
            local: at.local,
            token: &token,
            proxy_env: ProxyEnv::Keep,
            node_env: &node_env,
            floor: ApprovalFloor::None,
            context_window: None,
            sandboxed: true,
            plan_models: &plan_models,
        };
        Planned { launch: launch(&input), token }
    }

    fn on_plan(harness: &str, model: &str, effort: Option<Effort>, account: &[&str]) -> (Launch, SessionToken) {
        let p = plan_launch(harness, model, effort, account, OPENAI, &here());
        (p.launch.unwrap(), p.token)
    }

    fn file<'a>(l: &'a Launch, path: &str) -> &'a str {
        &l.home_files.iter().find(|f| f.path == path).unwrap_or_else(|| panic!("no {path}")).content
    }

    fn json_file(l: &Launch, path: &str) -> Value {
        serde_json::from_str(file(l, path)).unwrap()
    }

    fn env_keys(l: &Launch) -> Vec<&str> {
        let mut keys: Vec<&str> = l.spec.env.iter().map(|(k, _)| k.as_str()).collect();
        keys.sort();
        keys
    }

    const ACCOUNT: [&str; 4] = ["gpt-5.5", "gpt-5.6-luna", "gpt-6-astra", "gpt-5.5-pro"];

    #[test]
    fn each_sources_env_is_the_allowlist_plus_its_profile_only() {
        let base = ["HOME", "HTTPS_PROXY", "NO_PROXY", "PATH", "TMPDIR", "TMPPREFIX", "https_proxy", "no_proxy"];
        let expected: [(&str, &str, Resolved, &[&str]); 7] = [
            ("codex", "gpt-5.5", Resolved::Gateway, &["ALETHIO_GATEWAY_TOKEN", "CODEX_HOME", "INITIAL_AGENT_MODE", "NO_BROWSER"]),
            ("codex", "gpt-5.5", OPENAI, &["ALETHIO_GATEWAY_TOKEN", "CODEX_HOME", "INITIAL_AGENT_MODE", "NO_BROWSER"]),
            ("pi", "gpt-5.5", Resolved::Gateway, &["ALETHIO_GATEWAY_TOKEN", "PI_ACP_PI_COMMAND"]),
            ("pi", "gpt-5.5", OPENAI, &["ALETHIO_GATEWAY_TOKEN", "PI_ACP_PI_COMMAND"]),
            ("dsh", "deepseek-flash", Resolved::Gateway, &["DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "DSH_AGENTS_HOME", "DSH_HOME", "DSH_PERMISSION_MODE", "DSH_TELEMETRY_DISABLED"]),
            ("dsh", "openrouter/deepseek-v4.1-flash", Resolved::Gateway, &["ALETHIO_GATEWAY_TOKEN", "DSH_AGENTS_HOME", "DSH_HOME", "DSH_PERMISSION_MODE", "DSH_TELEMETRY_DISABLED"]),
            ("dsh", "gpt-5.5", OPENAI, &["ALETHIO_GATEWAY_TOKEN", "DSH_AGENTS_HOME", "DSH_HOME", "DSH_PERMISSION_MODE", "DSH_TELEMETRY_DISABLED"]),
        ];
        for (h, model, source, profile) in expected {
            let l = plan_launch(h, model, None, &ACCOUNT, source, &here()).launch.unwrap();
            let mut want: Vec<&str> = base.iter().chain(profile).copied().collect();
            want.sort();
            assert_eq!(env_keys(&l), want, "{h} {source:?}");
            assert!(l.spec.env.iter().all(|(_, v)| v != "leak"), "{h} {source:?}: nothing from the node's secrets");
        }
    }

    #[test]
    fn a_plan_launch_for_codex_pi_and_dsh_points_at_the_gateway_with_the_session_token_and_the_real_slug() {
        let (codex, token) = on_plan("codex", "gpt-6-astra", None, &ACCOUNT);
        let cfg: toml::Table = file(&codex, ".codex/config.toml").parse().unwrap();
        assert_eq!((cfg["model"].as_str(), cfg["model_provider"].as_str()), (Some("gpt-6-astra"), Some("alethio")));
        let p = &cfg["model_providers"]["alethio"];
        assert_eq!((p["base_url"].as_str(), p["env_key"].as_str(), p["wire_api"].as_str()), (Some("http://127.0.0.1:4321/openai/v1"), Some("ALETHIO_GATEWAY_TOKEN"), Some("responses")));
        assert_eq!(env(&codex, "ALETHIO_GATEWAY_TOKEN").as_deref(), Some(token.expose()));

        let (pi, token) = on_plan("pi", "gpt-6-astra", Some(Effort::Low), &ACCOUNT);
        let models = json_file(&pi, ".pi/agent/models.json");
        let alethio = &models["providers"]["alethio"];
        assert_eq!((alethio["baseUrl"].as_str(), alethio["api"].as_str(), alethio["apiKey"].as_str()), (Some("http://127.0.0.1:4321/openai/v1"), Some("openai-responses"), Some("$ALETHIO_GATEWAY_TOKEN")));
        assert_eq!(
            alethio["models"],
            json!([{
                "id": "gpt-6-astra", "name": "gpt-6-astra name", "reasoning": true, "contextWindow": 200_000, "maxTokens": 64_000,
                "thinkingLevelMap": { "off": null, "minimal": null, "low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh", "max": "max" },
                "compat": { "supportsAdditionalTools": true, "supportsMidConvoSystemMessages": true },
            }])
        );
        let settings = json_file(&pi, ".pi/agent/settings.json");
        assert_eq!((settings["defaultProvider"].as_str(), settings["defaultModel"].as_str(), settings["defaultThinkingLevel"].as_str()), (Some("alethio"), Some("gpt-6-astra"), Some("low")));
        assert_eq!(env(&pi, "ALETHIO_GATEWAY_TOKEN").as_deref(), Some(token.expose()));

        let (dsh, token) = on_plan("dsh", "gpt-5.5", Some(Effort::High), &ACCOUNT);
        let patch = json_file(&dsh, ".dsh/cordis.patch.yml");
        assert_eq!(
            patch,
            json!([{ "id": "llm-pi-ai", "config": { "providers": { "alethio-chatgpt": {
                "apiKeyEnv": "ALETHIO_GATEWAY_TOKEN", "api": "openai-responses", "baseURL": "http://127.0.0.1:4321/openai/v1",
                "models": [{ "id": "gpt-5.5", "name": "gpt-5.5 name", "contextWindow": 200_000,
                    "reasoningEfforts": { "off": "none", "low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh" } }],
            } } } }])
        );
        assert_eq!(dsh.acp.config, vec![("model".to_string(), json!("[\"alethio-chatgpt\",\"gpt-5.5\"]")), ("reasoning_effort".to_string(), json!("high"))]);
        assert_eq!(env(&dsh, "ALETHIO_GATEWAY_TOKEN").as_deref(), Some(token.expose()));
    }

    #[test]
    fn no_plan_home_holds_auth_json_or_a_token() {
        for h in ["codex", "pi", "dsh"] {
            for model in ACCOUNT {
                let (l, token) = on_plan(h, model, None, &ACCOUNT);
                for f in &l.home_files {
                    let name = Path::new(&f.path).file_name().unwrap().to_str().unwrap();
                    assert!(!["auth.json", "oauth.json", ".credentials.json", "credentials.json"].contains(&name), "{h} {model}: {}", f.path);
                    assert!(!f.content.contains(token.expose()), "{h} {model}: the token in {}", f.path);
                    let lower = f.content.to_ascii_lowercase();
                    for bad in ["openai-codex", "oauth", "anthropic", "\"openai\"", "chatgpt.com"] {
                        assert!(!lower.contains(bad), "{h} {model}: {bad} in {}", f.path);
                    }
                }
                let carriers: Vec<&str> = l.spec.env.iter().filter(|(_, v)| v.contains(token.expose())).map(|(k, _)| k.as_str()).collect();
                assert_eq!(carriers, ["ALETHIO_GATEWAY_TOKEN"], "{h} {model}");
                assert!(l.spec.args.iter().all(|a| !a.contains(token.expose())), "{h} {model}: the token in argv");
            }
        }
    }

    #[test]
    fn dsh_on_the_plan_has_no_deepseek_variables() {
        let (l, _) = on_plan("dsh", "gpt-5.5", Some(Effort::Low), &ACCOUNT);
        let deepseek: Vec<&str> = l.spec.env.iter().map(|(k, _)| k.as_str()).filter(|k| k.contains("DEEPSEEK")).collect();
        assert_eq!(deepseek, Vec::<&str>::new());
        assert!(!serde_json::to_string(&l.acp.config).unwrap().contains("deepseek"));
        assert_eq!(l.home_files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), [".dsh/cordis.patch.yml"]);
        assert_eq!(env(&l, "DSH_PERMISSION_MODE").as_deref(), Some("danger-full-access"), "a plan session always runs under the profile");
    }

    #[test]
    fn codex_gets_supports_websockets_false_and_requires_openai_auth_false() {
        let (l, _) = on_plan("codex", "gpt-5.5", Some(Effort::Max), &ACCOUNT);
        let cfg: toml::Table = file(&l, ".codex/config.toml").parse().unwrap();
        let p = &cfg["model_providers"]["alethio"];
        assert_eq!((p["supports_websockets"].as_bool(), p["requires_openai_auth"].as_bool()), (Some(false), Some(false)));
        assert_eq!(cfg["model_reasoning_effort"].as_str(), Some("xhigh"));
        assert_eq!(env(&l, "INITIAL_AGENT_MODE").as_deref(), Some("agent-full-access"));
        assert!(l.spec.env.iter().all(|(k, _)| !["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"].contains(&k.as_str())));
    }

    #[test]
    fn a_codex_catalog_entry_is_written_only_for_a_granted_slug_codex_does_not_bundle() {
        for model in ["gpt-5.5", "gpt-6-astra"] {
            let (l, _) = on_plan("codex", model, None, &ACCOUNT);
            assert_eq!(l.home_files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), [".codex/config.toml"], "{model} is bundled, and so is the helper");
            let cfg: toml::Table = file(&l, ".codex/config.toml").parse().unwrap();
            assert!(!cfg.contains_key("model_catalog_json"), "{model}");
        }
        let (l, _) = on_plan("codex", "gpt-5.5-pro", None, &ACCOUNT);
        let cfg: toml::Table = file(&l, ".codex/config.toml").parse().unwrap();
        assert_eq!(cfg["model_catalog_json"].as_str(), Some("/home/s/.codex/model-catalog.json"));
        let catalog = json_file(&l, ".codex/model-catalog.json");
        let entries = catalog["models"].as_array().unwrap();
        assert_eq!(entries.len(), 1, "the bundled helper gpt-5.6-luna gets no entry");
        let m = &entries[0];
        assert_eq!((m["slug"].as_str(), m["display_name"].as_str(), m["context_window"].as_u64()), (Some("gpt-5.5-pro"), Some("gpt-5.5-pro name"), Some(200_000)));
        let levels: Vec<&str> = m["supported_reasoning_levels"].as_array().unwrap().iter().map(|e| e["effort"].as_str().unwrap()).collect();
        assert_eq!(levels, ["medium", "high", "xhigh"]);
        assert!(m["base_instructions"].as_str().unwrap().starts_with("You are a coding agent running in the Codex CLI"));

        let (l, _) = on_plan("codex", "gpt-5.6-cyber", None, &["gpt-5.6-cyber"]);
        assert_eq!(json_file(&l, ".codex/model-catalog.json")["models"][0]["slug"], "gpt-5.6-cyber", "a helper the account does not list changes nothing");
    }

    #[test]
    fn the_codex_bundled_list_is_the_one_codex_0_165_ships() {
        let bin = concat!(env!("CARGO_MANIFEST_DIR"), "/../../node_modules/.pnpm/@openai+codex@0.165.0-darwin-arm64/node_modules/@openai/codex/vendor/aarch64-apple-darwin/bin/codex");
        let Ok(bytes) = std::fs::read(bin) else {
            println!("SKIP the darwin-arm64 codex binary is not installed here");
            return;
        };
        let needle = b"\"slug\": \"";
        let mut slugs: Vec<String> = bytes
            .windows(needle.len())
            .enumerate()
            .filter(|(_, w)| *w == needle)
            .filter_map(|(i, _)| {
                let rest = &bytes[i + needle.len()..];
                let end = rest.iter().position(|b| *b == b'"')?;
                String::from_utf8(rest[..end].to_vec()).ok()
            })
            .collect();
        slugs.sort();
        slugs.dedup();
        assert_eq!(slugs, alethio_node::launch::CODEX_BUNDLED);
    }

    #[test]
    fn the_dsh_deepseek_list_is_the_catalog_dsh_ships() {
        let pnpm = Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../node_modules/.pnpm"));
        let dir = std::fs::read_dir(pnpm).unwrap().filter_map(Result::ok).find(|e| e.file_name().to_string_lossy().starts_with("@deepseek-ai+dsh-llm-deepseek@0.2.1-rc.5_")).expect("dsh-llm-deepseek installed");
        let js = std::fs::read_to_string(dir.path().join("node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js")).unwrap();
        let catalog = &js[js.find("const DEFAULT_MODELS = [").unwrap()..];
        let catalog = &catalog[..catalog.find("];").unwrap()];
        let ids: Vec<&str> = catalog.split("\tid: \"").skip(1).map(|r| &r[..r.find('"').unwrap()]).collect();
        assert_eq!(ids, alethio_node::launch::DSH_DEEPSEEK_MODELS);
    }

    #[test]
    fn a_gateway_dsh_launch_on_a_model_outside_dshs_deepseek_route_declares_the_alethio_route() {
        let l = plan_launch("dsh", "openrouter/deepseek-v4.1-flash", Some(Effort::Max), &ACCOUNT, Resolved::Gateway, &here()).launch.unwrap();
        assert_eq!(
            json_file(&l, ".dsh/cordis.patch.yml"),
            json!([{ "id": "llm-pi-ai", "config": { "providers": { "alethio": {
                "apiKeyEnv": "ALETHIO_GATEWAY_TOKEN", "api": "openai-responses", "baseURL": "http://127.0.0.1:4321/openai/v1",
                "models": [{ "id": "openrouter/deepseek-v4.1-flash", "name": "openrouter/deepseek-v4.1-flash", "reasoningEfforts": { "low": "low", "high": "high", "max": "xhigh" } }],
            } } } }])
        );
        assert_eq!(l.acp.config, vec![("model".to_string(), json!("[\"alethio\",\"openrouter/deepseek-v4.1-flash\"]")), ("reasoning_effort".to_string(), json!("max"))]);
    }

    #[test]
    fn pi_copies_the_tool_shape_flags_per_slug_and_dsh_none() {
        let (l, _) = on_plan("pi", "gpt-5.5", None, &ACCOUNT);
        let models = json_file(&l, ".pi/agent/models.json");
        assert_eq!(models["providers"]["alethio"]["models"][0]["compat"], json!({ "supportsMidConvoSystemMessages": true }), "gpt-5.5's tools stay bare");
        let (l, _) = on_plan("pi", "gpt-5.5-pro", Some(Effort::Medium), &ACCOUNT);
        let entry = &json_file(&l, ".pi/agent/models.json")["providers"]["alethio"]["models"][0];
        assert!(entry.get("compat").is_none(), "{entry}");
        for model in ACCOUNT {
            for h in ["pi", "dsh"] {
                let (l, _) = on_plan(h, model, None, &ACCOUNT);
                assert!(l.home_files.iter().all(|f| !f.content.contains("supportsMidConvoEffort")), "{h} {model}");
            }
            let (l, _) = on_plan("dsh", model, None, &ACCOUNT);
            assert!(!file(&l, ".dsh/cordis.patch.yml").contains("compat"), "{model}");
        }
    }

    #[test]
    fn the_node_offers_dsh_and_pi_only_the_slugs_efforts() {
        for h in ["pi", "dsh"] {
            let refused = plan_launch(h, "gpt-5.5-pro", Some(Effort::Low), &ACCOUNT, OPENAI, &here()).launch;
            assert_eq!(refused.unwrap_err(), LaunchRefusal::UnmappedEffort(Effort::Low), "{h}");
        }
        let (l, _) = on_plan("dsh", "gpt-5.5", Some(Effort::Max), &ACCOUNT);
        assert_eq!(l.acp.config[1], ("reasoning_effort".to_string(), json!("xhigh")), "gpt-5.5 has no max");
        let (l, _) = on_plan("dsh", "gpt-6-astra", Some(Effort::Max), &ACCOUNT);
        assert_eq!(l.acp.config[1], ("reasoning_effort".to_string(), json!("max")));
        let (l, _) = on_plan("pi", "gpt-6-astra", Some(Effort::Max), &ACCOUNT);
        assert_eq!(json_file(&l, ".pi/agent/settings.json")["defaultThinkingLevel"], "max", "Pi's gateway table has no max; the slug's levels do");
        let (l, _) = on_plan("dsh", "gpt-6-astra", None, &ACCOUNT);
        let efforts = &json_file(&l, ".dsh/cordis.patch.yml")[0]["config"]["providers"]["alethio-chatgpt"]["models"][0]["reasoningEfforts"];
        assert_eq!(efforts, &json!({ "low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh", "max": "max" }), "no off: the slug has none");
        assert_eq!(l.acp.config.len(), 1, "no effort, no reasoning_effort option");
    }

    mod dsh_wire {
        use std::sync::{Arc, Mutex};
        use std::time::Duration;

        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;

        use super::*;

        const SSE: &str = include_str!("fixtures/gateway/openai_responses-sse.txt");
        const MESSAGES_SSE: &str = include_str!("fixtures/gateway/anthropic_messages-sse.txt");

        type Seen = Arc<Mutex<Vec<(String, Value)>>>;

        /// Stands in for the gateway at the local URL: records each request's path and body and
        /// answers the recorded Messages stream under `/anthropic`, the Responses stream elsewhere.
        async fn gateway() -> (String, Seen) {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", l.local_addr().unwrap());
            let seen = Seen::default();
            let s = seen.clone();
            tokio::spawn(async move {
                loop {
                    let (mut sock, _) = l.accept().await.unwrap();
                    let s = s.clone();
                    tokio::spawn(async move {
                        let mut buf = Vec::new();
                        let mut chunk = [0u8; 65536];
                        let (head, start) = loop {
                            let n = sock.read(&mut chunk).await.unwrap_or(0);
                            if n == 0 {
                                return;
                            }
                            buf.extend_from_slice(&chunk[..n]);
                            if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                break (String::from_utf8_lossy(&buf[..i]).to_string(), i + 4);
                            }
                        };
                        let len: usize = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
                        while buf.len() < start + len {
                            let n = sock.read(&mut chunk).await.unwrap();
                            buf.extend_from_slice(&chunk[..n]);
                        }
                        let path = head.split_whitespace().nth(1).unwrap_or_default().to_string();
                        let sse = if path.starts_with("/anthropic/") { MESSAGES_SSE } else { SSE };
                        s.lock().unwrap().push((path, serde_json::from_slice(&buf[start..start + len]).unwrap_or(Value::Null)));
                        let resp = format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{sse}", sse.len());
                        let _ = sock.write_all(resp.as_bytes()).await;
                    });
                }
            });
            (url, seen)
        }

        struct Acp {
            stdin: tokio::process::ChildStdin,
            lines: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
            next: u64,
        }

        impl Acp {
            async fn call(&mut self, method: &str, params: Value) -> Value {
                self.next += 1;
                let line = format!("{}\n", json!({ "jsonrpc": "2.0", "id": self.next, "method": method, "params": params }));
                self.stdin.write_all(line.as_bytes()).await.unwrap();
                loop {
                    let line = self.lines.next_line().await.unwrap().expect("dsh closed its stdout");
                    let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                    if msg["id"] == json!(self.next) && msg.get("method").is_none() {
                        assert!(msg.get("error").is_none(), "{method}: {msg}");
                        return msg["result"].clone();
                    }
                    if msg.get("method").is_some() && msg.get("id").is_some() {
                        let reply = format!("{}\n", json!({ "jsonrpc": "2.0", "id": msg["id"], "error": { "code": -32601, "message": "not handled" } }));
                        self.stdin.write_all(reply.as_bytes()).await.unwrap();
                    }
                }
            }
        }

        async fn one_turn(model: &str, effort: Option<Effort>) -> Vec<(String, Value)> {
            one_turn_from(model, effort, OPENAI).await
        }

        /// One `Say hi.` turn of the real dsh under its launch for `source`, driven over ACP as
        /// the supervisor drives it; every request the gateway got.
        async fn one_turn_from(model: &str, effort: Option<Effort>, source: Resolved) -> Vec<(String, Value)> {
            let dir = tempfile::tempdir().unwrap();
            let (home, repo) = (dir.path().join("home"), dir.path().join("repo"));
            std::fs::create_dir_all(home.join("tmp")).unwrap();
            std::fs::create_dir_all(&repo).unwrap();
            let (url, seen) = gateway().await;
            let at = At { paths: HarnessPaths { node_bin: common::node_bin(), harness_dir: HARNESS_DIR.into(), claude_bin: "/bin/false".into() }, home: &home, local: &url };
            let l = plan_launch("dsh", model, effort, &ACCOUNT, source, &at).launch.unwrap();
            for f in &l.home_files {
                let p = home.join(&f.path);
                std::fs::create_dir_all(p.parent().unwrap()).unwrap();
                std::fs::write(p, &f.content).unwrap();
            }
            let mut child = tokio::process::Command::new(&l.spec.program)
                .args(&l.spec.args)
                .env_clear()
                .envs(l.spec.env.iter().cloned())
                .current_dir(&repo)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .kill_on_drop(true)
                .process_group(0)
                .spawn()
                .unwrap();
            let pgid = child.id().unwrap() as i32;
            let mut acp = Acp { stdin: child.stdin.take().unwrap(), lines: BufReader::new(child.stdout.take().unwrap()).lines(), next: 0 };
            let turn = async {
                acp.call("initialize", json!({ "protocolVersion": 1, "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false } })).await;
                let session = acp.call("session/new", json!({ "cwd": repo, "mcpServers": [] })).await;
                let sid = session["sessionId"].clone();
                for (id, value) in &l.acp.config {
                    acp.call("session/set_config_option", json!({ "sessionId": sid, "configId": id, "value": value })).await;
                }
                acp.call("session/prompt", json!({ "sessionId": sid, "prompt": [{ "type": "text", "text": "Say hi." }] })).await
            };
            let done = tokio::time::timeout(Duration::from_secs(120), turn).await.expect("dsh's turn finished");
            // SAFETY: kill(2) on the process group this test started.
            unsafe { libc::kill(-pgid, libc::SIGKILL) };
            assert_eq!(done["stopReason"], "end_turn");
            seen.lock().unwrap().clone()
        }

        fn responses(seen: &[(String, Value)]) -> Vec<&Value> {
            calls(seen, "/openai/v1/responses")
        }

        fn calls<'a>(seen: &'a [(String, Value)], path: &str) -> Vec<&'a Value> {
            let bodies: Vec<&Value> = seen.iter().filter(|(p, _)| p == path).map(|(_, b)| b).collect();
            assert!(!bodies.is_empty(), "no model call reached the gateway at {path}: {seen:?}");
            bodies
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn a_gateway_dsh_session_on_an_openrouter_slug_reaches_the_gateway_with_that_slug() {
            let seen = one_turn_from("openrouter/deepseek-v4.1-flash", Some(Effort::High), Resolved::Gateway).await;
            for b in responses(&seen) {
                assert_eq!((b["model"].as_str(), b["reasoning"]["effort"].as_str()), (Some("openrouter/deepseek-v4.1-flash"), Some("high")), "{b}");
            }
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn a_gateway_dsh_session_on_deepseek_flash_keeps_the_messages_route() {
            let seen = one_turn_from("deepseek-flash", Some(Effort::High), Resolved::Gateway).await;
            for b in calls(&seen, "/anthropic/v1/messages") {
                assert_eq!((b["model"].as_str(), b["output_config"]["effort"].as_str()), (Some("deepseek-flash"), Some("high")), "{b}");
            }
            assert!(seen.iter().all(|(p, _)| p.starts_with("/anthropic/")), "{seen:?}");
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn an_effort_off_dsh_session_on_a_slug_with_off_null_sends_no_reasoning_effort() {
            let seen = one_turn("gpt-6-astra", None).await;
            for b in responses(&seen) {
                assert_eq!((b["model"].as_str(), b.get("reasoning")), (Some("gpt-6-astra"), None), "{b}");
            }
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn dsh_effort_low_reaches_the_gateway() {
            let seen = one_turn("gpt-6-astra", Some(Effort::Low)).await;
            for b in responses(&seen) {
                assert_eq!((b["model"].as_str(), b["reasoning"]["effort"].as_str()), (Some("gpt-6-astra"), Some("low")), "{b}");
            }
        }
    }
}
