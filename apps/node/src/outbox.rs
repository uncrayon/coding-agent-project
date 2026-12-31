//! `node.sqlite` (§1.7): identity, the outbox, jobs seen, local sessions, pending checkpoints
//! and the node's settings (M5.2 §1.6). An event gets its `node_seq` in the same transaction that writes it to the
//! outbox, so a crash never leaves a sent event without a row.

use std::fs::OpenOptions;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::Mutex;

use alethio_protocol::{AckEntry, Actor, EventBody, EventId, JobResult, NodeEvent, NodeId, NodeSeq, Seq, SessionId};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use tokio::sync::Notify;

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS identity(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS outbox(eid TEXT PRIMARY KEY, session TEXT, node_seq INTEGER, body TEXT,
  created_at TEXT, acked_seq INTEGER, UNIQUE(session, node_seq));
CREATE TABLE IF NOT EXISTS jobs_seen(eid TEXT PRIMARY KEY, session TEXT, seq INTEGER, done_at TEXT);
CREATE TABLE IF NOT EXISTS jobs_refused(eid TEXT PRIMARY KEY, reason TEXT);
CREATE TABLE IF NOT EXISTS sessions(session TEXT PRIMARY KEY, acp_session_id TEXT, worktree TEXT, branch TEXT,
  harness TEXT, model TEXT, state TEXT, adapter_pgid INTEGER, adapter_start_time TEXT, last_checkpoint TEXT);
CREATE TABLE IF NOT EXISTS pending_checkpoint(session TEXT PRIMARY KEY, status_eid TEXT, stop_reason TEXT, state TEXT);
CREATE TABLE IF NOT EXISTS secrets(name TEXT PRIMARY KEY CHECK (name GLOB 'provider/*' OR name GLOB 'mcp/*/*'), value TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS a2a_secrets(agent TEXT PRIMARY KEY, token TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS mcp_trust(server TEXT, launch_sha256 TEXT, trusted_at TEXT, PRIMARY KEY (server, launch_sha256));
CREATE TABLE IF NOT EXISTS last_registry(id INTEGER PRIMARY KEY CHECK (id = 1), snapshot TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
";

pub fn now_rfc3339() -> String {
    time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339).expect("utc formats")
}

/// An event the node is about to log. The store assigns `node_seq` and `ts`.
#[derive(Clone, Debug)]
pub struct Draft {
    pub eid: EventId,
    pub actor: Actor,
    pub causation_id: Option<EventId>,
    pub body: EventBody,
}

/// What `enroll` records and `serve` reads.
#[derive(Clone, Debug)]
pub struct Identity {
    pub node: NodeId,
    pub token: String,
    pub cp_url: String,
    pub name: String,
    pub work_root: String,
    pub node_bin: String,
    pub harness_dir: String,
    pub claude_bin: String,
    /// Comma-separated models offered in `hello`.
    pub models: String,
}

/// One row of the local `sessions` table.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SessionRow {
    pub session: String,
    pub acp_session_id: Option<String>,
    pub worktree: String,
    pub branch: String,
    pub harness: String,
    pub model: String,
    pub state: String,
    pub adapter_pgid: Option<i64>,
    pub adapter_start_time: Option<String>,
    pub last_checkpoint: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PendingCheckpoint {
    pub session: SessionId,
    pub status_eid: EventId,
    pub stop_reason: Option<String>,
    pub state: String,
}

pub struct Store {
    conn: Mutex<Connection>,
    node: NodeId,
    /// Every draft passes it before it is written (carry-over b).
    pub redactor: std::sync::Arc<crate::redact::Redactor>,
    /// Signalled after every outbox append, so the connector sends without polling.
    pub appended: Notify,
}

pub fn open_db(path: &Path) -> Result<Connection> {
    OpenOptions::new().create(true).append(true).mode(0o600).open(path)?;
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    conn.execute_batch(SCHEMA)?;
    Ok(conn)
}

/// One row of the `settings` table (M5.2 §1.6), `None` when the key was never set.
pub fn read_setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn.query_row("SELECT value FROM settings WHERE key = ?", [key], |r| r.get(0)).optional()?)
}

pub fn write_setting(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute("INSERT INTO settings(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params![key, value])?;
    Ok(())
}

pub fn read_identity(conn: &Connection) -> Result<Option<Identity>> {
    let get = |k: &str| -> Result<Option<String>> {
        Ok(conn.query_row("SELECT value FROM identity WHERE key = ?", [k], |r| r.get(0)).optional()?)
    };
    let Some(node) = get("node")? else { return Ok(None) };
    let need = |k: &str| -> Result<String> { get(k)?.ok_or_else(|| format!("identity lacks {k}").into()) };
    Ok(Some(Identity {
        node: NodeId::parse(node)?,
        token: need("token")?,
        cp_url: need("cp_url")?,
        name: need("name")?,
        work_root: need("work_root")?,
        node_bin: need("node_bin")?,
        harness_dir: need("harness_dir")?,
        claude_bin: need("claude_bin")?,
        models: need("models")?,
    }))
}

pub fn write_identity(conn: &Connection, id: &Identity) -> Result<()> {
    let rows = [
        ("node", id.node.as_str()),
        ("token", &id.token),
        ("cp_url", &id.cp_url),
        ("name", &id.name),
        ("work_root", &id.work_root),
        ("node_bin", &id.node_bin),
        ("harness_dir", &id.harness_dir),
        ("claude_bin", &id.claude_bin),
        ("models", &id.models),
    ];
    // One transaction, so `identity` run while `enroll` writes sees all of it or none.
    let tx = conn.unchecked_transaction()?;
    for (k, v) in rows {
        tx.execute("INSERT INTO identity(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [k, v])?;
    }
    tx.commit()?;
    Ok(())
}

impl Store {
    pub fn open(path: &Path, node: NodeId) -> Result<Self> {
        Ok(Self { conn: Mutex::new(open_db(path)?), node, appended: Notify::new(), redactor: Default::default() })
    }

    pub fn node(&self) -> &NodeId {
        &self.node
    }

    pub fn load_gateway_lease(&self, root: &SessionId) -> Result<Option<String>> {
        read_setting(&self.conn.lock().unwrap(), &format!("gateway_lease/{root}"))
    }

    pub fn save_gateway_lease(&self, root: &SessionId, state: &str) -> Result<()> {
        write_setting(&self.conn.lock().unwrap(), &format!("gateway_lease/{root}"), state)
    }

    pub fn load_gateway_fence(&self, session: &SessionId) -> Result<Option<String>> {
        read_setting(&self.conn.lock().unwrap(), &format!("gateway_fence/{session}"))
    }

    pub fn save_gateway_fence(&self, session: &SessionId, state: &str) -> Result<()> {
        write_setting(&self.conn.lock().unwrap(), &format!("gateway_fence/{session}"), state)
    }

    /// The registry snapshot of the last `start_session` job, for `alethio-node mcp list`.
    pub fn put_last_registry(&self, snapshot_json: &str) -> Result<()> {
        self.conn.lock().unwrap().execute("INSERT OR REPLACE INTO last_registry(id, snapshot) VALUES (1, ?)", [snapshot_json])?;
        Ok(())
    }

    pub fn mint_eid(&self) -> EventId {
        EventId::parse(format!("{}/ev_{}", self.node, ulid::Ulid::generate())).expect("node id prefix is valid")
    }

    pub fn identity(&self) -> Result<Option<Identity>> {
        read_identity(&self.conn.lock().unwrap())
    }

    /// Writes `drafts` with the next `node_seq`s of `session`, plus whatever `extra` writes,
    /// in one transaction.
    pub fn append_with(
        &self,
        session: &SessionId,
        drafts: Vec<Draft>,
        extra: impl FnOnce(&Transaction) -> rusqlite::Result<()>,
    ) -> Result<Vec<NodeEvent>> {
        let mut conn = self.conn.lock().unwrap();
        // Immediate: other connections (the URL map, secrets) write this file, and a deferred
        // transaction that read first gets SQLITE_BUSY at its first write without the busy wait.
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let last: i64 =
            tx.query_row("SELECT coalesce(max(node_seq), 0) FROM outbox WHERE session = ?", [session.as_str()], |r| r.get(0))?;
        let ts = now_rfc3339();
        let mut out = Vec::with_capacity(drafts.len());
        for (i, mut d) in drafts.into_iter().enumerate() {
            let n = self.redactor.scrub(&mut d.body);
            if n > 0 {
                eprintln!("outbox: redacted {n} span(s) in a {} event of {session}", d.body.type_name());
            }
            let ev = NodeEvent {
                v: 1,
                eid: d.eid,
                ts: ts.clone(),
                actor: d.actor,
                causation_id: d.causation_id,
                node_seq: Some(NodeSeq(last as u64 + 1 + i as u64)),
                body: d.body,
            };
            tx.execute(
                "INSERT INTO outbox(eid, session, node_seq, body, created_at, acked_seq) VALUES (?, ?, ?, ?, ?, NULL)",
                params![ev.eid.as_str(), session.as_str(), last + 1 + i as i64, serde_json::to_string(&ev)?, ts],
            )?;
            out.push(ev);
        }
        extra(&tx)?;
        tx.commit()?;
        drop(conn);
        self.appended.notify_one();
        Ok(out)
    }

    pub fn append(&self, session: &SessionId, drafts: Vec<Draft>) -> Result<Vec<NodeEvent>> {
        self.append_with(session, drafts, |_| Ok(()))
    }

    /// The oldest unacked events of `session` in `node_seq` order, as stored JSON, within
    /// the frame limits.
    pub fn unacked_batch(&self, session: &SessionId, max_events: usize, max_bytes: usize) -> Result<Vec<(EventId, String)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT eid, body FROM outbox WHERE session = ? AND acked_seq IS NULL ORDER BY node_seq LIMIT ?",
        )?;
        let rows = stmt.query_map(params![session.as_str(), max_events as i64], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut out = Vec::new();
        let mut bytes = 0;
        for row in rows {
            let (eid, body) = row?;
            if !out.is_empty() && bytes + body.len() + 1 > max_bytes {
                break;
            }
            bytes += body.len() + 1;
            out.push((EventId::parse(eid)?, body));
        }
        Ok(out)
    }

    pub fn sessions_with_unacked(&self) -> Result<Vec<SessionId>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached("SELECT DISTINCT session FROM outbox WHERE acked_seq IS NULL ORDER BY session")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.map(|r| Ok(SessionId::parse(r?)?)).collect()
    }

    pub fn pending_count(&self) -> Result<u64> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.query_row("SELECT count(*) FROM outbox WHERE acked_seq IS NULL", [], |r| r.get::<_, i64>(0))? as u64)
    }

    pub fn ack(&self, acks: &[AckEntry]) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for a in acks {
            tx.execute("UPDATE outbox SET acked_seq = ? WHERE eid = ?", params![a.seq.0 as i64, a.eid.as_str()])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Marks every row of `session` from `from` on as unacked. False when no row has `from`.
    pub fn unack_from(&self, session: &SessionId, from: NodeSeq) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("UPDATE outbox SET acked_seq = NULL WHERE session = ? AND node_seq >= ?", params![session.as_str(), from.0 as i64])?;
        let has: bool = conn.query_row("SELECT count(*) FROM outbox WHERE session = ? AND node_seq = ?", params![session.as_str(), from.0 as i64], |r| r.get::<_, i64>(0))? == 1;
        Ok(n > 0 && has)
    }

    /// What the job was answered, `None` when it never ran.
    pub fn job_seen(&self, eid: &EventId) -> Result<Option<JobResult>> {
        let conn = self.conn.lock().unwrap();
        let reason: Option<Option<String>> = conn
            .query_row("SELECT r.reason FROM jobs_seen s LEFT JOIN jobs_refused r USING (eid) WHERE s.eid = ?", [eid.as_str()], |r| r.get(0))
            .optional()?;
        Ok(reason.map(|r| r.map_or(JobResult::Ok, |reason| JobResult::Failed { reason })))
    }

    pub fn record_job(&self, eid: &EventId, session: &SessionId, seq: Seq, result: &JobResult) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT OR IGNORE INTO jobs_seen(eid, session, seq, done_at) VALUES (?, ?, ?, ?)",
            params![eid.as_str(), session.as_str(), seq.0 as i64, now_rfc3339()],
        )?;
        if let JobResult::Failed { reason } = result {
            tx.execute("INSERT OR IGNORE INTO jobs_refused(eid, reason) VALUES (?, ?)", params![eid.as_str(), reason])?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn session(&self, session: &SessionId) -> Result<Option<SessionRow>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row(
                "SELECT session, acp_session_id, worktree, branch, harness, model, state, adapter_pgid, adapter_start_time, last_checkpoint FROM sessions WHERE session = ?",
                [session.as_str()],
                session_row,
            )
            .optional()?)
    }

    pub fn sessions_in_states(&self, states: &[&str]) -> Result<Vec<SessionRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT session, acp_session_id, worktree, branch, harness, model, state, adapter_pgid, adapter_start_time, last_checkpoint FROM sessions ORDER BY session",
        )?;
        let rows = stmt.query_map([], session_row)?;
        let mut out = Vec::new();
        for r in rows {
            let r = r?;
            if states.contains(&r.state.as_str()) {
                out.push(r);
            }
        }
        Ok(out)
    }

    pub fn put_session(&self, row: &SessionRow) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        put_session(&conn, row)?;
        Ok(())
    }

    pub fn set_session_state(&self, session: &SessionId, state: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("UPDATE sessions SET state = ? WHERE session = ?", [state, session.as_str()])?;
        Ok(())
    }

    pub fn set_adapter(&self, session: &SessionId, pgid: Option<i64>, start_time: Option<&str>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE sessions SET adapter_pgid = ?, adapter_start_time = ? WHERE session = ?",
            params![pgid, start_time, session.as_str()],
        )?;
        Ok(())
    }

    pub fn set_acp_session(&self, session: &SessionId, acp: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("UPDATE sessions SET acp_session_id = ? WHERE session = ?", [acp, session.as_str()])?;
        Ok(())
    }

    /// Records the commit a session's worktree started from, unless one is already recorded.
    pub fn set_last_checkpoint(&self, session: &SessionId, commit: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("UPDATE sessions SET last_checkpoint = coalesce(last_checkpoint, ?) WHERE session = ?", [commit, session.as_str()])?;
        Ok(())
    }

    pub fn put_pending_checkpoint(&self, p: &PendingCheckpoint) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO pending_checkpoint(session, status_eid, stop_reason, state) VALUES (?, ?, ?, ?)",
            params![p.session.as_str(), p.status_eid.as_str(), p.stop_reason, p.state],
        )?;
        Ok(())
    }

    pub fn pending_checkpoints(&self) -> Result<Vec<PendingCheckpoint>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT session, status_eid, stop_reason, state FROM pending_checkpoint ORDER BY session")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, String>(3)?))
        })?;
        let mut out = Vec::new();
        for r in rows {
            let (s, e, stop_reason, state) = r?;
            out.push(PendingCheckpoint { session: SessionId::parse(s)?, status_eid: EventId::parse(e)?, stop_reason, state });
        }
        Ok(out)
    }

    /// Every stored event of `session`, in `node_seq` order (tests and recovery).
    pub fn events(&self, session: &SessionId) -> Result<Vec<NodeEvent>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT body FROM outbox WHERE session = ? ORDER BY node_seq")?;
        let rows = stmt.query_map([session.as_str()], |r| r.get::<_, String>(0))?;
        rows.map(|r| Ok(alethio_protocol::parse_json::<NodeEvent>(&r?)?)).collect()
    }
}

fn session_row(r: &rusqlite::Row) -> rusqlite::Result<SessionRow> {
    Ok(SessionRow {
        session: r.get(0)?,
        acp_session_id: r.get(1)?,
        worktree: r.get(2)?,
        branch: r.get(3)?,
        harness: r.get(4)?,
        model: r.get(5)?,
        state: r.get(6)?,
        adapter_pgid: r.get(7)?,
        adapter_start_time: r.get(8)?,
        last_checkpoint: r.get(9)?,
    })
}

pub fn put_session(conn: &Connection, row: &SessionRow) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO sessions(session, acp_session_id, worktree, branch, harness, model, state, adapter_pgid, adapter_start_time, last_checkpoint)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            row.session,
            row.acp_session_id,
            row.worktree,
            row.branch,
            row.harness,
            row.model,
            row.state,
            row.adapter_pgid,
            row.adapter_start_time,
            row.last_checkpoint
        ],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `node.sqlite`'s schema as M5.1 (d03b2be) made it.
    const M5_1_SCHEMA: &str = "
CREATE TABLE identity(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE outbox(eid TEXT PRIMARY KEY, session TEXT, node_seq INTEGER, body TEXT,
  created_at TEXT, acked_seq INTEGER, UNIQUE(session, node_seq));
CREATE TABLE jobs_seen(eid TEXT PRIMARY KEY, session TEXT, seq INTEGER, done_at TEXT);
CREATE TABLE sessions(session TEXT PRIMARY KEY, acp_session_id TEXT, worktree TEXT, branch TEXT,
  harness TEXT, model TEXT, state TEXT, adapter_pgid INTEGER, adapter_start_time TEXT, last_checkpoint TEXT);
CREATE TABLE pending_checkpoint(session TEXT PRIMARY KEY, status_eid TEXT, stop_reason TEXT, state TEXT);
CREATE TABLE secrets(name TEXT PRIMARY KEY CHECK (name GLOB 'provider/*' OR name GLOB 'mcp/*/*'), value TEXT, updated_at TEXT);
CREATE TABLE a2a_secrets(agent TEXT PRIMARY KEY, token TEXT, updated_at TEXT);
CREATE TABLE mcp_trust(server TEXT, launch_sha256 TEXT, trusted_at TEXT, PRIMARY KEY (server, launch_sha256));
CREATE TABLE last_registry(id INTEGER PRIMARY KEY CHECK (id = 1), snapshot TEXT);
INSERT INTO identity VALUES ('node', 'node:01JZ0000000000000000000000'), ('token', 'node-token-for-tests'),
  ('cp_url', 'http://127.0.0.1:9'), ('name', 'mac'), ('work_root', '/w'), ('node_bin', '/n'),
  ('harness_dir', '/h'), ('claude_bin', 'none'), ('models', 'deepseek-flash');
INSERT INTO sessions(session, worktree, branch, harness, model, state) VALUES ('session:S1', '/w/S1', 'b', 'codex', 'deepseek-flash', 'idle');
";

    #[test]
    fn an_m5_1_node_sqlite_opens_and_gains_settings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node.sqlite");
        Connection::open(&path).unwrap().execute_batch(M5_1_SCHEMA).unwrap();
        let conn = open_db(&path).unwrap();
        let id = read_identity(&conn).unwrap().unwrap();
        assert_eq!((id.node.as_str(), id.models.as_str()), ("node:01JZ0000000000000000000000", "deepseek-flash"));
        let state: String = conn.query_row("SELECT state FROM sessions WHERE session = 'session:S1'", [], |r| r.get(0)).unwrap();
        assert_eq!(state, "idle");
        let columns: Vec<String> = conn.prepare("SELECT name FROM pragma_table_info('settings')").unwrap().query_map([], |r| r.get(0)).unwrap().map(|c| c.unwrap()).collect();
        assert_eq!(columns, ["key", "value"]);
        conn.execute("INSERT INTO settings(key, value) VALUES ('logins_off', '[\"openai\"]')", []).unwrap();
        drop(conn);
        let again = open_db(&path).unwrap();
        let off: String = again.query_row("SELECT value FROM settings WHERE key = 'logins_off'", [], |r| r.get(0)).unwrap();
        assert_eq!(off, "[\"openai\"]");
    }
}
