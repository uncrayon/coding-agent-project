//! Secrets in `node.sqlite`, split by capability (M2 §1.6). `open` returns both halves once, in
//! `main`: provider keys go to the gateway and nowhere else, MCP secrets to the hub.

use std::path::{Path, PathBuf};

use alethio_protocol::{EnvName, McpServerName, ProviderId};
use rusqlite::OptionalExtension;

use crate::outbox::{now_rfc3339, open_db};

#[derive(Debug)]
pub struct SecretsError(pub String);

impl std::fmt::Display for SecretsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SecretsError {}

fn read(db: &Path, name: &str) -> Option<String> {
    let conn = open_db(db).ok()?;
    conn.query_row("SELECT value FROM secrets WHERE name = ?", [name], |r| r.get(0)).optional().ok().flatten()
}

/// Reads only `provider/<ProviderId>`.
pub struct ProviderSecrets {
    db: PathBuf,
}

impl ProviderSecrets {
    pub fn get(&self, provider: &ProviderId) -> Option<String> {
        read(&self.db, &format!("provider/{provider}"))
    }
}

/// Reads only `mcp/<McpServerName>/<EnvName>`; both parts are validated names, so no key it
/// builds can reach the `provider/` namespace.
pub struct McpSecrets {
    db: PathBuf,
}

impl McpSecrets {
    pub fn get(&self, server: &McpServerName, var: &EnvName) -> Option<String> {
        read(&self.db, &format!("mcp/{server}/{var}"))
    }
}

pub fn open(db: &Path) -> Result<(ProviderSecrets, McpSecrets), SecretsError> {
    open_db(db).map_err(|e| SecretsError(e.to_string()))?;
    Ok((ProviderSecrets { db: db.to_path_buf() }, McpSecrets { db: db.to_path_buf() }))
}

/// A secret name is `provider/<ProviderId>` or `mcp/<McpServerName>/<EnvName>`.
pub fn valid_name(name: &str) -> bool {
    let parts: Vec<&str> = name.split('/').collect();
    match parts.as_slice() {
        ["provider", p] => ProviderId::parse(*p).is_ok(),
        ["mcp", s, v] => McpServerName::parse(*s).is_ok() && EnvName::parse(*v).is_ok(),
        _ => false,
    }
}

/// `alethio-node secrets set`: the node's local user writes one secret.
pub fn set(db: &Path, name: &str, value: &str) -> Result<(), SecretsError> {
    if !valid_name(name) {
        return Err(SecretsError(format!("secret name must be provider/<id> or mcp/<server>/<VAR>, got {name:?}")));
    }
    let conn = open_db(db).map_err(|e| SecretsError(e.to_string()))?;
    conn.execute(
        "INSERT INTO secrets(name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        [name, value, &now_rfc3339()],
    )
    .map_err(|e| SecretsError(e.to_string()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    #[test]
    fn secret_name_outside_both_namespaces_rejected() {
        for bad in ["deepseek", "provider/", "provider/Deep", "provider/a/b", "mcp/tickets", "mcp/tickets/secret", "mcp/../X", "mcp/tic__kets/X", "other/x"] {
            assert!(!valid_name(bad), "{bad}");
        }
        for good in ["provider/deepseek", "mcp/tickets/TICKET_SECRET"] {
            assert!(valid_name(good), "{good}");
        }
    }

    #[test]
    fn mcp_secrets_cannot_address_the_provider_namespace() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("node.sqlite");
        set(&db, "provider/deepseek", "sk-secret").unwrap();
        set(&db, "mcp/tickets/TICKET_SECRET", "t").unwrap();
        let (providers, mcp) = open(&db).unwrap();
        assert_eq!(providers.get(&ProviderId::parse("deepseek").unwrap()).as_deref(), Some("sk-secret"));
        assert_eq!(mcp.get(&McpServerName::parse("tickets").unwrap(), &EnvName::parse("TICKET_SECRET").unwrap()).as_deref(), Some("t"));
        assert!(McpServerName::parse("provider").is_ok());
        assert_eq!(mcp.get(&McpServerName::parse("provider").unwrap(), &EnvName::parse("DEEPSEEK").unwrap()), None);
        let conn = open_db(&db).unwrap();
        assert!(conn.execute("INSERT INTO secrets VALUES ('deepseek', 'x', 'now')", []).is_err(), "table CHECK refuses other names");
    }

    #[test]
    fn node_sqlite_mode_0600() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("node.sqlite");
        open(&db).unwrap();
        assert_eq!(std::fs::metadata(&db).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn provider_secrets_used_only_in_secrets_gateway_main() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut users = vec![];
        let mut stack = vec![src.clone()];
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    stack.push(p);
                } else if std::fs::read_to_string(&p).unwrap().contains("ProviderSecrets") {
                    users.push(p.strip_prefix(&src).unwrap().display().to_string());
                }
            }
        }
        users.sort();
        assert!(users.iter().all(|u| u == "secrets.rs" || u == "main.rs" || u.starts_with("gateway/")), "{users:?}");
    }
}
