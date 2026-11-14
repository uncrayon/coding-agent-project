//! Secrets in `node.sqlite`, split by capability (M2 §1.6). `open` returns both halves once, in
//! `main`: provider keys go to the gateway and nowhere else, MCP secrets to the hub.

use std::path::{Path, PathBuf};

use alethio_protocol::{A2aName, EnvName, McpServerName, ModelCallOutcome, ProviderId, ProviderKeyHealth, ProviderKeyView};
use rusqlite::{OptionalExtension, TransactionBehavior};

use crate::outbox::{now_rfc3339, open_db};

#[path = "provider_health.rs"]
mod provider_health;

#[derive(Clone)]
pub struct ProviderKeyRevision(String);

pub struct ProviderCredential {
    pub key: String,
    pub revision: ProviderKeyRevision,
}

pub fn provider_response_health(status: u64, body: &serde_json::Value) -> Option<ProviderKeyHealth> {
    provider_health::response(status, body)
}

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

    pub fn credential(&self, provider: &ProviderId) -> Option<ProviderCredential> {
        let mut conn = open_db(&self.db).ok()?;
        provider_health::init(&conn).ok()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).ok()?;
        let key: String = tx.query_row("SELECT value FROM secrets WHERE name = ?", [format!("provider/{provider}")], |r| r.get(0)).optional().ok()??;
        let revision = provider_health::revision(&tx, provider).ok()?;
        tx.commit().ok()?;
        Some(ProviderCredential { key, revision: ProviderKeyRevision(revision) })
    }

    pub fn observe(&self, provider: &ProviderId, revision: &ProviderKeyRevision, status: u64, outcome: ModelCallOutcome, response_health: Option<ProviderKeyHealth>) {
        let health = if outcome == ModelCallOutcome::UpstreamError { response_health.or_else(|| provider_health::classify(status, outcome)) } else { provider_health::classify(status, outcome) };
        let Some(health) = health else { return };
        self.record_health(provider, revision, health);
    }

    fn record_health(&self, provider: &ProviderId, revision: &ProviderKeyRevision, health: ProviderKeyHealth) {
        let result = (|| {
            let conn = open_db(&self.db)?;
            provider_health::init(&conn)?;
            provider_health::observe(&conn, provider, &revision.0, health)?;
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
        })();
        if result.is_err() {
            eprintln!("provider health could not be recorded for {provider}");
        }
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

/// Reads only `a2a/<A2aName>/token`, kept in its own table; the hub's outbound A2A client holds it.
pub struct A2aSecrets {
    db: PathBuf,
}

impl A2aSecrets {
    pub fn new(db: &Path) -> Self {
        Self { db: db.to_path_buf() }
    }

    pub fn token(&self, agent: &A2aName) -> Option<String> {
        let conn = open_db(&self.db).ok()?;
        conn.query_row("SELECT token FROM a2a_secrets WHERE agent = ?", [agent.as_str()], |r| r.get(0)).optional().ok().flatten()
    }
}

pub fn open(db: &Path) -> Result<(ProviderSecrets, McpSecrets), SecretsError> {
    open_db(db).map_err(|e| SecretsError(e.to_string()))?;
    Ok((ProviderSecrets { db: db.to_path_buf() }, McpSecrets { db: db.to_path_buf() }))
}

/// A secret name is `provider/<ProviderId>`, `mcp/<McpServerName>/<EnvName>`, `a2a/<A2aName>/token`
/// or `github/token` (the mirror's push token, M4 §1.8).
pub fn valid_name(name: &str) -> bool {
    let parts: Vec<&str> = name.split('/').collect();
    match parts.as_slice() {
        ["provider", p] => ProviderId::parse(*p).is_ok(),
        ["mcp", s, v] => McpServerName::parse(*s).is_ok() && EnvName::parse(*v).is_ok(),
        ["a2a", a, "token"] => A2aName::parse(*a).is_ok(),
        ["github", "token"] => true,
        _ => false,
    }
}

/// `alethio-node secrets set`: the node's local user writes one secret.
pub fn set(db: &Path, name: &str, value: &str) -> Result<(), SecretsError> {
    if !valid_name(name) {
        return Err(SecretsError(format!("secret name must be provider/<id>, mcp/<server>/<VAR> a2a/<agent>/token or github/token, got {name:?}")));
    }
    let mut conn = open_db(db).map_err(|e| SecretsError(e.to_string()))?;
    if let ["a2a", agent, "token"] = name.split('/').collect::<Vec<_>>().as_slice() {
        conn.execute(
            "INSERT INTO a2a_secrets(agent, token, updated_at) VALUES (?, ?, ?) ON CONFLICT(agent) DO UPDATE SET token = excluded.token, updated_at = excluded.updated_at",
            [*agent, value, &now_rfc3339()],
        )
        .map_err(|e| SecretsError(e.to_string()))?;
        return Ok(());
    }
    provider_health::init(&conn).map_err(|e| SecretsError(e.to_string()))?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| SecretsError(e.to_string()))?;
    tx.execute(
        "INSERT INTO secrets(name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        [name, value, &now_rfc3339()],
    )
    .map_err(|e| SecretsError(e.to_string()))?;
    if let Some(provider) = name.strip_prefix("provider/") {
        provider_health::reset(&tx, &ProviderId::parse(provider).expect("validated provider name")).map_err(|e| SecretsError(e.to_string()))?;
    }
    tx.commit().map_err(|e| SecretsError(e.to_string()))?;
    Ok(())
}

pub fn delete_provider(db: &Path, provider: &ProviderId) -> Result<(), SecretsError> {
    let mut conn = open_db(db).map_err(|e| SecretsError(e.to_string()))?;
    provider_health::init(&conn).map_err(|e| SecretsError(e.to_string()))?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| SecretsError(e.to_string()))?;
    tx.execute("DELETE FROM secrets WHERE name = ?", [format!("provider/{provider}")]).map_err(|e| SecretsError(e.to_string()))?;
    tx.execute("DELETE FROM provider_key_health WHERE provider = ?", [provider.as_str()]).map_err(|e| SecretsError(e.to_string()))?;
    tx.commit().map_err(|e| SecretsError(e.to_string()))?;
    Ok(())
}

pub fn providers(db: &Path) -> Result<Vec<ProviderKeyView>, SecretsError> {
    let conn = open_db(db).map_err(|e| SecretsError(e.to_string()))?;
    provider_health::init(&conn).map_err(|e| SecretsError(e.to_string()))?;
    let mut stmt = conn.prepare("SELECT substr(name, 10), health FROM secrets LEFT JOIN provider_key_health ON provider = substr(name, 10) WHERE name GLOB 'provider/*' ORDER BY name").map_err(|e| SecretsError(e.to_string()))?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))).map_err(|e| SecretsError(e.to_string()))?;
    rows.map(|row| {
        let (id, health) = row.map_err(|e| SecretsError(e.to_string()))?;
        let provider = ProviderId::parse(id).map_err(|e| SecretsError(e.to_string()))?;
        let health = health.and_then(|s| serde_json::from_value(serde_json::Value::String(s)).ok()).unwrap_or(ProviderKeyHealth::Unchecked);
        Ok(ProviderKeyView { provider, set: true, health })
    }).collect()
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
    fn provider_key_status_tracks_only_the_current_credential() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("node.sqlite");
        let id = ProviderId::parse("deepseek").unwrap();
        set(&db, "provider/deepseek", "old-secret").unwrap();
        let (provider, _) = open(&db).unwrap();
        let old = provider.credential(&id).unwrap();
        let health = || providers(&db).unwrap().into_iter().find(|p| p.provider == id).unwrap().health;
        assert_eq!(health(), ProviderKeyHealth::Unchecked);
        provider.observe(&id, &old.revision, 402, ModelCallOutcome::UpstreamError, None);
        assert_eq!(health(), ProviderKeyHealth::Billing);
        set(&db, "provider/deepseek", "replacement-secret").unwrap();
        assert_eq!(health(), ProviderKeyHealth::Unchecked);
        provider.observe(&id, &old.revision, 401, ModelCallOutcome::UpstreamError, None);
        assert_eq!(health(), ProviderKeyHealth::Unchecked, "an old request must not flag the replacement key");
        let current = provider.credential(&id).unwrap();
        assert_eq!(current.key, "replacement-secret");
        for (status, expected) in [(401, ProviderKeyHealth::Authentication), (429, ProviderKeyHealth::RateLimited), (503, ProviderKeyHealth::Unavailable)] {
            provider.observe(&id, &current.revision, status, ModelCallOutcome::UpstreamError, None);
            assert_eq!(health(), expected);
        }
        provider.observe(&id, &current.revision, 200, ModelCallOutcome::Ok, None);
        assert_eq!(health(), ProviderKeyHealth::Ready);
        provider.observe(&id, &current.revision, 403, ModelCallOutcome::UpstreamError, provider_response_health(403, &serde_json::json!({"error":{"message":"do not store this provider message", "metadata":{"limit_source":"openrouter_key_limit"}}})));
        assert_eq!(health(), ProviderKeyHealth::Billing);
        provider.observe(&id, &current.revision, 403, ModelCallOutcome::UpstreamError, None);
        assert_eq!(health(), ProviderKeyHealth::Billing, "a generic finish does not replace a specific provider budget flag");
        provider.observe(&id, &current.revision, 200, ModelCallOutcome::Ok, None);
        provider.observe(&id, &current.revision, 403, ModelCallOutcome::UpstreamError, provider_response_health(403, &serde_json::json!({"error":{"message":"budget limit exceeded", "metadata":{"limit_source":"invented"}}})));
        assert_eq!(health(), ProviderKeyHealth::Ready, "human messages and unknown metadata do not classify billing");
        for outcome in [ModelCallOutcome::RejectedBudget, ModelCallOutcome::RejectedLimit, ModelCallOutcome::RejectedScope, ModelCallOutcome::RejectedRevoked, ModelCallOutcome::RejectedPeer, ModelCallOutcome::GatewayError] {
            provider.observe(&id, &current.revision, 429, outcome, None);
            assert_eq!(health(), ProviderKeyHealth::Ready, "local refusal must not flag a provider");
        }
        let view = serde_json::to_string(&providers(&db).unwrap()).unwrap();
        assert_eq!(view, r#"[{"provider":"deepseek","set":true,"health":"ready"}]"#);
        assert!(!view.contains("secret"));
        delete_provider(&db, &id).unwrap();
        assert!(provider.credential(&id).is_none());
        provider.observe(&id, &current.revision, 402, ModelCallOutcome::UpstreamError, None);
        assert!(providers(&db).unwrap().is_empty(), "an in-flight result must not restore a deleted key");
        set(&db, "provider/deepseek", "replacement-secret").unwrap();
        provider.observe(&id, &current.revision, 401, ModelCallOutcome::UpstreamError, None);
        assert_eq!(health(), ProviderKeyHealth::Unchecked, "reusing a value still creates a new credential revision");
    }

    #[test]
    fn provider_key_delete_is_idempotent_and_preserves_other_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("node.sqlite");
        set(&db, "provider/deepseek", "deepseek-secret").unwrap();
        set(&db, "provider/openrouter", "openrouter-secret").unwrap();
        set(&db, "mcp/tickets/TICKET_SECRET", "ticket-secret").unwrap();
        let id = ProviderId::parse("deepseek").unwrap();
        delete_provider(&db, &id).unwrap();
        delete_provider(&db, &id).unwrap();
        assert_eq!(names(&db), ["mcp/tickets/TICKET_SECRET", "provider/openrouter"]);
        let (provider, mcp) = open(&db).unwrap();
        assert_eq!(provider.get(&ProviderId::parse("openrouter").unwrap()).as_deref(), Some("openrouter-secret"));
        assert_eq!(mcp.get(&McpServerName::parse("tickets").unwrap(), &EnvName::parse("TICKET_SECRET").unwrap()).as_deref(), Some("ticket-secret"));
    }

    #[test]
    fn legacy_saved_keys_start_unchecked_without_being_rewritten() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("node.sqlite");
        let conn = open_db(&db).unwrap();
        conn.execute("INSERT INTO secrets(name,value,updated_at) VALUES ('provider/deepseek','legacy-secret','before-health')", []).unwrap();
        let id = ProviderId::parse("deepseek").unwrap();
        assert_eq!(providers(&db).unwrap()[0].health, ProviderKeyHealth::Unchecked);
        let (provider, _) = open(&db).unwrap();
        let credential = provider.credential(&id).unwrap();
        assert_eq!(credential.key, "legacy-secret");
        provider.observe(&id, &credential.revision, 402, ModelCallOutcome::UpstreamError, None);
        assert_eq!(providers(&db).unwrap()[0].health, ProviderKeyHealth::Billing);
        assert_eq!(conn.query_row("SELECT updated_at FROM secrets WHERE name='provider/deepseek'", [], |r| r.get::<_, String>(0)).unwrap(), "before-health");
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

/// Every stored secret's name, never a value (`secrets list`).
pub fn names(db: &Path) -> Vec<String> {
    let Ok(conn) = crate::outbox::open_db(db) else { return vec![] };
    let Ok(mut stmt) = conn.prepare("SELECT name FROM secrets UNION ALL SELECT 'a2a/' || agent || '/token' FROM a2a_secrets ORDER BY 1") else { return vec![] };
    stmt.query_map([], |r| r.get::<_, String>(0)).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
}

/// Every stored secret value, for the redactor. Values never leave this process otherwise.
pub fn all_values(db: &Path) -> Vec<String> {
    let Ok(conn) = crate::outbox::open_db(db) else { return vec![] };
    let Ok(mut stmt) = conn.prepare("SELECT value FROM secrets UNION ALL SELECT token FROM a2a_secrets") else { return vec![] };
    stmt.query_map([], |r| r.get::<_, String>(0)).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
}

/// Carry-over (g): a secret set after `serve` started reaches the redactor by exact value. Polls
/// `PRAGMA data_version`, which moves when another connection (the `secrets set` process)
/// commits, and re-reads every value when it does.
pub fn watch(db: &Path, redactor: std::sync::Arc<crate::redact::Redactor>, every: std::time::Duration) -> tokio::task::JoinHandle<()> {
    let db = db.to_path_buf();
    tokio::spawn(async move {
        let Ok(conn) = crate::outbox::open_db(&db) else { return };
        let version = |c: &rusqlite::Connection| c.query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0)).ok();
        let mut seen = version(&conn);
        loop {
            tokio::time::sleep(every).await;
            let now = version(&conn);
            if now != seen {
                seen = now;
                for v in all_values(&db) {
                    redactor.add(&v);
                }
            }
        }
    })
}

/// `github/token`, read only by the mirror job.
pub fn github_token(db: &Path) -> Option<String> {
    read(db, "github/token")
}
