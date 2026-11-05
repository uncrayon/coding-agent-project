//! The tool policy (M2 §1.4): the first rule whose server, tool and harnesses match decides;
//! otherwise `default_verdict`. No policy item means deny with no rules.

use alethio_protocol::{DefaultVerdict, HarnessId, McpServerName, RegistryItem, RegistrySnapshot, RegistryVersion, RuleId, ToolRule, Verdict};

pub struct Policy {
    pub version: RegistryVersion,
    /// Profile deny rules of the session and its ancestors (M3 §1.3), matched before `rules`.
    deny: Vec<ToolRule>,
    rules: Vec<ToolRule>,
    default: DefaultVerdict,
}

/// When no rule matches a native tool: coordination is allowed, outbound A2A is not (M3 §1.7).
fn native_default(server: &McpServerName) -> Verdict {
    if server.as_str() == "a2a" { Verdict::Deny } else { Verdict::Allow }
}

impl Policy {
    pub fn from_snapshot(s: &RegistrySnapshot) -> Self {
        let found = s.items.iter().find_map(|i| match i {
            RegistryItem::ToolPolicy { rules, default_verdict, .. } => Some((rules.clone(), *default_verdict)),
            _ => None,
        });
        let (rules, default) = found.unwrap_or((vec![], DefaultVerdict::Deny));
        Self { version: s.version, deny: vec![], rules, default }
    }

    pub fn with_deny(mut self, deny: Vec<ToolRule>) -> Self {
        self.deny = deny.into_iter().filter(|r| r.verdict == Verdict::Deny).collect();
        self
    }

    /// `ask` is refused at PUT in M2; a snapshot that carries one anyway is applied as deny.
    pub fn decide(&self, server: &McpServerName, tool: &str, harness: &HarnessId, native: bool) -> (Verdict, Option<RuleId>) {
        let hit = self.deny.iter().chain(&self.rules).find(|r| {
            (r.server == "*" || r.server == server.as_str()) && (r.tool == "*" || r.tool == tool) && r.harnesses.as_ref().is_none_or(|h| h.contains(harness))
        });
        match hit {
            Some(r) => (if r.verdict == Verdict::Ask { Verdict::Deny } else { r.verdict }, Some(r.id.clone())),
            None if native => (native_default(server), None),
            None => (if self.default == DefaultVerdict::Allow { Verdict::Allow } else { Verdict::Deny }, None),
        }
    }
}
