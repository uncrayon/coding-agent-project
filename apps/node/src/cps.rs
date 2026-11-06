//! The node's per-deployment URL map (docs/M4-PLAN.md §1.10): `cps(cp, url, source, last_ok_at)` in
//! node.sqlite, written only by the connector (and `alethio-node endpoints set`). The enrollment
//! URL and a URL set by hand are never overwritten by `welcome.endpoints`, because the same
//! deployment can have another URL from inside this node's network.

use std::path::Path;
use std::sync::Mutex;

use alethio_protocol::{CpEndpoint, CpId};
use rusqlite::{Connection, OptionalExtension as _, params};

use crate::connector::connect_url;
use crate::outbox::{Result, open_db};
use crate::tokens::lock_recover;

/// Where a row's URL came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Enroll,
    Welcome,
    Manual,
}

impl Source {
    fn as_str(self) -> &'static str {
        match self {
            Self::Enroll => "enroll",
            Self::Welcome => "welcome",
            Self::Manual => "manual",
        }
    }
}

pub struct CpUrls {
    conn: Mutex<Connection>,
    /// The URL the node enrolled with, used until a welcome names its deployment.
    enrolled: String,
}

impl CpUrls {
    pub fn open(db: &Path, enrolled: &str) -> Result<Self> {
        let conn = open_db(db)?;
        conn.execute_batch("CREATE TABLE IF NOT EXISTS cps(cp TEXT PRIMARY KEY, url TEXT NOT NULL, source TEXT NOT NULL, last_ok_at TEXT)")?;
        Ok(CpUrls { conn: Mutex::new(conn), enrolled: enrolled.to_string() })
    }

    fn put(&self, cp: &CpId, url: &str, source: Source, overwrite: bool) {
        let conn = lock_recover(&self.conn);
        let sql = if overwrite {
            "INSERT INTO cps(cp, url, source) VALUES (?1, ?2, ?3) ON CONFLICT(cp) DO UPDATE SET url = excluded.url, source = excluded.source"
        } else {
            "INSERT INTO cps(cp, url, source) VALUES (?1, ?2, ?3) ON CONFLICT(cp) DO NOTHING"
        };
        if let Err(e) = conn.execute(sql, params![cp.as_str(), url, source.as_str()]) {
            eprintln!("cps: {e}");
        }
    }

    /// A welcome from the deployment at `url`: it is `cp`, and `endpoints` are the others' public
    /// URLs. Existing rows keep their URL, except that a welcome over the enrollment URL takes the
    /// row: this node reaches that deployment there, whatever URL the others publish for it.
    pub fn on_welcome(&self, url: &str, cp: &CpId, endpoints: &[CpEndpoint]) {
        let enrolled = url == self.enrolled;
        self.put(cp, url, if enrolled { Source::Enroll } else { Source::Welcome }, enrolled);
        for e in endpoints {
            self.put(&e.cp, &e.url, Source::Welcome, false);
        }
        let now = time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339).unwrap_or_default();
        let _ = lock_recover(&self.conn).execute("UPDATE cps SET last_ok_at = ?1 WHERE cp = ?2", params![now, cp.as_str()]);
    }

    /// A `moved` frame naming `to`'s public URL. An existing row keeps its URL, as with a welcome.
    pub fn on_moved(&self, to: &CpId, url: &str) {
        if connect_url(url).is_ok() {
            self.put(to, url, Source::Welcome, false);
        }
    }

    /// `alethio-node endpoints set <cp> <url>`.
    pub fn set(&self, cp: &CpId, url: &str) {
        self.put(cp, url, Source::Manual, true);
    }

    pub fn url(&self, cp: &CpId) -> Option<String> {
        lock_recover(&self.conn).query_row("SELECT url FROM cps WHERE cp = ?", [cp.as_str()], |r| r.get(0)).optional().ok().flatten()
    }

    /// Every row as `(cp, url, source)`, for `endpoints list` and tests.
    pub fn rows(&self) -> Vec<(String, String, String)> {
        let conn = lock_recover(&self.conn);
        let Ok(mut stmt) = conn.prepare("SELECT cp, url, source FROM cps ORDER BY cp") else { return vec![] };
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map(|rows| rows.filter_map(|r| r.ok()).collect()).unwrap_or_default()
    }

    /// The reconnect order: every known deployment by last success, newest first, then the
    /// enrollment URL if no row holds it. `None` names a URL whose deployment is not yet known.
    pub fn order(&self) -> Vec<(Option<CpId>, String)> {
        let mut out: Vec<(Option<CpId>, String)> = {
            let conn = lock_recover(&self.conn);
            let Ok(mut stmt) = conn.prepare("SELECT cp, url FROM cps ORDER BY last_ok_at IS NULL, last_ok_at DESC, cp") else { return vec![(None, self.enrolled.clone())] };
            stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map(|rows| rows.filter_map(|r| r.ok()).filter_map(|(cp, url)| Some((Some(CpId::parse(cp).ok()?), url))).collect())
                .unwrap_or_default()
        };
        if !out.iter().any(|(_, u)| u == &self.enrolled) {
            out.push((None, self.enrolled.clone()));
        }
        out
    }
}
