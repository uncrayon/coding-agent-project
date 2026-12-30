//! What the node keeps for Cloudflare compute, in `node.sqlite`'s `cloudflare` table
//! (docs/CLOUDFLARE-COMPUTE.md §2.3). Secrets (the API token, the relay secret) are sealed under the
//! Keychain key and bound to their row; everything else is plain JSON. `status` reads no secret and
//! never touches the Keychain, so polling it cannot prompt.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use super::keychain::{KeyError, Keys, open, seal};

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS cloudflare(key TEXT PRIMARY KEY, value BLOB);";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub name: String,
    pub connected_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Relay {
    /// The Worker's name, `alethio-compute` unless setup named another.
    pub worker: String,
    /// `https://<worker>.<subdomain>.workers.dev`.
    pub url: String,
    /// The image tag setup deployed, for teardown.
    pub image: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Machine {
    pub n: u8,
    pub node: String,
    pub name: String,
    /// What the user asked for; the bridge makes it so.
    pub on: bool,
    /// Why the bridge turned it off by itself: `idle`, `monthly_budget`, `start_failed`, `removed`.
    #[serde(default)]
    pub off_reason: Option<String>,
    /// SHA-256 (hex) of the machine's node token, so the bridge knows whose stream a socket is.
    #[serde(default)]
    pub token_sha256: String,
}

/// The cost guards (§5).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Limits {
    pub max_machines: u8,
    pub idle_stop_min: u32,
    pub monthly_hours: u32,
    pub instance: String,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { max_machines: 1, idle_stop_min: 10, monthly_hours: 20, instance: "basic".into() }
    }
}

pub const MAX_MACHINES: u8 = 4;
pub const INSTANCES: [&str; 2] = ["basic", "standard-1"];

impl Limits {
    pub fn check(&self) -> Result<(), String> {
        if !(1..=MAX_MACHINES).contains(&self.max_machines) {
            return Err(format!("max_machines is 1 to {MAX_MACHINES}"));
        }
        if !(1..=240).contains(&self.idle_stop_min) {
            return Err("idle_stop_min is 1 to 240".into());
        }
        if !(1..=720).contains(&self.monthly_hours) {
            return Err("monthly_hours is 1 to 720".into());
        }
        if !INSTANCES.contains(&self.instance.as_str()) {
            return Err(format!("instance is one of {INSTANCES:?}"));
        }
        Ok(())
    }
}

/// Machine-minutes in one calendar month (UTC), `YYYY-MM`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Usage {
    pub month: String,
    pub minutes: u64,
}

/// What the bridge last saw, written by the bridge only.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Live {
    pub bridge: String,
    pub at: String,
    #[serde(default)]
    pub running: Vec<u8>,
}

/// `cloudflare status --json`: no secret in it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Status {
    pub state: &'static str,
    pub account: Option<Account>,
    pub relay: Option<Relay>,
    pub machines: Vec<Machine>,
    pub limits: Limits,
    pub usage: Usage,
    pub live: Option<Live>,
    pub template_url: String,
    pub tokens_page: &'static str,
}

#[derive(Debug, PartialEq, Eq)]
pub enum StoreError {
    /// The Keychain item cannot be read now (locked, denied, a prompt dismissed).
    Locked,
    /// The sealed value does not open: its key was deleted or the row was changed.
    Unreadable,
    NotConnected,
    Db(String),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::Locked => write!(f, "the Keychain item cannot be read now"),
            StoreError::Unreadable => write!(f, "the stored Cloudflare credential no longer opens; connect again"),
            StoreError::NotConnected => write!(f, "no Cloudflare account is connected"),
            StoreError::Db(e) => write!(f, "node.sqlite: {e}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        StoreError::Db(e.to_string())
    }
}

impl From<KeyError> for StoreError {
    fn from(e: KeyError) -> Self {
        match e {
            KeyError::Locked => StoreError::Locked,
            KeyError::Gone => StoreError::Unreadable,
        }
    }
}

pub struct CfStore {
    db: PathBuf,
    keys: Arc<dyn Keys>,
}

fn month_of(now: time::OffsetDateTime) -> String {
    format!("{:04}-{:02}", now.year(), u8::from(now.month()))
}

impl CfStore {
    pub fn new(db: &Path, keys: Arc<dyn Keys>) -> Self {
        CfStore { db: db.to_path_buf(), keys }
    }

    fn conn(&self) -> Result<Connection, StoreError> {
        let c = crate::outbox::open_db(&self.db).map_err(|e| StoreError::Db(e.to_string()))?;
        c.execute_batch(SCHEMA)?;
        Ok(c)
    }

    fn get(&self, c: &Connection, key: &str) -> Result<Option<Vec<u8>>, StoreError> {
        Ok(c.query_row("SELECT value FROM cloudflare WHERE key = ?", [key], |r| r.get::<_, Vec<u8>>(0)).optional()?)
    }

    fn put(c: &Connection, key: &str, value: &[u8]) -> Result<(), StoreError> {
        c.execute("INSERT INTO cloudflare(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", rusqlite::params![key, value])?;
        Ok(())
    }

    fn json<T: for<'de> Deserialize<'de>>(&self, c: &Connection, key: &str) -> Result<Option<T>, StoreError> {
        Ok(self.get(c, key)?.and_then(|v| serde_json::from_slice(&v).ok()))
    }

    fn put_json<T: Serialize>(c: &Connection, key: &str, v: &T) -> Result<(), StoreError> {
        Self::put(c, key, &serde_json::to_vec(v).expect("serializes"))
    }

    fn generation(&self, c: &Connection) -> Result<u64, StoreError> {
        Ok(self.json::<u64>(c, "generation")?.unwrap_or(0))
    }

    /// The sealed row's associated data: the account, the row's name and the generation.
    fn aad(account: &str, row: &str, generation: u64) -> Vec<u8> {
        [account.as_bytes(), &[0], row.as_bytes(), &[0], &generation.to_be_bytes()].concat()
    }

    pub fn status(&self) -> Result<Status, StoreError> {
        let c = self.conn()?;
        let account: Option<Account> = self.json(&c, "account")?;
        let token = self.get(&c, "token")?.is_some();
        Ok(Status {
            state: match (&account, token) {
                (Some(_), true) => "connected",
                _ => "off",
            },
            account,
            relay: self.json(&c, "relay")?,
            machines: self.json(&c, "machines")?.unwrap_or_default(),
            limits: self.json(&c, "limits")?.unwrap_or_default(),
            usage: self.usage_in(&c, time::OffsetDateTime::now_utc())?,
            live: self.json(&c, "live")?,
            template_url: super::token_template_url(),
            tokens_page: super::TOKENS_PAGE,
        })
    }

    /// Stores a token the API already accepted, replacing any other account's.
    pub fn connect(&self, account: &Account, token: &str) -> Result<(), StoreError> {
        let key = self.keys.key(true)?;
        let mut c = self.conn()?;
        let tx = c.transaction()?;
        let generation = self.generation(&tx)? + 1;
        Self::put_json(&tx, "generation", &generation)?;
        Self::put_json(&tx, "account", account)?;
        Self::put(&tx, "token", &seal(&key, &Self::aad(&account.id, "token", generation), token.as_bytes()))?;
        tx.commit()?;
        Ok(())
    }

    fn opened(&self, row: &str) -> Result<Zeroizing<String>, StoreError> {
        let c = self.conn()?;
        let account: Account = self.json(&c, "account")?.ok_or(StoreError::NotConnected)?;
        let sealed = self.get(&c, row)?.ok_or(StoreError::NotConnected)?;
        let generation = self.generation(&c)?;
        let key = self.keys.key(false)?;
        let plain = open(&key, &Self::aad(&account.id, row, generation), &sealed).ok_or(StoreError::Unreadable)?;
        String::from_utf8(plain.to_vec()).map(Zeroizing::new).map_err(|_| StoreError::Unreadable)
    }

    /// The API token, for one call or one `wrangler` child. Reads the Keychain.
    pub fn token(&self) -> Result<(Account, Zeroizing<String>), StoreError> {
        let account = self.status()?.account.ok_or(StoreError::NotConnected)?;
        Ok((account, self.opened("token")?))
    }

    pub fn relay_secret(&self) -> Result<Zeroizing<String>, StoreError> {
        self.opened("relay_secret")
    }

    pub fn set_relay(&self, relay: &Relay, secret: &str, machines: &[Machine]) -> Result<(), StoreError> {
        let key = self.keys.key(true)?;
        let c = self.conn()?;
        let account: Account = self.json(&c, "account")?.ok_or(StoreError::NotConnected)?;
        let generation = self.generation(&c)?;
        Self::put_json(&c, "relay", relay)?;
        Self::put(&c, "relay_secret", &seal(&key, &Self::aad(&account.id, "relay_secret", generation), secret.as_bytes()))?;
        Self::put_json(&c, "machines", &machines)?;
        Ok(())
    }

    /// Forgets what setup deployed (after teardown, or when the user leaves it in the dashboard).
    pub fn clear_relay(&self) -> Result<(), StoreError> {
        let c = self.conn()?;
        c.execute("DELETE FROM cloudflare WHERE key IN ('relay', 'relay_secret', 'machines', 'live')", [])?;
        Ok(())
    }

    /// Forgets everything and deletes the Keychain item.
    pub fn disconnect(&self) -> Result<(), StoreError> {
        let c = self.conn()?;
        c.execute("DELETE FROM cloudflare WHERE key <> 'usage' AND key <> 'limits' AND key <> 'generation'", [])?;
        self.keys.forget()?;
        Ok(())
    }

    pub fn set_machine(&self, n: u8, on: bool, off_reason: Option<&str>) -> Result<Machine, StoreError> {
        let c = self.conn()?;
        let mut machines: Vec<Machine> = self.json(&c, "machines")?.unwrap_or_default();
        let m = machines.iter_mut().find(|m| m.n == n).ok_or_else(|| StoreError::Db(format!("no Cloudflare machine {n}")))?;
        m.on = on;
        m.off_reason = off_reason.map(String::from);
        let out = m.clone();
        Self::put_json(&c, "machines", &machines)?;
        Ok(out)
    }

    pub fn set_limits(&self, limits: &Limits) -> Result<(), StoreError> {
        limits.check().map_err(StoreError::Db)?;
        Self::put_json(&self.conn()?, "limits", limits)
    }

    pub fn set_live(&self, live: &Live) -> Result<(), StoreError> {
        Self::put_json(&self.conn()?, "live", live)
    }

    fn usage_in(&self, c: &Connection, now: time::OffsetDateTime) -> Result<Usage, StoreError> {
        let month = month_of(now);
        Ok(self.json::<Usage>(c, "usage")?.filter(|u| u.month == month).unwrap_or(Usage { month, minutes: 0 }))
    }

    /// Adds machine-minutes to this month's count and answers the new total.
    pub fn add_minutes(&self, now: time::OffsetDateTime, minutes: u64) -> Result<Usage, StoreError> {
        let c = self.conn()?;
        let mut u = self.usage_in(&c, now)?;
        u.minutes += minutes;
        Self::put_json(&c, "usage", &u)?;
        Ok(u)
    }
}

#[cfg(test)]
mod tests {
    use super::super::keychain::MemoryKeys;
    use super::*;

    fn store() -> (tempfile::TempDir, CfStore, Arc<MemoryKeys>) {
        let dir = tempfile::tempdir().unwrap();
        let keys = Arc::new(MemoryKeys::default());
        let s = CfStore::new(&dir.path().join("node.sqlite"), keys.clone());
        (dir, s, keys)
    }

    fn acct(id: &str) -> Account {
        Account { id: id.into(), name: "Test".into(), connected_at: "2026-11-28T00:00:00Z".into() }
    }

    const A: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn off_until_connected_then_the_token_opens_and_is_not_in_the_database_in_the_clear() {
        let (dir, s, _) = store();
        assert_eq!(s.status().unwrap().state, "off");
        assert_eq!(s.token().unwrap_err(), StoreError::NotConnected);
        s.connect(&acct(A), "cf-token-value-123").unwrap();
        let st = s.status().unwrap();
        assert_eq!((st.state, st.account.as_ref().map(|a| a.id.as_str())), ("connected", Some(A)));
        assert_eq!(&**s.token().unwrap().1, "cf-token-value-123");
        let raw = std::fs::read(dir.path().join("node.sqlite")).unwrap();
        let wal = std::fs::read(dir.path().join("node.sqlite-wal")).unwrap_or_default();
        assert!(!raw.windows(18).chain(wal.windows(18)).any(|w| w == b"cf-token-value-123"), "never stored in the clear");
        assert!(!serde_json::to_string(&st).unwrap().contains("cf-token"), "status holds no secret");
    }

    #[test]
    fn a_row_copied_to_another_account_or_a_lost_key_does_not_open() {
        let (_d, s, keys) = store();
        s.connect(&acct(A), "t1").unwrap();
        let c = s.conn().unwrap();
        CfStore::put_json(&c, "account", &acct("ffffffffffffffffffffffffffffffff")).unwrap();
        assert_eq!(s.token().unwrap_err(), StoreError::Unreadable);
        CfStore::put_json(&c, "account", &acct(A)).unwrap();
        assert_eq!(&**s.token().unwrap().1, "t1");
        keys.forget().unwrap();
        assert_eq!(s.token().unwrap_err(), StoreError::Unreadable);
    }

    #[test]
    fn reconnecting_bumps_the_generation_so_an_old_blob_no_longer_opens() {
        let (_d, s, _) = store();
        s.connect(&acct(A), "old").unwrap();
        let c = s.conn().unwrap();
        let old = s.get(&c, "token").unwrap().unwrap();
        s.connect(&acct(A), "new").unwrap();
        assert_eq!(&**s.token().unwrap().1, "new");
        CfStore::put(&c, "token", &old).unwrap();
        assert_eq!(s.token().unwrap_err(), StoreError::Unreadable);
    }

    #[test]
    fn disconnect_forgets_the_token_the_relay_and_the_key_but_keeps_this_months_usage() {
        let (_d, s, keys) = store();
        s.connect(&acct(A), "t").unwrap();
        let m = Machine { n: 1, node: "01J0000000000000000000000A".into(), name: "Cloudflare 1".into(), on: false, off_reason: None, token_sha256: String::new() };
        s.set_relay(&Relay { worker: "alethio-compute".into(), url: "https://alethio-compute.x.workers.dev".into(), image: "alethio-node:1".into() }, "relay-secret", &[m]).unwrap();
        assert_eq!(&**s.relay_secret().unwrap(), "relay-secret");
        let now = time::OffsetDateTime::now_utc();
        s.add_minutes(now, 7).unwrap();
        s.disconnect().unwrap();
        let st = s.status().unwrap();
        assert_eq!((st.state, st.relay, st.machines.len(), st.usage.minutes), ("off", None, 0, 7));
        assert_eq!(keys.key(false).unwrap_err(), KeyError::Gone);
    }

    #[test]
    fn usage_counts_per_calendar_month() {
        let (_d, s, _) = store();
        let at = |y, m, d| time::Date::from_calendar_date(y, m, d).unwrap().midnight().assume_utc();
        let (nov, dec) = (at(2026, time::Month::November, 30), at(2026, time::Month::December, 1));
        assert_eq!(s.add_minutes(nov, 30).unwrap().minutes, 30);
        assert_eq!(s.add_minutes(nov, 5).unwrap().minutes, 35);
        assert_eq!(s.add_minutes(dec, 2).unwrap(), Usage { month: "2026-12".into(), minutes: 2 });
    }

    #[test]
    fn limits_are_bounded() {
        let (_d, s, _) = store();
        assert!(s.set_limits(&Limits { max_machines: 5, ..Limits::default() }).is_err());
        assert!(s.set_limits(&Limits { instance: "standard-4".into(), ..Limits::default() }).is_err());
        assert!(s.set_limits(&Limits { monthly_hours: 0, ..Limits::default() }).is_err());
        s.set_limits(&Limits { max_machines: 2, ..Limits::default() }).unwrap();
        assert_eq!(s.status().unwrap().limits.max_machines, 2);
    }
}
