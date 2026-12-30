//! Per-harness launch profiles (M2 §1.7, as P0 settled them). The env starts empty: a short
//! allowlist passes through from the node's env, and the profile adds the rest. A harness's
//! only credential is its session token; no provider key and no node token is in any profile.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use alethio_protocol::{ApprovalFloor, ApprovalModel, AuthMode, Effort, HarnessId, HarnessInfo, HarnessState, LoginProvider};
use serde::Deserialize;
use serde_json::{Value, json};

pub mod probe;

use crate::auth::Resolved;
use crate::logins::chatgpt::PlanModel;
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
    /// A login source's granted models with the broker's metadata, as the grant orders them
    /// (the session's model, then its helpers); empty on the gateway.
    pub plan_models: &'a [PlanModel],
}

/// What `chatgpt-plan.json` says about the slugs a plan profile writes (§1.5 and G1's §1.5).
#[derive(Deserialize)]
struct PlanData {
    model_defaults: BTreeMap<String, SlugDefaults>,
    tool_shape_flags: BTreeMap<String, Vec<String>>,
    dsh_patch_path: String,
}

#[derive(Deserialize)]
struct SlugDefaults {
    context_window: u64,
    max_output: u64,
    /// Pi's `thinkingLevelMap` for the slug without its `null`s: each level it offers and the
    /// value that level sends.
    thinking_level_map: BTreeMap<String, String>,
}

static PLAN_DATA: LazyLock<PlanData> = LazyLock::new(|| serde_json::from_str(include_str!("../data/chatgpt-plan.json")).expect("bundled chatgpt-plan.json loads"));

/// pi-ai's thinking levels, least to most.
const LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/// The compat flags a plan profile copies from Pi's table. `supportsMidConvoEffort` is never one:
/// the shaper drops the `configuration_update` items it sends, so the effort would fall to the
/// default unseen.
const TOOL_FLAGS: [&str; 2] = ["supportsAdditionalTools", "supportsMidConvoSystemMessages"];

/// The slugs Codex 0.165.0 bundles model metadata for; any other slug falls back to generic
/// metadata (P0-A row 19), so it gets a catalog entry.
pub const CODEX_BUNDLED: [&str; 12] = [
    "codex-auto-review",
    "gpt-5.5",
    "gpt-5.6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-6-astra",
    "gpt-6-luna",
    "gpt-6-sol",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-daybreak-blue-latest",
    "gpt-daybreak-red-latest",
];

/// The levels Codex's `model_reasoning_effort` takes.
const CODEX_LEVELS: [&str; 6] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/// The route name dsh's patch declares for the plan.
const DSH_PLAN_ROUTE: &str = "alethio-chatgpt";

/// The route name dsh's patch declares for a gateway model dsh's own DeepSeek route lacks.
const DSH_GATEWAY_ROUTE: &str = "alethio";

/// The models dsh 0.2.1-rc.5's `deepseek-official` route offers on an endpoint other than
/// DeepSeek's own; it refuses any other model option.
pub const DSH_DEEPSEEK_MODELS: [&str; 2] = ["deepseek-flash", "deepseek-v4-pro"];

/// What dsh's gateway efforts send on the Responses wire; `max` is `xhigh`, as Codex sends it.
const DSH_GATEWAY_EFFORTS: [(&str, &str); 3] = [("low", "low"), ("high", "high"), ("max", "xhigh")];

/// One granted plan model as a plan profile writes it.
struct PlanSlug<'a> {
    slug: &'a str,
    name: &'a str,
    context_window: u64,
    max_output: u64,
    levels: &'static BTreeMap<String, String>,
    flags: Vec<&'static str>,
}

impl PlanSlug<'_> {
    /// The level name a harness takes for `e`, when the slug offers one: `Max` is the slug's
    /// `max`, else its `xhigh`.
    fn level(&self, e: Effort) -> Option<&'static str> {
        let wanted: &[&'static str] = match e {
            Effort::Low => &["low"],
            Effort::Medium => &["medium"],
            Effort::High => &["high"],
            Effort::Max => &["max", "xhigh"],
        };
        wanted.iter().copied().find(|l| self.levels.contains_key(*l))
    }

    /// pi-ai's `thinkingLevelMap`: every level, `null` where the slug offers none, so an `off`
    /// the slug lacks sends no reasoning field.
    fn thinking_level_map(&self) -> Value {
        LEVELS.iter().map(|l| (l.to_string(), self.levels.get(*l).map_or(Value::Null, |w| json!(w)))).collect::<serde_json::Map<_, _>>().into()
    }
}

/// The session's model first, then the other granted models, each with the broker's limits, or
/// `model_defaults`' when the broker's listing lacks the slug.
fn plan_slugs<'a>(i: &'a LaunchInput) -> Vec<PlanSlug<'a>> {
    let data = &*PLAN_DATA;
    let fallback = &data.model_defaults["*"];
    std::iter::once(i.model)
        .chain(i.plan_models.iter().map(|m| m.slug.as_str()).filter(|s| *s != i.model))
        .map(|slug| {
            let defaults = data.model_defaults.get(slug).unwrap_or(fallback);
            let listed = i.plan_models.iter().find(|m| m.slug == slug);
            PlanSlug {
                slug,
                name: listed.map_or(slug, |m| m.display_name.as_str()),
                context_window: listed.map_or(defaults.context_window, |m| m.context_window),
                max_output: listed.map_or(defaults.max_output, |m| m.max_output),
                levels: &defaults.thinking_level_map,
                flags: TOOL_FLAGS.into_iter().filter(|f| data.tool_shape_flags.get(slug).is_some_and(|fs| fs.iter().any(|x| x == f))).collect(),
            }
        })
        .collect()
}

/// The floors each harness enforces through its launch config (M3 P0). A floor is a minimum:
/// a harness launched for `none` keeps its own default, which may still ask.
const FLOORS: &[(&str, &[ApprovalFloor])] = &[
    ("claude-code", &[ApprovalFloor::PerTool, ApprovalFloor::Escalation, ApprovalFloor::None]),
    ("codex", &[ApprovalFloor::Escalation, ApprovalFloor::None]),
    ("dsh", &[ApprovalFloor::None]),
    // `escalation` asks before every shell call, edit and fetch, as `per_tool` does: a floor is a
    // minimum, and OpenCode has no narrower "outside the sandbox" ask.
    ("opencode", &[ApprovalFloor::PerTool, ApprovalFloor::Escalation, ApprovalFloor::None]),
    ("pi", &[ApprovalFloor::None]),
    ("test-panic", &[ApprovalFloor::PerTool, ApprovalFloor::Escalation, ApprovalFloor::None]),
];

pub fn enforces(harness: &HarnessId, floor: ApprovalFloor) -> bool {
    FLOORS.iter().any(|(h, fs)| *h == harness.as_str() && fs.contains(&floor))
}

/// Claude Code asks before these tools once its session settings list them (M3 P0).
const CLAUDE_PER_TOOL_ASK: [&str; 4] = ["Bash", "Edit", "Write", "WebFetch"];
const CLAUDE_READ_PERMISSIONS: &str = include_str!("../data/claude-read-permissions.json");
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
    /// The profile on a login source. A harness without one is refused rather than launched as
    /// the gateway.
    plan: Option<PlanProfile>,
}

struct PlanProfile {
    /// The one login this profile runs on; any other is refused at launch.
    provider: LoginProvider,
    /// The granted models, the session's first, and the effort's harness-side value.
    build: fn(&LaunchInput, &[PlanSlug], Option<&str>) -> Built,
    efforts: PlanEfforts,
}

/// Where a plan launch maps its effort.
enum PlanEfforts {
    /// The profile's `efforts` table, as on the gateway.
    Table,
    /// The levels the session's slug offers (G1's §1.5): the harness refuses any other.
    Slug,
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
    // The adapter asks for a prompt suggestion after each turn unless told not to: one more paid
    // model call, whose answer no client here reads.
    let mut options = json!({ "strictMcpConfig": true, "promptSuggestions": false });
    if let Some(e) = effort {
        options["effort"] = json!(e);
    }
    Built {
        program: i.paths.node_bin.clone(),
        // A gateway session never bills a Claude plan: the adapter refuses one it finds.
        args: vec![s(&nm(i.paths, "claude-code", "@agentclientprotocol/claude-agent-acp").join("dist/index.js")), HIDE_CLAUDE_AUTH.into()],
        env: vec![
            ("CLAUDE_CONFIG_DIR", h(".claude")),
            ("CLAUDE_CODE_TMPDIR", h(SESSION_TMP)),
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
        } else if i.floor == ApprovalFloor::None {
            // Exact inspection forms; the SDK still checks shell composition and safety rules.
            vec![HomeFile { path: ".claude/settings.json".into(), content: CLAUDE_READ_PERMISSIONS.into() }]
        } else {
            vec![]
        },
        acp: AcpSetup { mcp: McpEntry::Acp, meta: Some(json!({ "claudeCode": { "options": options } })), config: vec![("mode".into(), json!("default"))], rename: false },
    }
}

/// The adapter flag that refuses every session and turn a Claude plan would pay for.
pub const HIDE_CLAUDE_AUTH: &str = "--hide-claude-auth";

/// Claude Code on the user's Claude plan (docs/CLAUDE-PLAN-LOGIN.md §7.4). The user's own
/// `claude` runs with the user's real home and none of the gateway's variables, so it uses its
/// own login; Alethio passes no credential. Only the user's own settings load: the worktree's
/// `.claude/settings*.json` could set `env.ANTHROPIC_BASE_URL` and send the plan's credential
/// elsewhere, or add hooks that run with the real home. The session's approval rules go in as the
/// SDK's inline settings, which rank above the user's.
fn claude_code_plan(i: &LaunchInput, _slugs: &[PlanSlug], effort: Option<&str>) -> Built {
    let h = |p: &str| s(&i.home.join(p));
    let mut options = json!({ "strictMcpConfig": true, "promptSuggestions": false, "settingSources": ["user"] });
    if let Some(e) = effort {
        options["effort"] = json!(e);
    }
    let settings = if i.floor == ApprovalFloor::PerTool {
        Some(json!({ "permissions": { "ask": CLAUDE_PER_TOOL_ASK } }))
    } else if i.floor == ApprovalFloor::None {
        Some(serde_json::from_str::<Value>(CLAUDE_READ_PERMISSIONS).expect("bundled claude-read-permissions.json loads"))
    } else {
        None
    };
    if let Some(settings) = settings {
        options["settings"] = settings;
    }
    let home = (i.node_env)("HOME").unwrap_or_else(|| s(i.home));
    Built {
        program: i.paths.node_bin.clone(),
        args: vec![s(&nm(i.paths, "claude-code", "@agentclientprotocol/claude-agent-acp").join("dist/index.js"))],
        env: vec![
            ("HOME", home),
            ("CLAUDE_CODE_TMPDIR", h(SESSION_TMP)),
            ("CLAUDE_CODE_EXECUTABLE", s(&i.paths.claude_bin)),
            ("ANTHROPIC_MODEL", i.model.to_string()),
            ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1".into()),
            ("DISABLE_AUTOUPDATER", "1".into()),
            ("CLAUDE_AGENT_LOGS", h("adapter-logs")),
            ("TERM", "dumb".into()),
        ],
        home_files: vec![],
        acp: AcpSetup { mcp: McpEntry::Acp, meta: Some(json!({ "claudeCode": { "options": options } })), config: vec![("mode".into(), json!("default"))], rename: false },
    }
}

/// One model in Codex's catalog: slug, display name, context window and reasoning levels.
type CatalogEntry<'a> = (&'a str, &'a str, u64, Vec<&'a str>);

/// Catalog entries so Codex has each model's metadata (carry-over d). The base instructions are
/// the ones Codex 0.165.0 sends under its fallback metadata, byte for byte.
fn codex_catalog(entries: &[CatalogEntry]) -> String {
    let models: Vec<Value> = entries
        .iter()
        .map(|(slug, name, context_window, levels)| {
            let levels: Vec<Value> = levels.iter().map(|e| json!({ "effort": e, "description": e })).collect();
            json!({
                "slug": slug, "display_name": name, "supported_reasoning_levels": levels, "shell_type": "shell_command",
                "visibility": "list", "supported_in_api": true, "priority": 1, "support_verbosity": false,
                "truncation_policy": { "mode": "tokens", "limit": 10000 }, "experimental_supported_tools": [],
                "context_window": context_window, "base_instructions": CODEX_BASE_INSTRUCTIONS,
            })
        })
        .collect();
    format!("{}\n", json!({ "models": models }))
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

/// `catalog`: a `model-catalog.json` is written beside the config. `plan`: the provider takes
/// OpenAI's recipe for a custom plan provider (P0-A row 12).
fn codex_config(i: &LaunchInput, effort: Option<&str>, catalog: bool, plan: bool) -> String {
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
    if plan {
        provider.insert("supports_websockets".into(), false.into());
        provider.insert("requires_openai_auth".into(), false.into());
    }
    let mut providers = toml::Table::new();
    providers.insert("alethio".into(), provider.into());
    t.insert("model_providers".into(), providers.into());
    // Codex 0.165 otherwise exports metrics to ab.chatgpt.com once analytics is on, and syncs
    // OpenAI's curated plugins from chatgpt.com and github.com at startup, on any provider.
    t.insert("analytics".into(), toml::Table::from_iter([("enabled".to_string(), false.into())]).into());
    let mut features = toml::Table::new();
    for f in ["shell_snapshot", "plugins"] {
        features.insert(f.into(), false.into());
    }
    t.insert("features".into(), features.into());
    if catalog {
        t.insert("model_catalog_json".into(), s(&i.home.join(".codex/model-catalog.json")).into());
    }
    toml::to_string(&t).expect("toml")
}

fn codex_with(i: &LaunchInput, effort: Option<&str>, catalog: Option<String>, plan: bool) -> Built {
    Built {
        program: i.paths.node_bin.clone(),
        args: vec![s(&nm(i.paths, "codex", "@agentclientprotocol/codex-acp").join("dist/index.js"))],
        env: vec![
            ("CODEX_HOME", s(&i.home.join(".codex"))),
            ("ALETHIO_GATEWAY_TOKEN", i.token.expose().into()),
            ("NO_BROWSER", "1".into()),
            ("INITIAL_AGENT_MODE", codex_mode(i).id.into()),
        ],
        home_files: [HomeFile { path: ".codex/config.toml".into(), content: codex_config(i, effort, catalog.is_some(), plan) }]
            .into_iter()
            .chain(catalog.map(|content| HomeFile { path: ".codex/model-catalog.json".into(), content }))
            .collect(),
        acp: AcpSetup { mcp: McpEntry::Acp, meta: None, config: vec![], rename: true },
    }
}

fn codex(i: &LaunchInput, effort: Option<&str>) -> Built {
    let catalog = i.context_window.map(|w| codex_catalog(&[(i.model, i.model, w, vec!["low", "medium", "high", "xhigh"])]));
    codex_with(i, effort, catalog, false)
}

/// The real slug, the plan provider flags, and a catalog entry for each granted slug Codex does
/// not bundle (G1's §1.5).
fn codex_plan(i: &LaunchInput, slugs: &[PlanSlug], effort: Option<&str>) -> Built {
    let entries: Vec<CatalogEntry> = slugs
        .iter()
        .filter(|m| !CODEX_BUNDLED.contains(&m.slug))
        .map(|m| (m.slug, m.name, m.context_window, CODEX_LEVELS.into_iter().filter(|l| m.levels.contains_key(*l)).collect()))
        .collect();
    codex_with(i, effort, (!entries.is_empty()).then(|| codex_catalog(&entries)), true)
}

/// A DeepSeek model goes over dsh's own route to the gateway's Messages wire, any other gateway
/// model over a patched route to its Responses wire.
fn dsh(i: &LaunchInput, effort: Option<&str>) -> Built {
    if !DSH_DEEPSEEK_MODELS.contains(&i.model) {
        let efforts: serde_json::Map<String, Value> = DSH_GATEWAY_EFFORTS.iter().map(|(l, w)| (l.to_string(), json!(w))).collect();
        let mut model = json!({ "id": i.model, "name": i.model, "reasoningEfforts": efforts });
        if let Some(w) = i.context_window {
            model["contextWindow"] = json!(w);
        }
        return dsh_routed(i, DSH_GATEWAY_ROUTE, vec![model], effort);
    }
    let mut config = vec![("model".to_string(), json!(serde_json::to_string(&["deepseek-official", i.model]).expect("json")))];
    if let Some(e) = effort {
        config.push(("reasoning_effort".into(), json!(e)));
    }
    let mut env = dsh_env(i);
    env.extend([("DEEPSEEK_BASE_URL", format!("{}/anthropic", i.local)), ("DEEPSEEK_API_KEY", i.token.expose().into())]);
    Built {
        program: i.paths.node_bin.clone(),
        args: dsh_args(i),
        env,
        home_files: vec![],
        acp: AcpSetup { mcp: McpEntry::Acp, meta: None, config, rename: false },
    }
}

fn dsh_args(i: &LaunchInput) -> Vec<String> {
    vec![s(&nm(i.paths, "dsh", "@deepseek-ai/dsh").join("lib/bin.js")), "--profile".into(), "acp".into()]
}

/// dsh's own variables. Under the profile dsh's own Seatbelt confinement of each shell call cannot
/// nest, and dsh then refuses the call, so it runs `danger-full-access` and the profile confines it,
/// as Codex does (P0-A row 6a). dsh's modes govern files only, so no network limit is lost.
fn dsh_env(i: &LaunchInput) -> Vec<(&'static str, String)> {
    let mut env = vec![("DSH_HOME", s(&i.home.join(".dsh"))), ("DSH_AGENTS_HOME", s(&i.home.join(".agents"))), ("DSH_TELEMETRY_DISABLED", "1".into())];
    if i.sandboxed {
        env.push(("DSH_PERMISSION_MODE", "danger-full-access".into()));
    }
    env
}

/// dsh's `alethio-chatgpt` route to the gateway's plan route (§1.5). Each slug's efforts come
/// from its thinking levels; an `off` the slug lacks stays undeclared, which dsh turns into "send
/// no reasoning field". The patch carries no compat flags: dsh 0.2.1-rc.5 refuses
/// `supportsAdditionalTools` and `supportsMidConvoSystemMessages` on a route it does not ship, and
/// then cannot start the session, so dsh's tools stay bare.
fn dsh_plan(i: &LaunchInput, slugs: &[PlanSlug], effort: Option<&str>) -> Built {
    let models: Vec<Value> = slugs
        .iter()
        .map(|m| {
            let efforts: serde_json::Map<String, Value> = LEVELS.iter().filter_map(|l| m.levels.get(*l).map(|w| (l.to_string(), json!(w)))).collect();
            let reasoning = if efforts.keys().any(|l| l != "off") { Value::Object(efforts) } else { json!(false) };
            json!({ "id": m.slug, "name": m.name, "contextWindow": m.context_window, "reasoningEfforts": reasoning })
        })
        .collect();
    dsh_routed(i, DSH_PLAN_ROUTE, models, effort)
}

/// dsh on `route`, a pi-ai route its patch declares to the gateway's Responses wire under the
/// session token, with `models` (the session's first).
fn dsh_routed(i: &LaunchInput, route: &str, models: Vec<Value>, effort: Option<&str>) -> Built {
    let providers = json!({ route: { "apiKeyEnv": "ALETHIO_GATEWAY_TOKEN", "api": "openai-responses", "baseURL": format!("{}/openai/v1", i.local), "models": models } });
    let patch = json!([{ "id": "llm-pi-ai", "config": { "providers": providers } }]);
    let mut config = vec![("model".to_string(), json!(serde_json::to_string(&[route, i.model]).expect("json")))];
    if let Some(e) = effort {
        config.push(("reasoning_effort".into(), json!(e)));
    }
    let patch_path = PLAN_DATA.dsh_patch_path.strip_prefix("<home>/").expect("dsh_patch_path is under <home>");
    let mut env = dsh_env(i);
    env.push(("ALETHIO_GATEWAY_TOKEN", i.token.expose().into()));
    Built {
        program: i.paths.node_bin.clone(),
        args: dsh_args(i),
        env,
        // JSON is YAML, and dsh reads it as such.
        home_files: vec![HomeFile { path: patch_path.into(), content: format!("{}\n", serde_json::to_string_pretty(&patch).expect("json")) }],
        acp: AcpSetup { mcp: McpEntry::Acp, meta: None, config, rename: false },
    }
}

fn pi(i: &LaunchInput, effort: Option<&str>) -> Built {
    pi_with(i, effort, vec![json!({ "id": i.model, "name": i.model, "reasoning": true, "contextWindow": 128000, "maxTokens": 8192 })])
}

/// One entry per granted slug under its real slug, with the broker's limits, the slug's thinking
/// levels and the tool-shape flags Pi's own table gives it (§1.5, G1's §1.5).
fn pi_plan(i: &LaunchInput, slugs: &[PlanSlug], effort: Option<&str>) -> Built {
    let models = slugs
        .iter()
        .map(|m| {
            let mut e = json!({ "id": m.slug, "name": m.name, "reasoning": !m.levels.is_empty(), "thinkingLevelMap": m.thinking_level_map(), "contextWindow": m.context_window, "maxTokens": m.max_output });
            if !m.flags.is_empty() {
                e["compat"] = m.flags.iter().map(|f| (f.to_string(), json!(true))).collect::<serde_json::Map<_, _>>().into();
            }
            e
        })
        .collect();
    pi_with(i, effort, models)
}

fn pi_with(i: &LaunchInput, effort: Option<&str>, models: Vec<Value>) -> Built {
    let pretty = |v: Value| format!("{}\n", serde_json::to_string_pretty(&v).expect("json"));
    let models = json!({ "providers": { "alethio": {
        "baseUrl": format!("{}/openai/v1", i.local),
        "api": "openai-responses",
        "apiKey": "$ALETHIO_GATEWAY_TOKEN",
        "models": models,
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

/// OpenCode's native binary for this platform, relative to the harness dir. The `opencode-ai`
/// wrapper only installs it from a postinstall script, which no harness runs, so the node starts
/// the platform package's binary itself.
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
const OPENCODE_ENTRY: &str = "opencode/node_modules/opencode-darwin-arm64/bin/opencode";
#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
const OPENCODE_ENTRY: &str = "opencode/node_modules/opencode-darwin-x64/bin/opencode";
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
const OPENCODE_ENTRY: &str = "opencode/node_modules/opencode-linux-arm64/bin/opencode";
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
const OPENCODE_ENTRY: &str = "opencode/node_modules/opencode-linux-x64/bin/opencode";
#[cfg(not(any(all(target_os = "macos", any(target_arch = "aarch64", target_arch = "x86_64")), all(target_os = "linux", any(target_arch = "aarch64", target_arch = "x86_64")))))]
const OPENCODE_ENTRY: &str = "opencode/node_modules/opencode-unsupported-platform/bin/opencode";

/// The config file OpenCode's launch writes, under the session home.
const OPENCODE_CONFIG: &str = ".config/opencode/opencode.json";

/// What OpenCode writes into its config dir at start. The node writes it first, so the dir can stay
/// read-only under the sandbox profile.
const OPENCODE_CONFIG_GITIGNORE: &str = "node_modules\npackage.json\npackage-lock.json\nbun.lock\n.gitignore";

/// OpenCode installs `@opencode-ai/plugin` from the npm registry into every writable config dir in
/// the background, unless `node_modules` exists and the lock names what `package.json` does. These
/// files satisfy that check, so no session fetches from the registry (`--pure` loads no plugin).
const OPENCODE_PLUGIN_SEED: [(&str, &str); 3] = [
    (".config/opencode/package.json", "{\"dependencies\":{\"@opencode-ai/plugin\":\"*\"}}\n"),
    (".config/opencode/package-lock.json", "{\"packages\":{\"\":{\"dependencies\":{\"@opencode-ai/plugin\":\"*\"}}}}\n"),
    (".config/opencode/node_modules/.alethio", ""),
];

/// OpenCode's switches, all on: they turn off the worktree's own `opencode.json` and `.opencode/`
/// (which could set permissions, providers or MCP servers), the models.dev fetch, self-update,
/// LSP downloads, default plugins, Claude Code's files, skills outside the paths the config lists,
/// and the embedded web UI.
const OPENCODE_OFF: [&str; 8] = [
    "OPENCODE_DISABLE_PROJECT_CONFIG",
    "OPENCODE_DISABLE_MODELS_FETCH",
    "OPENCODE_DISABLE_AUTOUPDATE",
    "OPENCODE_DISABLE_LSP_DOWNLOAD",
    "OPENCODE_DISABLE_DEFAULT_PLUGINS",
    "OPENCODE_DISABLE_CLAUDE_CODE",
    "OPENCODE_DISABLE_EXTERNAL_SKILLS",
    "OPENCODE_DISABLE_EMBEDDED_WEB_UI",
];

/// The tools OpenCode asks before under `per_tool` (its `edit` covers `write` and `apply_patch`).
const OPENCODE_ASK: [&str; 3] = ["bash", "edit", "webfetch"];

/// OpenCode as `opencode acp --pure` on the gateway's Responses wire. XDG dirs are under the
/// session home; the config there enables only the `alethio` provider and reads the worktree's
/// compiled `AGENTS.md` and skills. The hub is passed in ACP `session/new`.
fn opencode(i: &LaunchInput, effort: Option<&str>) -> Built {
    let h = |p: &str| s(&i.home.join(p));
    let mut model = json!({ "name": i.model, "limit": { "context": i.context_window.unwrap_or(128000), "output": 8192 } });
    if let Some(e) = effort {
        // Without `reasoning: true`: that flag makes OpenCode pick its own effort variant per turn.
        model["options"] = json!({ "reasoningEffort": e });
    }
    let mut config = json!({
        "$schema": "https://opencode.ai/config.json",
        "model": format!("alethio/{}", i.model),
        "small_model": format!("alethio/{}", i.model),
        "enabled_providers": ["alethio"],
        "provider": { "alethio": {
            "npm": "@ai-sdk/openai",
            "name": "Alethio",
            "options": { "baseURL": format!("{}/openai/v1", i.local), "apiKey": "{env:ALETHIO_GATEWAY_TOKEN}" },
            "models": { i.model: model },
        }},
        "autoupdate": false,
        "share": "disabled",
        "formatter": false,
        "lsp": false,
        "instructions": [s(&i.cwd.join("AGENTS.md"))],
        "skills": { "paths": [s(&i.cwd.join(".agents/skills")), h(".config/opencode/skills")] },
    });
    if matches!(i.floor, ApprovalFloor::PerTool | ApprovalFloor::Escalation) {
        config["permission"] = OPENCODE_ASK.iter().map(|t| (t.to_string(), json!("ask"))).collect::<serde_json::Map<_, _>>().into();
    }
    let mut env = vec![
        ("XDG_CONFIG_HOME", h(".config")),
        ("XDG_DATA_HOME", h(".local/share")),
        ("XDG_STATE_HOME", h(".local/state")),
        ("XDG_CACHE_HOME", h(".cache")),
        ("ALETHIO_GATEWAY_TOKEN", i.token.expose().into()),
    ];
    env.extend(OPENCODE_OFF.iter().map(|k| (*k, "1".to_string())));
    Built {
        program: i.paths.harness_dir.join(OPENCODE_ENTRY),
        args: vec!["acp".into(), "--pure".into()],
        env,
        home_files: [
            HomeFile { path: OPENCODE_CONFIG.into(), content: format!("{}\n", serde_json::to_string_pretty(&config).expect("json")) },
            HomeFile { path: ".config/opencode/.gitignore".into(), content: OPENCODE_CONFIG_GITIGNORE.into() },
        ]
        .into_iter()
        .chain(OPENCODE_PLUGIN_SEED.iter().map(|(path, content)| HomeFile { path: path.to_string(), content: content.to_string() }))
        .collect(),
        acp: AcpSetup { mcp: McpEntry::Acp, meta: None, config: vec![], rename: false },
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
        plan: Some(PlanProfile { provider: LoginProvider::Anthropic, build: claude_code_plan, efforts: PlanEfforts::Table }),
    },
    Profile {
        id: "codex",
        approval: ApprovalModel::EscalationOnly,
        efforts: &[(Effort::Low, "low"), (Effort::Medium, "medium"), (Effort::High, "high"), (Effort::Max, "xhigh")],
        refuse_repo_files: &[".codex/config.toml"],
        entry: "codex/node_modules/@agentclientprotocol/codex-acp/dist/index.js",
        versions: |p, _| (codex_version(p), pkg_version(&nm(p, "codex", "@agentclientprotocol/codex-acp/package.json"))),
        build: codex,
        plan: Some(PlanProfile { provider: LoginProvider::Openai, build: codex_plan, efforts: PlanEfforts::Table }),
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
        plan: Some(PlanProfile { provider: LoginProvider::Openai, build: dsh_plan, efforts: PlanEfforts::Slug }),
    },
    Profile {
        id: "opencode",
        approval: ApprovalModel::PerTool,
        efforts: &[(Effort::Low, "low"), (Effort::Medium, "medium"), (Effort::High, "high"), (Effort::Max, "xhigh")],
        refuse_repo_files: &[],
        entry: OPENCODE_ENTRY,
        versions: |p, _| {
            let v = pkg_version(&nm(p, "opencode", "opencode-ai/package.json"));
            (v.clone(), v)
        },
        build: opencode,
        // API keys only. The plan route's request shaping was settled per harness against live
        // ChatGPT (M5.2 P0-A rows 9 to 12); OpenCode's rows (Phase 3, P0-C O5 and O-L) have not run,
        // so it has no plan profile and no `LOGIN_PAIRS` line, and never a Claude login.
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
        plan: Some(PlanProfile { provider: LoginProvider::Openai, build: pi_plan, efforts: PlanEfforts::Slug }),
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
        plan: Some(PlanProfile { provider: LoginProvider::Openai, build: |i, _, e| test_panic(i, e), efforts: PlanEfforts::Table }),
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
    let plan = match i.source {
        Resolved::Gateway => None,
        Resolved::Login(provider) => Some((p.plan.as_ref().filter(|pp| pp.provider == provider).ok_or(LaunchRefusal::NoLoginProfile(provider))?, plan_slugs(i))),
    };
    let effort = match (i.effort, &plan) {
        (None, _) => None,
        (Some(e), Some((PlanProfile { efforts: PlanEfforts::Slug, .. }, slugs))) => Some(slugs[0].level(e).ok_or(LaunchRefusal::UnmappedEffort(e))?),
        (Some(e), _) => Some(p.efforts.iter().find(|(x, _)| *x == e).map(|(_, v)| *v).ok_or(LaunchRefusal::UnmappedEffort(e))?),
    };
    if let Some(f) = p.refuse_repo_files.iter().find(|f| std::fs::symlink_metadata(i.cwd.join(f)).is_ok()) {
        return Err(LaunchRefusal::RepoMcpConfig(f.to_string()));
    }
    let b = match &plan {
        None => (p.build)(i, effort),
        Some((pp, slugs)) => (pp.build)(i, slugs, effort),
    };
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
    env.push(("TMPPREFIX".into(), s(&i.home.join(SESSION_TMP).join("zsh"))));
    // The profile's own value wins: a Claude-plan session sets the user's real HOME.
    env.retain(|(k, _)| !b.env.iter().any(|(bk, _)| bk == k));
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
