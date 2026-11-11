//! Per-harness launch profiles (M2 §1.7, as P0 settled them). The env starts empty: a short
//! allowlist passes through from the node's env, and the profile adds the rest. A harness's
//! only credential is its session token; no provider key and no node token is in any profile.

use std::path::{Path, PathBuf};

use alethio_protocol::{ApprovalFloor, ApprovalModel, AuthMode, Effort, HarnessId, HarnessInfo, HarnessState, LoginProvider};
use serde_json::{Value, json};

pub mod probe;

use crate::auth::Resolved;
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
    /// Name the session with the adapter's `/rename` command before the first prompt. The Codex
    /// adapter otherwise names it after the first turn by asking a model it hard-codes.
    pub rename: bool,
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
    /// A login source has no launch profile yet (S2d); it is never launched as the gateway.
    NoLoginProfile(LoginProvider),
    UnmappedEffort(Effort),
    RepoMcpConfig(String),
}

impl std::fmt::Display for LaunchRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unsupported(m) => write!(f, "unsupported harness {m}"),
            Self::FloorUnenforced(fl) => write!(f, "floor_unenforceable {}", serde_json::to_value(fl).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default()),
            Self::NoLoginProfile(p) => write!(f, "no_login_profile {}", serde_json::to_value(p).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default()),
            Self::UnmappedEffort(e) => write!(f, "unmapped_effort {}", e.as_str()),
            Self::RepoMcpConfig(p) => write!(f, "repo_mcp_config {p}"),
        }
    }
}

pub struct LaunchInput<'a> {
    pub harness: &'a HarnessId,
    pub model: &'a str,
    pub effort: Option<Effort>,
    /// Settled by `auth::check` before the launch; a login never builds the gateway profile.
    pub source: Resolved,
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
    /// The tree runs under the sandbox profile (§1.9). Codex's own sandbox cannot nest inside it
    /// (P0-A row 6a), so the profile is Codex's boundary and Codex runs without its own.
    pub sandboxed: bool,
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

/// `(harness version, adapter version)`, each `None` when not found.
type Versions = (Option<String>, Option<String>);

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
    /// The second argument is a scratch dir for anything a version command writes.
    versions: fn(&HarnessPaths, &Path) -> Versions,
    build: fn(&LaunchInput, Option<&str>) -> Built,
    /// The profile on a login source; none until S2d writes the plan profiles, so a login is
    /// refused rather than launched as the gateway.
    plan: Option<fn(&LaunchInput, Option<&str>) -> Built>,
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
        acp: AcpSetup { mcp: McpEntry::Acp, meta: Some(json!({ "claudeCode": { "options": options } })), config: vec![("mode".into(), json!("default"))], rename: false },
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

/// Codex's session mode (an `AgentMode` of codex-acp, which sends its approval policy and sandbox
/// on every turn) with the approval policy and sandbox mode that mode stands for. Under the
/// profile Codex asks for no approval, and the profile denies what a person would have refused.
struct CodexMode {
    id: &'static str,
    approval: &'static str,
    sandbox: &'static str,
}

fn codex_mode(i: &LaunchInput) -> CodexMode {
    if i.sandboxed {
        CodexMode { id: "agent-full-access", approval: "never", sandbox: "danger-full-access" }
    } else {
        CodexMode { id: "workspace-write", approval: "on-request", sandbox: "workspace-write" }
    }
}

fn codex_config(i: &LaunchInput, effort: Option<&str>) -> String {
    let mut t = toml::Table::new();
    t.insert("model".into(), i.model.into());
    t.insert("model_provider".into(), "alethio".into());
    if let Some(e) = effort {
        t.insert("model_reasoning_effort".into(), e.into());
    }
    t.insert("approval_policy".into(), codex_mode(i).approval.into());
    t.insert("sandbox_mode".into(), codex_mode(i).sandbox.into());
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
            ("INITIAL_AGENT_MODE", codex_mode(i).id.into()),
        ],
        home_files: [HomeFile { path: ".codex/config.toml".into(), content: codex_config(i, effort) }]
            .into_iter()
            .chain(i.context_window.map(|w| HomeFile { path: ".codex/model-catalog.json".into(), content: codex_catalog(i.model, w) }))
            .collect(),
        acp: AcpSetup { mcp: McpEntry::Acp, meta: None, config: vec![], rename: true },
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
        acp: AcpSetup { mcp: McpEntry::Acp, meta: None, config, rename: false },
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
        acp: AcpSetup { mcp: McpEntry::HomeConfig, meta: None, config: vec![], rename: false },
    }
}

/// The Claude profile under a shell that leaves a background `sleep` in the harness group,
/// so a test can see whether the whole group dies. It also launches on a login source, so the
/// session lifecycle can be tested before the real plan profiles exist.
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
        versions: |p, tmp| (claude_version(&p.claude_bin, tmp), pkg_version(&nm(p, "claude-code", "@agentclientprotocol/claude-agent-acp/package.json"))),
        build: claude_code,
        plan: None,
    },
    Profile {
        id: "codex",
        approval: ApprovalModel::EscalationOnly,
        efforts: &[(Effort::Low, "low"), (Effort::Medium, "medium"), (Effort::High, "high"), (Effort::Max, "xhigh")],
        refuse_repo_files: &[".codex/config.toml"],
        entry: "codex/node_modules/@agentclientprotocol/codex-acp/dist/index.js",
        versions: |p, _| (codex_version(p), pkg_version(&nm(p, "codex", "@agentclientprotocol/codex-acp/package.json"))),
        build: codex,
        plan: None,
    },
    Profile {
        id: "dsh",
        approval: ApprovalModel::EscalationOnly,
        efforts: &[(Effort::Low, "low"), (Effort::High, "high"), (Effort::Max, "max")],
        refuse_repo_files: &[],
        entry: "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js",
        versions: |p, _| {
            let v = pkg_version(&nm(p, "dsh", "@deepseek-ai/dsh/package.json"));
            (v.clone(), v)
        },
        build: dsh,
        plan: None,
    },
    Profile {
        id: "pi",
        approval: ApprovalModel::None,
        efforts: &[(Effort::Low, "low"), (Effort::Medium, "medium"), (Effort::High, "high")],
        refuse_repo_files: &[],
        entry: "pi/node_modules/pi-acp/dist/index.js",
        versions: |p, _| (pkg_version(&nm(p, "pi", "@earendil-works/pi-coding-agent/package.json")), pkg_version(&nm(p, "pi", "pi-acp/package.json"))),
        build: pi,
        plan: None,
    },
    #[cfg(feature = "test-auto-allow")]
    Profile {
        id: "test-panic",
        approval: ApprovalModel::PerTool,
        efforts: &ALL_EFFORTS,
        refuse_repo_files: &[],
        entry: "claude-code/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
        versions: |_, _| (None, None),
        build: test_panic,
        plan: Some(test_panic),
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
    let build = match i.source {
        Resolved::Gateway => p.build,
        Resolved::Login(provider) => p.plan.ok_or(LaunchRefusal::NoLoginProfile(provider))?,
    };
    let effort = match i.effort {
        None => None,
        Some(e) => Some(p.efforts.iter().find(|(x, _)| *x == e).map(|(_, v)| *v).ok_or(LaunchRefusal::UnmappedEffort(e))?),
    };
    if let Some(f) = p.refuse_repo_files.iter().find(|f| std::fs::symlink_metadata(i.cwd.join(f)).is_ok()) {
        return Err(LaunchRefusal::RepoMcpConfig(f.to_string()));
    }
    let b = build(i, effort);
    let mut env: Vec<(String, String)> = BASE_ALLOW
        .iter()
        .chain(PROXY_ALLOW.iter())
        .filter(|k| i.proxy_env == ProxyEnv::Keep || !PROXY_VARS.contains(k))
        .filter_map(|k| (i.node_env)(k).map(|v| (k.to_string(), v)))
        .collect();
    env.push(("NO_PROXY".into(), crate::connector::proxy::no_proxy_with_loopback((i.node_env)("NO_PROXY"))));
    env.push(("no_proxy".into(), crate::connector::proxy::no_proxy_with_loopback((i.node_env)("no_proxy"))));
    let node_dir = i.paths.node_bin.parent().map(s).filter(|d| !d.is_empty());
    match (env.iter_mut().find(|(k, _)| k == "PATH"), node_dir) {
        (Some((_, path)), Some(d)) => *path = format!("{d}:{path}"),
        (None, Some(d)) => env.push(("PATH".into(), d)),
        _ => {}
    }
    env.push(("HOME".into(), s(i.home)));
    // Harness temp files stay in the session's own home, never the system temp dir (M5 e2e Q).
    env.push(("TMPDIR".into(), s(&i.home.join(SESSION_TMP))));
    env.extend(b.env.into_iter().map(|(k, v)| (k.to_string(), v)));
    Ok(Launch { spec: LaunchSpec { program: b.program, args: b.args, env, cwd: i.cwd.to_path_buf() }, home_files: b.home_files, acp: b.acp })
}

/// The directory under a session's home that a harness gets as `TMPDIR`; whoever writes the home
/// creates it.
pub const SESSION_TMP: &str = "tmp";

/// What `hello` reports for one harness before the ACP probe ran: installed or not.
fn info(p: &Profile, paths: &HarnessPaths, models: &[String], tmp: &Path) -> HarnessInfo {
    let (version, adapter) = (p.versions)(paths, tmp);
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
        probe: None,
        logins: Vec::new(),
    }
}

/// `claude --version`'s first word, run in a throwaway home under `tmp`.
pub fn claude_version(claude_bin: &Path, tmp: &Path) -> Option<String> {
    let home = tmp.join(format!("version-{}", ulid::Ulid::generate()));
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
