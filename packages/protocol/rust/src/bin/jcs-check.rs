//! Prints the JCS facts `scripts/protocol-m4.mjs` compares with the TypeScript implementation: the
//! fixture log's chain sha, the SHA-256 of each entry's JCS body, the key order of a non-BMP
//! object, and whether a bare float and an unsafe integer are refused.
//!
//!   jcs-check <log.json>

use alethio_protocol::ReplEntry;
use alethio_protocol::jcs::{chain, jcs, sha256_hex};
use serde_json::{Value, json};

fn main() {
    let path = std::env::args().nth(1).expect("usage: jcs-check <log.json>");
    let text = std::fs::read_to_string(&path).expect("read log");
    let entries: Vec<ReplEntry> = alethio_protocol::parse_json(&text).expect("the fixture log parses");
    let bodies: Vec<String> = entries
        .iter()
        .map(|e| {
            let v = json!({ "seq": e.seq, "epoch": e.epoch, "ts": e.ts, "kind": e.kind, "cmds": e.cmds, "changes": e.changes });
            sha256_hex(jcs(&v).expect("jcs").as_bytes())
        })
        .collect();
    let order = jcs(&json!({ "\u{ff61}": 1, "\u{1f600}": 2, "a": 3 })).expect("jcs");
    let float = jcs(&serde_json::from_str::<Value>("0.5").expect("json")).is_err();
    let unsafe_int = jcs(&json!(9007199254740992u64)).is_err();
    let out = json!({ "chain": chain(&entries).unwrap_or_else(|e| format!("error: {e}")), "bodies": bodies, "order": order, "float_refused": float, "unsafe_refused": unsafe_int });
    println!("{out}");
}
