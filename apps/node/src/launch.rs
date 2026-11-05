//! Per-harness launch profiles (M2 §1.7, as P0 settled them). The env starts empty: a short
//! allowlist passes through from the node's env, and the profile adds the rest. A harness's
//! only credential is its session token; no provider key and no node token is in any profile.

use std::path::{Path, PathBuf};
use std::time::Duration;

use alethio_protocol::{ApprovalFloor, ApprovalModel, AuthMode, Effort, HarnessId, HarnessInfo, HarnessState, ProviderId};
use serde_json::{Value, json};

use crate::auth::{self, BrokerRefusal};
use crate::process::LaunchSpec;
use crate::tokens::SessionToken;

/// Passed through from the node's env to every harness, when set.
const BASE_ALLOW: [&str; 7] = ["PATH", "LANG", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "NODE_OPTIONS", "HTTPS_PROXY", "https_proxy"];
const PROXY_VARS: [&str; 5] = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NODE_USE_ENV_PROXY"];
const PROXY_ALLOW: [&str; 3] = ["HTTP_PROXY", "http_proxy", "NODE_USE_ENV_PROXY"];

/// Where the node finds harness binaries; recorded in `identity` at enroll.
#[derive(Clone, Debug)]
pub struct HarnessPaths {
    pub node_bin: PathBuf,
    pub harness_dir: PathBuf,
    pub claude_bin: PathBuf,
}

/// `--harness-proxy-env`: keep the node's proxy variables for the harness, or drop them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProxyEnv {
    Keep,
    Drop,
}

/// How the harness gets its one MCP entry, the hub.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum McpEntry {
    /// ACP `session/new` `mcpServers`, type `http`, the token in a header.
    Acp,
    /// A file the profile writes in the session home.
    HomeConfig,
}

/// A home-relative file the profile writes before the harness starts.
#[derive(Clone, Debug, PartialEq)]
pub struct HomeFile {
    pub path: String,
    pub content: String,
}

/// What the supervisor does over ACP for this harness.
#[derive(Clone, Debug, PartialEq)]
pub struct AcpSetup {
    pub mcp: McpEntry,
    /// `_meta` for `session/new`.
    pub meta: Option<Value>,
    /// `session/set_config_option` calls before the first prompt, in order.
    pub config: Vec<(String, Value)>,
}

#[derive(Debug)]
pub struct Launch {
    pub spec: LaunchSpec,
    pub home_files: Vec<HomeFile>,
    pub acp: AcpSetup,
}

#[derive(Debug, PartialEq)]
pub enum LaunchRefusal {
    Unsupported(String),
    /// The tree's approval floor is stricter than this harness can enforce (M3 §1.3).
    FloorUnenforced(ApprovalFloor),
    Broker(BrokerRefusal),
    UnmappedEffort(Effort),
    RepoMcpConfig(String),
}

impl std::fmt::Display for LaunchRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unsupported(m) => write!(f, "unsupported harness {m}"),
            Self::FloorUnenforced(fl) => write!(f, "floor_unenforceable {}", serde_json::to_value(fl).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default()),
            Self::Broker(r) => write!(f, "{r}"),
            Self::UnmappedEffort(e) => write!(f, "unmapped_effort {}", e.as_str()),
            Self::RepoMcpConfig(p) => write!(f, "repo_mcp_config {p}"),
        }
    }
}

pub struct LaunchInput<'a> {
    pub harness: &'a HarnessId,
    pub model: &'a str,
    pub effort: Option<Effort>,
    pub auth: AuthMode,
    pub login_provider: Option<&'a ProviderId>,
    pub paths: &'a HarnessPaths,
    pub home: &'a Path,
    pub cwd: &'a Path,
    /// `http://127.0.0.1:<port>`, the loopback server.
    pub local: &'a str,
    pub token: &'a SessionToken,
    pub proxy_env: ProxyEnv,
    pub node_env: &'a (dyn Fn(&str) -> Option<String> + Sync),
    /// The tree's approval floor; the M2 path launches as `none` (each harness's own default).
    pub floor: ApprovalFloor,
    /// From the gateway profile; Codex needs it in its model catalog (carry-over d).
    pub context_window: Option<u64>,
}

/// The floors each harness enforces through its launch config (M3 P0). A floor is a minimum:
/// a harness launched for `none` keeps its own default, which may still ask.
const FLOORS: &[(&str, &[ApprovalFloor])] = &[
    ("claude-code", &[ApprovalFloor::PerTool, ApprovalFloor::Escalation, ApprovalFloor::None]),
    ("codex", &[ApprovalFloor::Escalation, ApprovalFloor::None]),
    ("dsh", &[ApprovalFloor::None]),
    ("pi", &[ApprovalFloor::None]),
    ("test-panic", &[ApprovalFloor::PerTool, ApprovalFloor::Escalation, ApprovalFloor::None]),
];

pub fn enforces(harness: &HarnessId, floor: ApprovalFloor) -> bool {
    FLOORS.iter().any(|(h, fs)| *h == harness.as_str() && fs.contains(&floor))
}

/// Claude Code asks before these tools once its session settings list them (M3 P0).
const CLAUDE_PER_TOOL_ASK: [&str; 4] = ["Bash", "Edit", "Write", "WebFetch"];
const CODEX_BASE_INSTRUCTIONS: &str = include_str!("../data/codex-base-instructions.md");

/// Program, args, the profile's own env, home files and the ACP setup.
struct Built {
    program: PathBuf,
    args: Vec<String>,
    env: Vec<(&'static str, String)>,
    home_files: Vec<HomeFile>,
    acp: AcpSetup,
}

struct Profile {
    id: &'static str,
    approval: ApprovalModel,
    /// Our `Effort` and the harness-side value P0 confirmed on the wire.
    efforts: &'static [(Effort, &'static str)],
    /// Repo-local MCP configs this harness loads with no way to turn them off.
    refuse_repo_files: &'static [&'static str],
    /// The adapter entry point, relative to the harness dir; its absence means not installed.
    entry: &'static str,
    /// `(package.json of the harness, package.json of the adapter)`, relative to the harness dir.
    versions: fn(&HarnessPaths) -> (Option<String>, Option<String>),
    build: fn(&LaunchInput, Option<&str>) -> Built,
}

fn pkg_version(p: &Path) -> Option<String> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(p).ok()?).ok()?;
    v["version"].as_str().map(str::to_string)
}

fn nm(paths: &HarnessPaths, harness: &str, pkg: &str) -> PathBuf {
    paths.harness_dir.join(harness).join("node_modules").join(pkg)
}

fn s(p: &Path) -> String {
    p.display().to_string()
}

fn claude_code(i: &LaunchInput, effort: Option<&str>) -> Built {
    let h = |p: &str| s(&i.home.join(p));
    let m = i.model.to_string();
    let mut options = json!({ "strictMcpConfig": true });
    if let Some(e) = effort {
        options["effort"] = json!(e);
    }
    Built {
        program: i.paths.node_bin.clone(),
        args: vec![s(&nm(i.paths, "claude-code", "@agentclientprotocol/claude-agent-acp").join("dist/index.js"))],
        env: vec![
            ("CLAUDE_CONFIG_DIR", h(".claude")),
            ("CLAUDE_CODE_EXECUTABLE", s(&i.paths.claude_bin)),
            ("ANTHROPIC_BASE_URL", format!("{}/anthropic", i.local)),
            ("ANTHROPIC_AUTH_TOKEN", i.token.expose().into()),
            ("ANTHROPIC_MODEL", m.clone()),
            ("ANTHROPIC_DEFAULT_OPUS_MODEL", m.clone()),
            ("ANTHROPIC_DEFAULT_SONNET_MODEL", m.clone()),
            ("ANTHROPIC_DEFAULT_HAIKU_MODEL", m.clone()),
            ("ANTHROPIC_SMALL_FAST_MODEL", m),
            ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1".into()),
            ("DISABLE_AUTOUPDATER", "1".into()),
            ("CLAUDE_AGENT_LOGS", h("adapter-logs")),
            ("TERM", "dumb".into()),
        ],
        home_files: if i.floor == ApprovalFloor::PerTool {
            vec![HomeFile { path: ".claude/settings.json".into(), content: format!("{}\n", json!({ "permissions": { "ask": CLAUDE_PER_TOOL_ASK } })) }]
        } else {
            vec![]
        },
        acp: AcpSetup { mcp: McpEntry::Acp, meta: Some(json!({ "claudeCode": { "options": options } })), config: vec![("mode".into(), json!("default"))] },
    }
}

/// One catalog entry for the session model, so Codex has its metadata (carry-over d). The base
/// instructions are the ones Codex 0.165.0 sends under its fallback metadata, byte for byte.
fn codex_catalog(model: &str, context_window: u64) -> String {
    let levels: Vec<Value> = ["low", "medium", "high", "xhigh"].iter().map(|e| json!({ "effort": e, "description": e })).collect();
    let entry = json!({
        "slug": model, "display_name": model, "supported_reasoning_levels": levels, "shell_type": "shell_command",
        "visibility": "list", "supported_in_api": true, "priority": 1, "support_verbosity": false,
        "truncation_policy": { "mode": "tokens", "limit": 10000 }, "experimental_supported_tools": [],
        "context_window": context_window, "base_instructions": CODEX_BASE_INSTRUCTIONS,
    });
    format!("{}\n", json!({ "models": [entry] }))
}

fn codex_config(i: &LaunchInput, effort: Option<&str>) -> String {
    let mut t = toml::Table::new();
    t.insert("model".into(), i.model.into());
    t.insert("model_provider".into(), "alethio".into());
    if let Some(e) = effort {
        t.insert("model_reasoning_effort".into(), e.into());
    }
    t.insert("approval_policy".into(), "on-request".into());
    t.insert("sandbox_mode".into(), "workspace-write".into());
    let mut provider = toml::Table::new();
    provider.insert("name".into(), "alethio".into());
    provider.insert("base_url".into(), format!("{}/openai/v1", i.local).into());
    provider.insert("env_key".into(), "ALETHIO_GATEWAY_TOKEN".into());
    provider.insert("wire_api".into(), "responses".into());
    let mut providers = toml::Table::new();
    providers.insert("alethio".into(), provider.into());
    t.insert("model_providers".into(), providers.into());
    let mut features = toml::Table::new();
    features.insert("shell_snapshot".into(), false.into());
    t.insert("features".into(), features.into());
    if i.context_window.is_some() {
        t.insert("model_catalog_json".into(), s(&i.home.join(".codex/model-catalog.json")).into());
    }
    toml::to_string(&t).expect("toml")
}

fn codex(i: &LaunchInput, effort: Option<&str>) -> Built {
    Built {
        program: i.paths.node_bin.clone(),
        args: vec![s(&nm(i.paths, "codex", "@agentclientprotocol/codex-acp").join("dist/index.js"))],
        env: vec![
            ("CODEX_HOME", s(&i.home.join(".codex"))),
            ("ALETHIO_GATEWAY_TOKEN", i.token.expose().into()),
            ("NO_BROWSER", "1".into()),
            ("INITIAL_AGENT_MODE", "workspace-write".into()),
        ],
        home_files: [HomeFile { path: ".codex/config.toml".into(), content: codex_config(i, effort) }]
            .into_iter()
            .chain(i.context_window.map(|w| HomeFile { path: ".codex/model-catalog.json".into(), content: codex_catalog(i.model, w) }))
            .collect(),
        acp: AcpSetup { mcp: McpEntry::Acp, meta: None, config: vec![] },
    }
}

fn dsh(i: &LaunchInput, effort: Option<&str>) -> Built {
    let mut config = vec![("model".to_string(), json!(serde_json::to_string(&["deepseek-official", i.model]).expect("json")))];
    if let Some(e) = effort {
        config.push(("reasoning_effort".into(), json!(e)));
    }
    Built {
        program: i.paths.node_bin.clone(),
        args: vec![s(&nm(i.paths, "dsh", "@deepseek-ai/dsh").join("lib/bin.js")), "--profile".into(), "acp".into()],
        env: vec![
            ("DSH_HOME", s(&i.home.join(".dsh"))),
            ("DSH_AGENTS_HOME", s(&i.home.join(".agents"))),
            ("DSH_TELEMETRY_DISABLED", "1".into()),
            ("DEEPSEEK_BASE_URL", format!("{}/anthropic", i.local)),
            ("DEEPSEEK_API_KEY", i.token.expose().into()),
        ],
        home_files: vec![],
        acp: AcpSetup { mcp: McpEntry::Acp, meta: None, config },
    }
}

fn pi(i: &LaunchInput, effort: Option<&str>) -> Built {
    let pretty = |v: Value| format!("{}\n", serde_json::to_string_pretty(&v).expect("json"));
    let models = json!({ "providers": { "alethio": {
        "baseUrl": format!("{}/openai/v1", i.local),
        "api": "openai-responses",
        "apiKey": "$ALETHIO_GATEWAY_TOKEN",
        "models": [{ "id": i.model, "name": i.model, "reasoning": true, "contextWindow": 128000, "maxTokens": 8192 }],
    }}});
    let mut settings = json!({ "defaultProvider": "alethio", "defaultModel": i.model, "quietStartup": true, "skills": [s(&i.cwd.join(".agents/skills")), s(&i.home.join(".pi/agent/skills"))] });
    if let Some(e) = effort {
        settings["defaultThinkingLevel"] = json!(e);
    }
    let mcp = json!({ "mcpServers": { "alethio": { "url": format!("{}/mcp", i.local), "exposure": "direct", "headers": { "Authorization": "Bearer ${ALETHIO_GATEWAY_TOKEN}" } } } });
    Built {
        program: i.paths.node_bin.clone(),
        args: vec![s(&nm(i.paths, "pi", "pi-acp").join("dist/index.js"))],
        env: vec![("PI_ACP_PI_COMMAND", s(&i.paths.harness_dir.join("pi/node_modules/.bin/pi"))), ("ALETHIO_GATEWAY_TOKEN", i.token.expose().into())],
        home_files: vec![
            HomeFile { path: ".pi/agent/models.json".into(), content: pretty(models) },
            HomeFile { path: ".pi/agent/settings.json".into(), content: pretty(settings) },
            HomeFile { path: ".pi/agent/mcp.json".into(), content: pretty(mcp) },
        ],
        acp: AcpSetup { mcp: McpEntry::HomeConfig, meta: None, config: vec![] },
    }
}

/// The Claude profile under a shell that leaves a background `sleep` in the harness group,
/// so a test can see whether the whole group dies.
#[cfg(feature = "test-auto-allow")]
fn test_panic(i: &LaunchInput, effort: Option<&str>) -> Built {
    let mut b = claude_code(i, effort);
    let script = r#"sleep 600 & exec "$0" "$@""#.to_string();
    b.args = ["-c".to_string(), script, s(&b.program)].into_iter().chain(b.args).collect();
    b.program = "/bin/sh".into();
    b
}

fn codex_version(paths: &HarnessPaths) -> Option<String> {
    let adapter = std::fs::canonicalize(nm(paths, "codex", "@agentclientprotocol/codex-acp")).ok()?;
    pkg_version(&adapter.parent()?.parent()?.join("@openai/codex/package.json"))
}

const ALL_EFFORTS: [(Effort, &str); 4] = [(Effort::Low, "low"), (Effort::Medium, "medium"), (Effort::High, "high"), (Effort::Max, "max")];

/// The profile table. One row per harness.
const PROFILES: &[Profile] = &[
    Profile {
        id: "claude-code",
        approval: ApprovalModel::PerTool,
        efforts: &ALL_EFFORTS,
        refuse_repo_files: &[],
        entry: "claude-code/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
        versions: |p| (crate::launch::claude_version(&p.claude_bin), pkg_version(&nm(p, "claude-code", "@agentclientprotocol/claude-agent-acp/package.json"))),
        build: claude_code,
    },
    Profile {
        id: "codex",
        approval: ApprovalModel::EscalationOnly,
        efforts: &[(Effort::Low, "low"), (Effort::Medium, "medium"), (Effort::High, "high"), (Effort::Max, "xhigh")],
        refuse_repo_files: &[".codex/config.toml"],
        entry: "codex/node_modules/@agentclientprotocol/codex-acp/dist/index.js",
        versions: |p| (codex_version(p), pkg_version(&nm(p, "codex", "@agentclientprotocol/codex-acp/package.json"))),
        build: codex,
    },
    Profile {
        id: "dsh",
        approval: ApprovalModel::EscalationOnly,
        efforts: &[(Effort::Low, "low"), (Effort::High, "high"), (Effort::Max, "max")],
        refuse_repo_files: &[],
        entry: "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js",
        versions: |p| {
            let v = pkg_version(&nm(p, "dsh", "@deepseek-ai/dsh/package.json"));
            (v.clone(), v)
        },
        build: dsh,
    },
    Profile {
        id: "pi",
        approval: ApprovalModel::None,
        efforts: &[(Effort::Low, "low"), (Effort::Medium, "medium"), (Effort::High, "high")],
        refuse_repo_files: &[],
        entry: "pi/node_modules/pi-acp/dist/index.js",
        versions: |p| (pkg_version(&nm(p, "pi", "@earendil-works/pi-coding-agent/package.json")), pkg_version(&nm(p, "pi", "pi-acp/package.json"))),
        build: pi,
    },
    #[cfg(feature = "test-auto-allow")]
    Profile {
        id: "test-panic",
        approval: ApprovalModel::PerTool,
        efforts: &ALL_EFFORTS,
        refuse_repo_files: &[],
        entry: "claude-code/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
        versions: |_| (None, None),
        build: test_panic,
    },
];

fn profile(harness: &HarnessId) -> Option<&'static Profile> {
    PROFILES.iter().find(|p| p.id == harness.as_str())
}

/// The harness ids this node knows, in table order.
pub fn harness_ids() -> Vec<HarnessId> {
    PROFILES.iter().filter(|p| p.id != "test-panic").map(|p| HarnessId::parse(p.id).expect("valid")).collect()
}

pub fn approval_model(harness: &HarnessId) -> Option<ApprovalModel> {
    profile(harness).map(|p| p.approval)
}

/// The full launch: program, args, env, cwd, home files and ACP setup, or why it is refused.
pub fn launch(i: &LaunchInput) -> Result<Launch, LaunchRefusal> {
    let p = profile(i.harness).ok_or_else(|| LaunchRefusal::Unsupported(i.harness.to_string()))?;
    if !enforces(i.harness, i.floor) {
        return Err(LaunchRefusal::FloorUnenforced(i.floor));
    }
    auth::check(i.harness, i.auth, i.login_provider).map_err(LaunchRefusal::Broker)?;
    if i.auth != AuthMode::GatewayApiKey {
        return Err(LaunchRefusal::Broker(BrokerRefusal::Unsupported("harness_login not built (M2)".into())));
    }
    let effort = match i.effort {
        None => None,
        Some(e) => Some(p.efforts.iter().find(|(x, _)| *x == e).map(|(_, v)| *v).ok_or(LaunchRefusal::UnmappedEffort(e))?),
    };
    if let Some(f) = p.refuse_repo_files.iter().find(|f| std::fs::symlink_metadata(i.cwd.join(f)).is_ok()) {
        return Err(LaunchRefusal::RepoMcpConfig(f.to_string()));
    }
    let b = (p.build)(i, effort);
    let mut env: Vec<(String, String)> = BASE_ALLOW
        .iter()
        .chain(PROXY_ALLOW.iter())
        .filter(|k| i.proxy_env == ProxyEnv::Keep || !PROXY_VARS.contains(k))
        .filter_map(|k| (i.node_env)(k).map(|v| (k.to_string(), v)))
        .collect();
    let no_proxy = |k: &str| match (i.node_env)(k) {
        Some(v) if !v.is_empty() => format!("{v},127.0.0.1,localhost"),
        _ => "127.0.0.1,localhost".into(),
    };
    env.push(("NO_PROXY".into(), no_proxy("NO_PROXY")));
    env.push(("no_proxy".into(), no_proxy("no_proxy")));
    env.push(("HOME".into(), s(i.home)));
    env.extend(b.env.into_iter().map(|(k, v)| (k.to_string(), v)));
    Ok(Launch { spec: LaunchSpec { program: b.program, args: b.args, env, cwd: i.cwd.to_path_buf() }, home_files: b.home_files, acp: b.acp })
}

/// What `hello` reports for one harness before the ACP probe ran: installed or not.
fn info(p: &Profile, paths: &HarnessPaths, models: &[String]) -> HarnessInfo {
    let (version, adapter) = (p.versions)(paths);
    let installed = paths.harness_dir.join(p.entry).is_file() && version.is_some();
    HarnessInfo {
        id: HarnessId::parse(p.id).expect("valid"),
        version: version.unwrap_or_else(|| "missing".into()),
        adapter_version: adapter.unwrap_or_else(|| "missing".into()),
        models: models.to_vec(),
        efforts: p.efforts.iter().map(|(e, _)| *e).collect(),
        state: if installed { HarnessState::Ready } else { HarnessState::NotInstalled },
        detail: (!installed).then(|| format!("{} not found under {}", p.entry, paths.harness_dir.display())),
        approval_model: p.approval,
        auth: AuthMode::GatewayApiKey,
    }
}

/// One ACP `initialize` against the adapter in a throwaway home, within 10 s.
async fn acp_initialize(spec: LaunchSpec) -> Result<(), String> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let mut spawned = crate::process::spawn(&spec, std::process::Stdio::null()).map_err(|e| e.to_string())?;
    let mut stdin = spawned.child.stdin.take().expect("piped");
    let stdout = spawned.child.stdout.take().expect("piped");
    let req = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1, "clientCapabilities": {}}});
    let run = async {
        stdin.write_all(format!("{req}\n").as_bytes()).await.map_err(|e| e.to_string())?;
        let mut lines = BufReader::new(stdout).lines();
        while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
            if let Ok(v) = serde_json::from_str::<Value>(&line)
                && v["id"] == 1
            {
                return if v.get("result").is_some() { Ok(()) } else { Err(format!("initialize: {}", v["error"])) };
            }
        }
        Err("adapter exited before answering initialize".to_string())
    };
    let r = tokio::time::timeout(Duration::from_secs(10), run).await.unwrap_or_else(|_| Err("initialize timed out after 10 s".into()));
    crate::process::kill_group(spawned.pgid);
    let _ = spawned.child.wait().await;
    r
}

/// Every harness this node knows, with `ready` meaning installed and an ACP `initialize`
/// succeeded now. Runs the probes concurrently.
pub async fn harness_infos(paths: &HarnessPaths, models: &[String]) -> Vec<HarnessInfo> {
    let tmp = std::env::temp_dir().join(format!("alethio-probe-{}", std::process::id()));
    let probes = PROFILES.iter().filter(|p| p.id != "test-panic").map(|p| {
        let mut info = info(p, paths, models);
        let home = tmp.join(p.id);
        async move {
            if info.state != HarnessState::Ready {
                return info;
            }
            let _ = std::fs::create_dir_all(&home);
            let token = SessionToken::mint();
            let node_env = |k: &str| std::env::var(k).ok();
            let input = LaunchInput {
                harness: &info.id,
                model: "probe",
                effort: None,
                auth: AuthMode::GatewayApiKey,
                login_provider: None,
                paths,
                home: &home,
                cwd: &home,
                local: "http://127.0.0.1:9",
                token: &token,
                proxy_env: ProxyEnv::Drop,
                node_env: &node_env,
                floor: ApprovalFloor::None,
                context_window: None,
            };
            let result = match launch(&input) {
                Ok(l) => {
                    for f in &l.home_files {
                        let p = home.join(&f.path);
                        let _ = std::fs::create_dir_all(p.parent().expect("has parent"));
                        let _ = std::fs::write(p, &f.content);
                    }
                    acp_initialize(l.spec).await
                }
                Err(e) => Err(e.to_string()),
            };
            if let Err(e) = result {
                info.state = HarnessState::Broken;
                info.detail = Some(e);
            }
            info
        }
    });
    let out = futures::future::join_all(probes).await;
    let _ = std::fs::remove_dir_all(&tmp);
    out
}

pub fn claude_version(claude_bin: &Path) -> Option<String> {
    let home = std::env::temp_dir().join(format!("alethio-version-{}", std::process::id()));
    std::fs::create_dir_all(&home).ok()?;
    let out = std::process::Command::new(claude_bin)
        .arg("--version")
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HOME", &home)
        .env("CLAUDE_CONFIG_DIR", home.join(".claude"))
        .output()
        .ok()?;
    let _ = std::fs::remove_dir_all(&home);
    String::from_utf8(out.stdout).ok()?.split_whitespace().next().map(str::to_string)
}
