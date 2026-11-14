use std::fmt;

use serde::{Deserialize, Deserializer, Serialize};
use ts_rs::TS;

pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

pub fn is_ulid(s: &str) -> bool {
    s.len() == 26
        && s.as_bytes()[0] <= b'7'
        && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'A'..=b'H' | b'J' | b'K' | b'M' | b'N' | b'P'..=b'T' | b'V'..=b'Z'))
}

fn prefixed_ulid(s: &str, prefix: &str) -> bool {
    s.strip_prefix(prefix).is_some_and(is_ulid)
}

fn is_session_id(s: &str) -> bool {
    prefixed_ulid(s, "session:")
}

fn is_node_id(s: &str) -> bool {
    prefixed_ulid(s, "node:")
}

fn is_device_id(s: &str) -> bool {
    prefixed_ulid(s, "device:")
}

fn is_request_id(s: &str) -> bool {
    prefixed_ulid(s, "apr_")
}

fn is_event_id(s: &str) -> bool {
    match s.split_once('/') {
        Some((origin, rest)) => !rest.is_empty() && (origin == "cp" || is_node_id(origin)),
        None => false,
    }
}

fn is_harness_id(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 64 && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// `^[first][rest]{0,max-1}$` over ASCII.
fn ascii_name(s: &str, max: usize, first: fn(u8) -> bool, rest: fn(u8) -> bool) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= max && first(b[0]) && b[1..].iter().all(|c| rest(*c))
}

fn lower_digit_dash(c: u8) -> bool {
    c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-'
}

fn is_provider_id(s: &str) -> bool {
    ascii_name(s, 32, |c| c.is_ascii_lowercase(), lower_digit_dash)
}

fn is_skill_name(s: &str) -> bool {
    ascii_name(s, 64, |c| c.is_ascii_lowercase() || c.is_ascii_digit(), lower_digit_dash)
}

fn is_rule_id(s: &str) -> bool {
    ascii_name(s, 32, |c| c.is_ascii_lowercase() || c.is_ascii_digit(), lower_digit_dash)
}

fn is_mcp_server_name(s: &str) -> bool {
    ascii_name(s, 16, |c| c.is_ascii_lowercase(), |c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_') && !s.contains("__")
}

fn is_env_name(s: &str) -> bool {
    ascii_name(s, 64, |c| c.is_ascii_uppercase(), |c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
}

fn is_model_call_id(s: &str) -> bool {
    prefixed_ulid(s, "mc_")
}

fn is_hub_call_id(s: &str) -> bool {
    prefixed_ulid(s, "hc_")
}

fn is_agent_name(s: &str) -> bool {
    ascii_name(s, 24, |c| c.is_ascii_lowercase(), lower_digit_dash)
}

fn is_lower_name(s: &str) -> bool {
    ascii_name(s, 32, |c| c.is_ascii_lowercase(), lower_digit_dash)
}

fn is_nonempty(s: &str) -> bool {
    !s.is_empty()
}

macro_rules! string_id {
    ($(#[$doc:meta])* $name:ident, $valid:path) => {
        $(#[$doc])*
        #[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, TS)]
        #[ts(export)]
        pub struct $name(String);

        impl $name {
            pub fn parse(s: impl Into<String>) -> Result<Self, String> {
                let s = s.into();
                if $valid(&s) { Ok(Self(s)) } else { Err(format!("invalid {}: {:?}", stringify!($name), s)) }
            }
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                s.serialize_str(&self.0)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                Self::parse(String::deserialize(d)?).map_err(serde::de::Error::custom)
            }
        }
    };
}

string_id!(
    /// `session:<ulid>`, also the SessionDO name.
    SessionId, is_session_id
);
string_id!(
    /// `node:<ulid>`, also the NodeDO name.
    NodeId, is_node_id
);
string_id!(
    /// `device:<ulid>`.
    DeviceId, is_device_id
);
string_id!(
    /// `<origin>/<rest>`; origin is `cp` or the minting node's id.
    EventId, is_event_id
);
string_id!(
    /// Opaque, from ACP.
    ToolCallId, is_nonempty
);
string_id!(
    /// `apr_<ulid>`, minted by the node per approval request.
    RequestId, is_request_id
);
string_id!(
    /// Open set; M1 knows `claude-code`.
    HarnessId, is_harness_id
);

string_id!(
    /// `^[a-z][a-z0-9-]{0,31}$`, open set: `deepseek`, `openrouter`.
    ProviderId, is_provider_id
);
string_id!(
    /// `^[a-z0-9][a-z0-9-]{0,63}$` (the Agent Skills rule).
    SkillName, is_skill_name
);
string_id!(
    /// `^[a-z][a-z0-9_]{0,15}$` without `__`, so `mcp__alethio__<server>__<tool>` fits 64.
    McpServerName, is_mcp_server_name
);
string_id!(
    /// `^[A-Z][A-Z0-9_]{0,63}$`: names a variable, never holds a secret.
    EnvName, is_env_name
);
string_id!(
    /// `^[a-z0-9][a-z0-9-]{0,31}$`, unique within a tool policy.
    RuleId, is_rule_id
);
string_id!(
    /// `mc_<ulid>`, minted by the gateway per model call.
    ModelCallId, is_model_call_id
);
string_id!(
    /// `hc_<ulid>`, minted by the hub per tool call.
    HubCallId, is_hub_call_id
);
string_id!(
    /// A bare ULID, minted by the control plane per `SetLogin` (M5.2).
    LoginCallId, is_ulid
);

string_id!(
    /// `^[a-z][a-z0-9-]{0,23}$`, unique in a tree; the root is `root`.
    AgentName, is_agent_name
);
string_id!(
    /// `^[a-z][a-z0-9-]{0,31}$`, a registry `profile`.
    ProfileName, is_lower_name
);
string_id!(
    /// `^[a-z][a-z0-9-]{0,31}$`, an `a2a_endpoint` or `a2a_agent`.
    A2aName, is_lower_name
);

fn is_cp_id(s: &str) -> bool {
    ascii_name(s, 16, |c| c.is_ascii_lowercase(), lower_digit_dash)
}

fn is_dolt_db(s: &str) -> bool {
    ascii_name(s, 32, |c| c.is_ascii_lowercase(), |c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
}

fn is_dolt_hash(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'v').contains(&c))
}

pub fn is_sha1(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

pub fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// `git check-ref-format --branch` for the part after `refs/heads/`, the whole ref at most 200 bytes.
pub fn is_branch_ref(s: &str) -> bool {
    let Some(name) = s.strip_prefix("refs/heads/") else { return false };
    if s.len() > 200 || name.is_empty() || name == "@" || name.ends_with('/') || name.ends_with('.') || name.contains("..") || name.contains("@{") || name.contains("//") {
        return false;
    }
    if name.bytes().any(|c| c < 0x20 || c == 0x7f || b" ~^:?*[\\".contains(&c)) {
        return false;
    }
    name.split('/').all(|c| !c.is_empty() && !c.starts_with('.') && !c.ends_with(".lock"))
}

const OBJECT_KINDS: [&str; 7] = ["user", "registry", "session", "swarm", "board", "topic", "repo"];

/// A DO name as `UserDO` registers it: `<kind>:<rest>`, printable ASCII, at most 160 bytes.
fn is_object_name(s: &str) -> bool {
    s.len() <= 160 && s.bytes().all(|c| c.is_ascii_graphic()) && s.split_once(':').is_some_and(|(k, rest)| OBJECT_KINDS.contains(&k) && !rest.is_empty())
}

fn is_work_item_id(s: &str) -> bool {
    prefixed_ulid(s, "wi_")
}

fn is_set_id(s: &str) -> bool {
    prefixed_ulid(s, "set_")
}

string_id!(
    /// `^[a-z][a-z0-9-]{0,15}$`: one deployment of the user's control plane ("local", "cf", "celld").
    CpId, is_cp_id
);
string_id!(
    /// A DO name as `UserDO` registers it: "session:<ulid>", "repo:default:<repo>", ...
    ObjectName, is_object_name
);
string_id!(
    /// `^[a-z][a-z0-9-]{0,31}$`, a repo on the repo remote.
    RepoName, is_lower_name
);
string_id!(
    /// `refs/heads/<name>`, the name valid for `git check-ref-format --branch`, at most 200 bytes.
    GitRef, is_branch_ref
);
string_id!(
    /// 40 lowercase hex.
    Sha1, is_sha1
);
string_id!(
    /// `^[a-z][a-z0-9_]{0,31}$`, a Dolt database on a node.
    DoltDb, is_dolt_db
);
string_id!(
    /// 32 chars of `[0-9a-v]`, a Dolt commit.
    DoltHash, is_dolt_hash
);
string_id!(
    /// `^[a-z][a-z0-9-]{0,31}$`, a registry `github_source`.
    SourceName, is_lower_name
);
string_id!(
    /// `wi_<ulid>`.
    WorkItemId, is_work_item_id
);
string_id!(
    /// `set_<ulid>`: one replication set of the user's deployments, minted by the `UserDO` that
    /// creates it. Every replication message names it; an object refuses any other.
    SetId, is_set_id
);

/// 1..15, unique in the user's deployment set: the low 4 bits of every epoch the deployment mints.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, TS)]
#[serde(transparent)]
#[ts(export)]
pub struct CpIndex(#[ts(type = "number")] pub u8);

impl<'de> Deserialize<'de> for CpIndex {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let n = u64::deserialize(d)?;
        if (1..=15).contains(&n) { Ok(Self(n as u8)) } else { Err(serde::de::Error::custom(format!("CpIndex {n} is not 1 to 15"))) }
    }
}

pub enum EventOrigin<'a> {
    ControlPlane,
    Node(&'a str),
}

impl EventId {
    pub fn origin(&self) -> EventOrigin<'_> {
        match self.0.split_once('/') {
            Some(("cp", _)) => EventOrigin::ControlPlane,
            Some((node, _)) => EventOrigin::Node(node),
            None => unreachable!("validated at parse"),
        }
    }
}

macro_rules! uint_id {
    ($(#[$doc:meta])* $name:ident) => {
        $(#[$doc])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
        #[serde(transparent)]
        #[ts(export)]
        pub struct $name(#[ts(type = "number")] pub u64);
    };
}

uint_id!(
    /// Log position in one SessionDO, dense from 1.
    Seq
);
uint_id!(
    /// `16 * k + node_index` (M0-4). M1 uses 16.
    Epoch
);
uint_id!(
    /// Dense per (node, session), from 1.
    NodeSeq
);
uint_id!(
    /// Registry revision: 0 is empty, +1 per write.
    RegistryVersion
);

/// RFC 3339 with a `T` separator and an explicit offset, e.g. `2026-11-05T07:58:00.123Z`.
pub fn is_rfc3339(s: &str) -> bool {
    let b = s.as_bytes();
    let digits = |r: std::ops::Range<usize>| b.get(r).is_some_and(|x| x.iter().all(u8::is_ascii_digit));
    if b.len() < 20 || !digits(0..4) || b[4] != b'-' || !digits(5..7) || b[7] != b'-' || !digits(8..10) {
        return false;
    }
    if b[10] != b'T' || !digits(11..13) || b[13] != b':' || !digits(14..16) || b[16] != b':' || !digits(17..19) {
        return false;
    }
    let mut i = 19;
    if b[i] == b'.' {
        let start = i + 1;
        i = start;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return false;
        }
    }
    match &b[i..] {
        [b'Z'] => true,
        [b'+' | b'-', h1, h2, b':', m1, m2] => [h1, h2, m1, m2].iter().all(|c| c.is_ascii_digit()),
        _ => false,
    }
}

pub(crate) fn rfc3339<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if is_rfc3339(&s) { Ok(s) } else { Err(serde::de::Error::custom(format!("invalid timestamp: {s:?}"))) }
}

pub(crate) fn rfc3339_opt<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    match Option::<String>::deserialize(d)? {
        Some(s) if !is_rfc3339(&s) => Err(serde::de::Error::custom(format!("invalid timestamp: {s:?}"))),
        v => Ok(v),
    }
}

/// Gives each listed type (declared with `#[serde(remote = "Self")]`) trait impls whose
/// `Deserialize` first demands a JSON object. Serde's derive would otherwise bind a JSON
/// array to a struct by position, which `parse.ts` rejects.
#[macro_export]
macro_rules! object_only {
    ($($t:ty),* $(,)?) => {$(
        impl serde::Serialize for $t {
            fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                <$t>::serialize(self, s)
            }
        }

        impl<'de> serde::Deserialize<'de> for $t {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                let map = <serde_json::Map<String, serde_json::Value> as serde::Deserialize>::deserialize(d)?;
                <$t>::deserialize(serde_json::Value::Object(map)).map_err(serde::de::Error::custom)
            }
        }
    )*};
}
