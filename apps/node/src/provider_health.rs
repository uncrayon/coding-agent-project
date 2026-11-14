use alethio_protocol::{ModelCallOutcome, ProviderId, ProviderKeyHealth};
use rusqlite::{Connection, OptionalExtension, params};

pub(super) fn init(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS provider_key_health(provider TEXT PRIMARY KEY, revision TEXT NOT NULL, health TEXT NOT NULL)")
}

pub(super) fn reset(conn: &Connection, provider: &ProviderId) -> rusqlite::Result<String> {
    let revision = ulid::Ulid::generate().to_string();
    conn.execute("INSERT INTO provider_key_health(provider, revision, health) VALUES (?, ?, 'unchecked') ON CONFLICT(provider) DO UPDATE SET revision = excluded.revision, health = 'unchecked'", params![provider.as_str(), revision])?;
    Ok(revision)
}

pub(super) fn revision(conn: &Connection, provider: &ProviderId) -> rusqlite::Result<String> {
    match conn.query_row("SELECT revision FROM provider_key_health WHERE provider = ?", [provider.as_str()], |r| r.get(0)).optional()? {
        Some(revision) => Ok(revision),
        None => reset(conn, provider),
    }
}

pub(super) fn observe(conn: &Connection, provider: &ProviderId, revision: &str, health: ProviderKeyHealth) -> rusqlite::Result<()> {
    let health = serde_json::to_value(health).expect("health enum serializes");
    conn.execute("UPDATE provider_key_health SET health = ? WHERE provider = ? AND revision = ? AND EXISTS (SELECT 1 FROM secrets WHERE name = 'provider/' || ?)", params![health.as_str().expect("health is a string"), provider.as_str(), revision, provider.as_str()])?;
    Ok(())
}

pub(super) fn classify(status: u64, outcome: ModelCallOutcome) -> Option<ProviderKeyHealth> {
    match outcome {
        ModelCallOutcome::Ok if (200..300).contains(&status) => Some(ProviderKeyHealth::Ready),
        ModelCallOutcome::UpstreamError => match status {
            401 => Some(ProviderKeyHealth::Authentication),
            402 => Some(ProviderKeyHealth::Billing),
            429 => Some(ProviderKeyHealth::RateLimited),
            0 | 500..=599 => Some(ProviderKeyHealth::Unavailable),
            _ => None,
        },
        ModelCallOutcome::GatewayError if status == 0 => Some(ProviderKeyHealth::Unavailable),
        ModelCallOutcome::Ok | ModelCallOutcome::ClientAborted | ModelCallOutcome::GatewayError | ModelCallOutcome::RejectedRevoked | ModelCallOutcome::RejectedLimit | ModelCallOutcome::RejectedBudget | ModelCallOutcome::RejectedScope | ModelCallOutcome::RejectedPeer => None,
    }
}

pub(super) fn response(status: u64, body: &serde_json::Value) -> Option<ProviderKeyHealth> {
    if status == 403 && matches!(body["error"]["metadata"]["limit_source"].as_str(), Some("openrouter_guardrail_budget" | "openrouter_workspace_budget" | "openrouter_key_limit")) {
        return Some(ProviderKeyHealth::Billing);
    }
    None
}
