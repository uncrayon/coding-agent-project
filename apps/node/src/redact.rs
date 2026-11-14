//! Scrubs event bodies before they leave the node (carry-over b). `Store::append` runs it on
//! every draft, so the gateway, the hub, the supervisor and the workspace all pass through it.
//! Exact values (provider, MCP and A2A secrets, session tokens, the node token) become
//! `<redacted:secret>`; the patterns in `packages/protocol/data/secret-patterns.json` become
//! `<redacted:pattern>`. Only the matched span is replaced.

use std::sync::RwLock;
use std::sync::atomic::{AtomicBool, Ordering};

use alethio_protocol::EventBody;
use serde::Deserialize;
use serde_json::Value;

use crate::test_hooks::TestHooks;

pub const SECRET: &str = "<redacted:secret>";
pub const PATTERN: &str = "<redacted:pattern>";
/// Shorter values are never treated as secrets: replacing them would mangle ordinary text.
const MIN_EXACT: usize = 8;

#[derive(Debug, Deserialize)]
pub struct SecretPattern {
    pub name: String,
    #[serde(default)]
    pub prefixes: Vec<String>,
    #[serde(default)]
    pub charset: String,
    #[serde(default)]
    pub min: usize,
    pub max: Option<usize>,
    #[serde(default)]
    pub pem: bool,
    pub positive: String,
    pub negative: String,
}

#[derive(Deserialize)]
struct Table {
    patterns: Vec<SecretPattern>,
}

pub fn patterns() -> Vec<SecretPattern> {
    serde_json::from_str::<Table>(include_str!("../../../packages/protocol/data/secret-patterns.json")).expect("bundled secret-patterns.json loads").patterns
}

/// `A-Za-z0-9_-` as a membership test: ranges, then literal characters.
fn in_charset(spec: &str, c: char) -> bool {
    let b: Vec<char> = spec.chars().collect();
    let mut i = 0;
    while i < b.len() {
        if i + 2 < b.len() && b[i + 1] == '-' {
            if (b[i]..=b[i + 2]).contains(&c) {
                return true;
            }
            i += 3;
        } else {
            if b[i] == c {
                return true;
            }
            i += 1;
        }
    }
    false
}

impl SecretPattern {
    /// The byte ranges of `s` this pattern matches, left to right, not overlapping.
    pub fn find(&self, s: &str) -> Vec<(usize, usize)> {
        if self.pem {
            return pem_blocks(s);
        }
        let mut out = Vec::new();
        let mut at = 0;
        while at < s.len() {
            let hit = self.prefixes.iter().filter_map(|p| s[at..].find(p.as_str()).map(|i| (at + i, p))).min_by_key(|(i, _)| *i);
            let Some((start, prefix)) = hit else { break };
            let boundary = s[..start].chars().next_back().is_none_or(|c| !c.is_ascii_alphanumeric());
            let body = start + prefix.len();
            let run: usize = s[body..].chars().take_while(|c| in_charset(&self.charset, *c)).map(char::len_utf8).sum();
            if boundary && run >= self.min && self.max.is_none_or(|m| run <= m) {
                out.push((start, body + run));
                at = body + run;
            } else {
                at = start + prefix.len().max(1);
            }
        }
        out
    }
}

fn pem_blocks(s: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut at = 0;
    const BEGIN: &str = "-----BEGIN ";
    const END: &str = "-----END ";
    while let Some(i) = s[at..].find(BEGIN) {
        let start = at + i;
        let label = start + BEGIN.len();
        let Some(j) = s[label..].find("-----") else { break };
        if !s[label..label + j].ends_with("PRIVATE KEY") {
            at = label;
            continue;
        }
        let Some(k) = s[label..].find(END) else { break };
        let tail = label + k + END.len();
        let close = s[tail..].find("-----").map(|m| tail + m + 5).unwrap_or(s.len());
        out.push((start, close));
        at = close;
    }
    out
}

pub struct Redactor {
    exact: RwLock<Vec<String>>,
    patterns: Vec<SecretPattern>,
    /// `ALETHIO_TEST_REDACT_OFF` (§6 X's negative control): nothing is scrubbed, so a search
    /// that finds no token shows that none reached a log, not that the redactor masked one.
    off: AtomicBool,
}

impl Default for Redactor {
    fn default() -> Self {
        Self { exact: RwLock::default(), patterns: patterns(), off: AtomicBool::new(false) }
    }
}

/// The line `serve` logs for `ALETHIO_TEST_PLANT_TOKEN` (§6 X): a control value the leak search
/// must find in the node log. Only a `test-fake-upstream` build parses the switch.
pub fn planted(h: &TestHooks) -> Option<String> {
    h.plant_token.as_ref().map(|t| format!("redact: planted control token {t}"))
}

impl Redactor {
    /// Turns the redactor off for `ALETHIO_TEST_REDACT_OFF`. A build without
    /// `test-fake-upstream` parses no switch, so `redact_off` is false there.
    pub fn apply_test_hooks(&self, h: &TestHooks) {
        if h.redact_off {
            eprintln!("redact: off for this test run");
            self.off.store(true, Ordering::SeqCst);
        }
    }

    pub fn add(&self, value: &str) {
        if value.len() < MIN_EXACT {
            return;
        }
        let mut exact = self.exact.write().unwrap_or_else(|e| e.into_inner());
        if !exact.iter().any(|v| v == value) {
            exact.push(value.to_string());
            exact.sort_by_key(|v| std::cmp::Reverse(v.len()));
        }
    }

    /// The text with every exact value and pattern match replaced, and how many were.
    pub fn text(&self, s: &str) -> (String, usize) {
        let mut out = s.to_string();
        let mut n = 0;
        if self.off.load(Ordering::SeqCst) {
            return (out, n);
        }
        for v in self.exact.read().unwrap_or_else(|e| e.into_inner()).iter() {
            if out.contains(v.as_str()) {
                n += out.matches(v.as_str()).count();
                out = out.replace(v.as_str(), SECRET);
            }
        }
        for p in &self.patterns {
            let spans = p.find(&out);
            for (a, b) in spans.into_iter().rev() {
                out.replace_range(a..b, PATTERN);
                n += 1;
            }
        }
        (out, n)
    }

    /// True when any exact secret value appears in any string of `v`.
    pub fn has_exact(&self, v: &Value) -> bool {
        let exact = self.exact.read().unwrap_or_else(|e| e.into_inner());
        let mut found = false;
        walk(v, &mut |s| found |= exact.iter().any(|x| s.contains(x.as_str())));
        found
    }

    pub fn value(&self, v: &mut Value) -> usize {
        let mut n = 0;
        walk_mut(v, &mut |s| {
            let (t, k) = self.text(s);
            if k > 0 {
                *s = t;
                n += k;
            }
        });
        n
    }

    /// Scrubs every string in `body`. A body that would no longer parse is left as it was.
    pub fn scrub(&self, body: &mut EventBody) -> usize {
        let Ok(mut v) = serde_json::to_value(&*body) else { return 0 };
        let n = self.value(&mut v);
        if n == 0 {
            return 0;
        }
        let ty = v["type"].as_str().unwrap_or_default().to_string();
        match EventBody::from_parts(1, ty, v["payload"].take()) {
            Ok(b) => {
                *body = b;
                n
            }
            Err(_) => 0,
        }
    }
}

fn walk(v: &Value, f: &mut dyn FnMut(&str)) {
    match v {
        Value::String(s) => f(s),
        Value::Array(a) => a.iter().for_each(|x| walk(x, f)),
        Value::Object(o) => o.values().for_each(|x| walk(x, f)),
        _ => {}
    }
}

fn walk_mut(v: &mut Value, f: &mut dyn FnMut(&mut String)) {
    match v {
        Value::String(s) => f(s),
        Value::Array(a) => a.iter_mut().for_each(|x| walk_mut(x, f)),
        Value::Object(o) => o.values_mut().for_each(|x| walk_mut(x, f)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `{c*n}` in a table sample is n copies of c.
    fn sample(s: &str) -> String {
        match (s.find('{'), s.find('}')) {
            (Some(a), Some(b)) if b > a => {
                let (c, n) = s[a + 1..b].split_once('*').expect("{c*n}");
                format!("{}{}{}", &s[..a], c.repeat(n.parse().expect("n")), sample(&s[b + 1..]))
            }
            _ => s.to_string(),
        }
    }

    #[test]
    fn every_sample_in_the_table_is_classified_as_labelled() {
        let r = Redactor::default();
        for p in patterns() {
            let (pos, neg) = (sample(&p.positive), sample(&p.negative));
            assert!(!p.find(&pos).is_empty(), "{} positive", p.name);
            assert!(p.find(&neg).is_empty(), "{} negative", p.name);
            assert!(r.text(&pos).0.contains(PATTERN), "{}", p.name);
        }
    }

    #[test]
    fn word_boundary_and_exact_values() {
        let r = Redactor::default();
        assert_eq!(r.text("risk-assessment-for-the-whole-project").1, 0);
        assert_eq!(r.text("key=sk-test_abcdefghijklmnopqrstuvwxyz").0, "key=<redacted:pattern>");
        r.add("sentinel-xyz-0123456789");
        r.add("short");
        assert_eq!(r.text("x sentinel-xyz-0123456789 y short").0, "x <redacted:secret> y short");
        assert!(r.has_exact(&serde_json::json!({"a": ["zz sentinel-xyz-0123456789"]})));
    }

    /// The tool output of an agent that printed a login's tokens, as a `tool_result` event.
    fn tool_output(text: &str) -> EventBody {
        let payload = serde_json::json!({"tool_call_id": "call_1", "op": "patch", "status": "completed", "content": [{"type": "text", "text": text}], "raw": {"output": text}});
        EventBody::from_parts(1, "tool_result".into(), payload).unwrap()
    }

    #[test]
    fn a_jwt_an_sk_ant_oat_token_the_hex_keychain_prefix_and_each_token_json_key_are_redacted_from_tool_output() {
        use alethio_protocol::{Actor, NodeId, SessionId};
        let dir = tempfile::tempdir().unwrap();
        let node = NodeId::parse(format!("node:{}", ulid::Ulid::generate())).unwrap();
        let store = crate::outbox::Store::open(&dir.path().join("node.sqlite"), node.clone()).unwrap();
        let session = SessionId::parse(format!("session:{}", ulid::Ulid::generate())).unwrap();
        let jwt = format!("eyJ{}.{}.{}", "h".repeat(20), "p".repeat(20), "s".repeat(20));
        let lines = [
            (format!("access {jwt} ok"), "access <redacted:pattern> ok"),
            (format!("CLAUDE_TOKEN=sk-ant-oat01-{}", "a".repeat(30)), "CLAUDE_TOKEN=<redacted:pattern>"),
            (format!("refresh sk-ant-ort01-{}", "b".repeat(30)), "refresh <redacted:pattern>"),
            (format!("keychain 7b22636c6175646541694f6175746822{}", "3a7b".repeat(8)), "keychain <redacted:pattern>"),
            ("{\"claudeAiOauth\":{\"accessToken\":\"x\",\"expiresAt\":1}".to_string(), "{<redacted:pattern>,\"expiresAt\":1}"),
        ];
        let keys = ["accessToken", "refreshToken", "access_token", "refresh_token", "id_token"];
        let json_lines = keys.iter().flat_map(|k| {
            let value = format!("v{}", "x".repeat(24));
            [(format!("{{\"{k}\":\"{value}\"}}"), "{<redacted:pattern>\"}".to_string()), (format!("{{\"{k}\": \"{value}\"}}"), "{<redacted:pattern>\"}".to_string())]
        });
        let cases: Vec<(String, String)> = lines.into_iter().map(|(a, b)| (a, b.to_string())).chain(json_lines).collect();
        for (printed, _) in &cases {
            let draft = crate::outbox::Draft { eid: store.mint_eid(), actor: Actor::Node { node: node.clone() }, causation_id: None, body: tool_output(printed) };
            store.append(&session, vec![draft]).unwrap();
        }
        let stored: Vec<Value> = store.events(&session).unwrap().into_iter().map(|e| serde_json::to_value(e.body).unwrap()).collect();
        for ((printed, want), got) in cases.iter().zip(&stored) {
            assert_eq!(got["payload"]["content"][0]["text"], *want, "{printed}");
            assert_eq!(got["payload"]["raw"]["output"], *want, "{printed}");
        }
    }

    #[test]
    fn the_redactor_off_switch_and_the_planted_token_hook_exist_only_under_test_fake_upstream() {
        let env = |k: &str| match k {
            "ALETHIO_TEST_OPENAI" => Some("http://127.0.0.1:9/".to_string()),
            "ALETHIO_TEST_REDACT_OFF" => Some("1".to_string()),
            "ALETHIO_TEST_PLANT_TOKEN" => Some("plant-control-0123456789".to_string()),
            _ => None,
        };
        let hooks = TestHooks::parse(&[], env).unwrap();
        let (r, bare) = (Redactor::default(), Redactor::default());
        r.apply_test_hooks(&hooks);
        bare.apply_test_hooks(&TestHooks::default());
        r.add("sentinel-xyz-0123456789");
        bare.add("sentinel-xyz-0123456789");
        let printed = "key sk-ant-oat01-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa and sentinel-xyz-0123456789";
        assert_eq!(bare.text(printed), ("key <redacted:pattern> and <redacted:secret>".to_string(), 2), "without the switch the redactor scrubs");
        if cfg!(feature = "test-fake-upstream") {
            assert_eq!(r.text(printed), (printed.to_string(), 0));
            assert_eq!(planted(&hooks).as_deref(), Some("redact: planted control token plant-control-0123456789"));
        } else {
            assert_eq!(r.text(printed), ("key <redacted:pattern> and <redacted:secret>".to_string(), 2));
            assert_eq!(planted(&hooks), None);
        }
        assert_eq!(planted(&TestHooks::default()), None);
    }
}
