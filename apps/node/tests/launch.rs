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

mod lifecycle {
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
                let r = sandboxed::rig_in(dir, node, false, |_| {}).await;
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
