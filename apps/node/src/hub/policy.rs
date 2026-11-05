//! The tool policy (M2 §1.4): the first rule whose server, tool and harnesses match decides;
//! otherwise `default_verdict`. No policy item means deny with no rules.

use alethio_protocol::{DefaultVerdict, HarnessId, McpServerName, RegistryItem, RegistrySnapshot, RegistryVersion, RuleId, ToolRule, Verdict};

pub struct Policy {
    pub version: RegistryVersion,
    rules: Vec<ToolRule>,
    default: DefaultVerdict,
}

impl Policy {
    pub fn from_snapshot(s: &RegistrySnapshot) -> Self {
        let found = s.items.iter().find_map(|i| match i {
            RegistryItem::ToolPolicy { rules, default_verdict, .. } => Some((rules.clone(), *default_verdict)),
            _ => None,
        });
        let (rules, default) = found.unwrap_or((vec![], DefaultVerdict::Deny));
        Self { version: s.version, rules, default }
    }

    /// `ask` is refused at PUT in M2; a snapshot that carries one anyway is applied as deny.
    pub fn decide(&self, server: &McpServerName, tool: &str, harness: &HarnessId) -> (Verdict, Option<RuleId>) {
        let hit = self.rules.iter().find(|r| {
            (r.server == "*" || r.server == server.as_str()) && (r.tool == "*" || r.tool == tool) && r.harnesses.as_ref().is_none_or(|h| h.contains(harness))
        });
        match hit {
            Some(r) => (if r.verdict == Verdict::Ask { Verdict::Deny } else { r.verdict }, Some(r.id.clone())),
            None => (if self.default == DefaultVerdict::Allow { Verdict::Allow } else { Verdict::Deny }, None),
        }
    }
}
