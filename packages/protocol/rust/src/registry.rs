//! The registry (M2 §1.4): skills, instructions, MCP servers and the tool policy that the node
//! renders into each harness's native layout. Every name and path rule is checked here, at
//! parse, so a snapshot that reaches a node through a job is re-checked by the node itself.

use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize};
use ts_rs::TS;

use crate::ids::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Verdict {
    Allow,
    Deny,
    /// Parses; M2 refuses to store or apply it.
    Ask,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DefaultVerdict {
    Allow,
    Deny,
}

pub const MAX_SKILL_FILE_BYTES: usize = 64 << 10;

/// §1.9: relative, no `\`, NUL or other control character, no empty, `.` or `..` component, no
/// component over 255 bytes, nothing under `.alethio/`.
pub fn skill_path_problem(s: &str) -> Option<&'static str> {
    if s.chars().any(|c| c == '\\' || c.is_control()) {
        return Some("backslash or control character");
    }
    if s.starts_with('/') {
        return Some("absolute path");
    }
    let parts: Vec<&str> = s.split('/').collect();
    if parts.iter().any(|c| c.is_empty() || *c == "." || *c == "..") {
        return Some("empty, . or .. component");
    }
    if parts.iter().any(|c| c.len() > 255) {
        return Some("component over 255 bytes");
    }
    if parts[0] == ".alethio" {
        return Some("under .alethio/");
    }
    None
}

/// Case folding for path collisions, the same in `parse.ts`: upper then lower case.
pub fn fold_path(s: &str) -> String {
    s.to_uppercase().to_lowercase()
}

fn skill_path<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    match skill_path_problem(&s) {
        None => Ok(s),
        Some(why) => Err(D::Error::custom(format!("invalid skill file path {s:?}: {why}"))),
    }
}

fn skill_content<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if s.len() > MAX_SKILL_FILE_BYTES { Err(D::Error::custom("skill file over 64 KiB")) } else { Ok(s) }
}

fn instruction_name<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    let n = s.chars().count();
    if (1..=64).contains(&n) && !s.chars().any(|c| c.is_control() || c == '/') {
        Ok(s)
    } else {
        Err(D::Error::custom(format!("invalid instruction name {s:?}")))
    }
}

fn absolute_command<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if s.starts_with('/') && !s.contains('\0') { Ok(s) } else { Err(D::Error::custom("command must be an absolute path")) }
}

fn policy_name<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if s == "default" { Ok(s) } else { Err(D::Error::custom("tool_policy name must be \"default\"")) }
}

fn rule_server<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if s == "*" || McpServerName::parse(s.clone()).is_ok() { Ok(s) } else { Err(D::Error::custom(format!("invalid rule server {s:?}"))) }
}

fn nonempty<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if s.is_empty() { Err(D::Error::custom("empty")) } else { Ok(s) }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct SkillFile {
    #[serde(deserialize_with = "skill_path")]
    pub path: String,
    #[serde(deserialize_with = "skill_content")]
    pub content: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ToolRule {
    pub id: RuleId,
    /// An `McpServerName` or `*`.
    #[serde(deserialize_with = "rule_server")]
    pub server: String,
    /// Exact downstream tool name or `*`. First matching rule wins.
    #[serde(deserialize_with = "nonempty")]
    pub tool: String,
    /// Null means every harness.
    pub harnesses: Option<Vec<HarnessId>>,
    pub verdict: Verdict,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum RegistryItem {
    Skill {
        name: SkillName,
        description: String,
        body: String,
        #[serde(default)]
        files: Vec<SkillFile>,
    },
    Instruction {
        #[serde(deserialize_with = "instruction_name")]
        name: String,
        body: String,
        /// Null means every harness.
        harnesses: Option<Vec<HarnessId>>,
    },
    McpServer {
        name: McpServerName,
        #[serde(deserialize_with = "absolute_command")]
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: Vec<(EnvName, String)>,
        /// Resolved by the node from the secret `mcp/<name>/<VAR>` and nothing else.
        #[serde(default)]
        secret_env: Vec<EnvName>,
    },
    ToolPolicy {
        #[serde(deserialize_with = "policy_name")]
        name: String,
        rules: Vec<ToolRule>,
        default_verdict: DefaultVerdict,
    },
    /// A spawnable role (M3 §8.3). Its tool rules can only deny, so it narrows and never widens.
    Profile {
        name: ProfileName,
        role: String,
        harness: Option<HarnessId>,
        model: Option<String>,
        effort: Option<crate::event::Effort>,
        /// Null: every registry skill.
        skills: Option<Vec<SkillName>>,
        #[serde(default)]
        tool_rules: Vec<ToolRule>,
        /// The default child budget when spawned with this profile.
        budget: Option<crate::agents::Budget>,
    },
    /// Publishes a profile as an inbound A2A endpoint (M3 §8.7).
    A2aEndpoint {
        name: A2aName,
        profile: ProfileName,
        node: NodeId,
        description: String,
        #[serde(default)]
        skills: Vec<A2aSkill>,
        /// Null: the inbound defaults.
        limits: Option<crate::agents::TreeLimits>,
        /// Null: `per_tool`.
        approval_floor: Option<crate::agents::ApprovalFloor>,
        /// Native servers usable in its trees; default none.
        #[serde(default)]
        allow_tools: Vec<McpServerName>,
        /// Concurrent live inbound trees; null is 2.
        #[ts(type = "number | null")]
        max_live_trees: Option<u64>,
    },
    /// An external A2A agent the hub may call.
    A2aAgent {
        name: A2aName,
        card_url: String,
        auth: A2aAuth,
    },
    /// A GitHub repository whose signed comments open work items (M4 §1.9).
    GithubSource {
        name: SourceName,
        /// `owner/name`, matched exactly against `repository.full_name`.
        #[serde(deserialize_with = "github_repo")]
        repo: String,
        #[serde(deserialize_with = "github_events")]
        events: Vec<crate::sources::GithubEvent>,
        /// A comment must start with it; 1 to 32 bytes.
        #[serde(deserialize_with = "source_trigger")]
        trigger: String,
        /// GitHub logins; empty lets nobody in.
        allow_authors: Vec<String>,
    },
}

fn github_repo<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    let part = |p: &str| !p.is_empty() && p.len() <= 100 && p.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c));
    match s.split_once('/') {
        Some((owner, name)) if part(owner) && part(name) => Ok(s),
        _ => Err(D::Error::custom(format!("repo is owner/name, got {s:?}"))),
    }
}

fn github_events<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<crate::sources::GithubEvent>, D::Error> {
    let v = Vec::<crate::sources::GithubEvent>::deserialize(d)?;
    if v.is_empty() || (v.len() == 2 && v[0] == v[1]) || v.len() > 2 { Err(D::Error::custom("events lists each event at most once, at least one")) } else { Ok(v) }
}

fn source_trigger<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if (1..=32).contains(&s.len()) && !s.chars().any(char::is_control) { Ok(s) } else { Err(D::Error::custom("trigger is 1 to 32 bytes")) }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct A2aSkill {
    pub id: String,
    pub name: String,
    pub description: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum A2aAuth {
    None,
    /// The node secret `a2a/<name>/token`.
    BearerSecret,
}

impl RegistryItem {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Skill { .. } => "skill",
            Self::Instruction { .. } => "instruction",
            Self::McpServer { .. } => "mcp_server",
            Self::ToolPolicy { .. } => "tool_policy",
            Self::Profile { .. } => "profile",
            Self::A2aEndpoint { .. } => "a2a_endpoint",
            Self::A2aAgent { .. } => "a2a_agent",
            Self::GithubSource { .. } => "github_source",
        }
    }

    pub fn name(&self) -> &str {
        match self {
            Self::Skill { name, .. } => name.as_str(),
            Self::Instruction { name, .. } | Self::ToolPolicy { name, .. } => name,
            Self::McpServer { name, .. } => name.as_str(),
            Self::Profile { name, .. } => name.as_str(),
            Self::A2aEndpoint { name, .. } | Self::A2aAgent { name, .. } => name.as_str(),
            Self::GithubSource { name, .. } => name.as_str(),
        }
    }

    /// The cross-field rules: no two skill files equal after case folding (or equal to
    /// `SKILL.md`), no repeated env name, no repeated rule id.
    fn check(&self) -> Result<(), String> {
        let unique = |names: Vec<String>, what: &str| -> Result<(), String> {
            let mut seen = std::collections::HashSet::new();
            for n in names {
                if !seen.insert(n.clone()) {
                    return Err(format!("duplicate {what} {n}"));
                }
            }
            Ok(())
        };
        match self {
            Self::Skill { files, .. } => {
                let mut names = vec!["skill.md".to_string()];
                names.extend(files.iter().map(|f| fold_path(&f.path)));
                unique(names, "skill file path after case folding")
            }
            Self::McpServer { env, secret_env, .. } => {
                unique(env.iter().map(|(n, _)| n.to_string()).chain(secret_env.iter().map(|n| n.to_string())).collect(), "env name")
            }
            Self::ToolPolicy { rules, .. } => unique(rules.iter().map(|r| r.id.to_string()).collect(), "rule id"),
            Self::Profile { tool_rules, .. } => {
                if tool_rules.iter().any(|r| r.verdict != Verdict::Deny) {
                    return Err("profile tool rules can only deny".into());
                }
                unique(tool_rules.iter().map(|r| r.id.to_string()).collect(), "rule id")
            }
            Self::A2aEndpoint { max_live_trees, .. } => {
                if max_live_trees.is_some_and(|n| !(1..=8).contains(&n)) {
                    return Err("max_live_trees must be 1 to 8".into());
                }
                Ok(())
            }
            Self::A2aAgent { card_url, .. } => {
                if card_url.starts_with("http://") || card_url.starts_with("https://") { Ok(()) } else { Err("card_url must be http(s)".into()) }
            }
            Self::Instruction { .. } | Self::GithubSource { .. } => Ok(()),
        }
    }
}

impl Serialize for RegistryItem {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RegistryItem::serialize(self, s)
    }
}

impl<'de> Deserialize<'de> for RegistryItem {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let map = serde_json::Map::<String, serde_json::Value>::deserialize(d)?;
        let item = RegistryItem::deserialize(serde_json::Value::Object(map)).map_err(D::Error::custom)?;
        item.check().map_err(D::Error::custom)?;
        Ok(item)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct RegistrySnapshot {
    pub version: RegistryVersion,
    /// SHA-256 of the canonical JSON (sorted keys, no whitespace) of `items`.
    pub sha256: String,
    /// Sorted by (kind, name).
    pub items: Vec<RegistryItem>,
}

impl RegistrySnapshot {
    pub fn empty() -> Self {
        Self { version: RegistryVersion(0), sha256: String::new(), items: vec![] }
    }
}

/// `{ version }`, the answer to a registry write.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct RegistryWriteResponse {
    pub version: RegistryVersion,
}

crate::object_only!(SkillFile, ToolRule, RegistrySnapshot, RegistryWriteResponse, A2aSkill);
