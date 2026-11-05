//! Node-side trust for registry MCP servers (M2 §1.6): a server runs only when its launch hash
//! is in this table, which only the node's local user writes (`alethio-node mcp trust`).

use std::path::{Path, PathBuf};

use alethio_protocol::{McpServerName, RegistryItem};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::outbox::{now_rfc3339, open_db};

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// JSON with object keys sorted by code point at every level and no whitespace. serde_json
/// keeps insertion order in this build (`preserve_order`), so the sort is explicit.
pub fn canonical_json(v: &Value) -> String {
    match v {
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys.iter().map(|k| format!("{}:{}", Value::String((*k).clone()), canonical_json(&m[*k]))).collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(a) => format!("[{}]", a.iter().map(canonical_json).collect::<Vec<_>>().join(",")),
        other => other.to_string(),
    }
}

/// SHA-256 of the canonical JSON of what launches the server: name, command, args, env, secret_env.
pub fn launch_sha256(item: &RegistryItem) -> Option<String> {
    let RegistryItem::McpServer { name, command, args, env, secret_env } = item else { return None };
    let v = json!({ "name": name, "command": command, "args": args, "env": env, "secret_env": secret_env });
    Some(sha256_hex(canonical_json(&v).as_bytes()))
}

#[derive(Clone)]
pub struct TrustTable {
    db: PathBuf,
}

impl TrustTable {
    pub fn new(db: &Path) -> Self {
        Self { db: db.to_path_buf() }
    }

    pub fn is_trusted(&self, server: &McpServerName, sha: &str) -> bool {
        open_db(&self.db)
            .ok()
            .and_then(|c| c.query_row("SELECT 1 FROM mcp_trust WHERE server = ? AND launch_sha256 = ?", [server.as_str(), sha], |_| Ok(())).ok())
            .is_some()
    }

    pub fn trust(&self, server: &McpServerName, sha: &str) -> Result<(), String> {
        if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("not a sha256: {sha:?}"));
        }
        let c = open_db(&self.db).map_err(|e| e.to_string())?;
        c.execute("INSERT OR IGNORE INTO mcp_trust VALUES (?, ?, ?)", [server.as_str(), sha, &now_rfc3339()]).map_err(|e| e.to_string())?;
        Ok(())
    }
}
