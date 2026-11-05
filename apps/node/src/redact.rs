//! Scrubs event bodies before they leave the node (carry-over b). `Store::append` runs it on
//! every draft, so the gateway, the hub, the supervisor and the workspace all pass through it.
//! Exact values (provider, MCP and A2A secrets, session tokens, the node token) become
//! `<redacted:secret>`; the patterns in `packages/protocol/data/secret-patterns.json` become
//! `<redacted:pattern>`. Only the matched span is replaced.

use std::sync::RwLock;

use alethio_protocol::EventBody;
use serde::Deserialize;
use serde_json::Value;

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
}

impl Default for Redactor {
    fn default() -> Self {
        Self { exact: RwLock::default(), patterns: patterns() }
    }
}

impl Redactor {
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
}
