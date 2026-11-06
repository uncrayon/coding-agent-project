//! RFC 8785 (JCS) serialization and the replication chain hash. Object keys sort by UTF-16 code
//! units, strings escape as ECMAScript `JSON.stringify` does, and numbers must be safe integers:
//! the protocol never puts a float or an unsafe integer where it is hashed (`SqlJson` carries
//! those as tagged strings), so a bare one is an error rather than a rounding.

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::ids::MAX_SAFE_INTEGER;
use crate::replication::ReplEntry;

pub const GENESIS_SHA: &str = "0000000000000000000000000000000000000000000000000000000000000000";

pub fn jcs(v: &Value) -> Result<String, String> {
    let mut out = String::new();
    write(v, &mut out)?;
    Ok(out)
}

fn write(v: &Value, out: &mut String) -> Result<(), String> {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => match n.as_i64() {
            Some(i) if i.unsigned_abs() <= MAX_SAFE_INTEGER => out.push_str(&i.to_string()),
            _ if n.is_f64() => return Err(format!("bare float {n}")),
            _ => return Err(format!("unsafe integer {n}")),
        },
        Value::String(s) => string(s, out),
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write(x, out)?;
            }
            out.push(']');
        }
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                string(k, out);
                out.push(':');
                write(&o[k], out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

fn string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// `sha256(prev + "\n" + JCS({seq, epoch, ts, kind, cmds, changes}))`.
pub fn entry_sha(prev: &str, e: &ReplEntry) -> Result<String, String> {
    let body = serde_json::json!({ "seq": e.seq, "epoch": e.epoch, "ts": e.ts, "kind": e.kind, "cmds": e.cmds, "changes": e.changes });
    Ok(sha256_hex(format!("{prev}\n{}", jcs(&body)?).as_bytes()))
}

/// The chain sha of `entries` from genesis, or the first entry whose stored sha disagrees.
pub fn chain(entries: &[ReplEntry]) -> Result<String, String> {
    let mut prev = GENESIS_SHA.to_owned();
    for e in entries {
        let sha = entry_sha(&prev, e)?;
        if sha != e.sha {
            return Err(format!("entry {} stores sha {} but chains to {sha}", e.seq, e.sha));
        }
        prev = sha;
    }
    Ok(prev)
}
