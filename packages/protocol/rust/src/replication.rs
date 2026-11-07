//! Replication between the user's control-plane deployments (docs/M4-PLAN.md §1.2 to §1.5): the
//! physical log, the wire between deployments, and the status `agentctl` and the PWA read. Every
//! hash over these shapes is SHA-256 of their RFC 8785 (JCS) form, see [`crate::jcs`].

use std::collections::BTreeMap;

use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};
use ts_rs::TS;

use crate::ids::*;

pub const SHIP_MAX_ENTRIES: usize = 256;
pub const PULL_MAX_BYTES: u64 = 4 << 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[ts(export)]
pub enum ReplClass {
    UserDO,
    RegistryDO,
    SessionDO,
    SwarmDO,
    TaskBoardDO,
    TopicDO,
    RepoDO,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CpEndpoint {
    pub cp: CpId,
    pub index: CpIndex,
    /// The public URL, the same for every viewer.
    pub url: String,
}

/// `from` reached `to` at `url` with `POST /repl/_/hello`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CpLink {
    pub from: CpId,
    pub to: CpId,
    pub url: String,
    #[serde(deserialize_with = "rfc3339")]
    pub checked_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CpMember {
    pub cp: CpId,
    pub index: CpIndex,
    pub url: String,
    /// The one replica `ack=replicated` waits for.
    pub sync: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum RoleName {
    Primary,
    Draining,
    Replica,
    Deposed,
    Fresh,
}

fn hex64<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if is_hex64(&s) { Ok(s) } else { Err(D::Error::custom(format!("expected 64 lowercase hex, got {s:?}"))) }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct Tip {
    #[ts(type = "number")]
    pub seq: u64,
    pub epoch: Epoch,
    #[serde(deserialize_with = "hex64")]
    pub sha: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct RoleView {
    pub role: RoleName,
    pub epoch: Epoch,
    pub primary: Option<CpId>,
    pub tip: Tip,
}

/// One SQLite value: text, null, a safe integer, or a tagged form for what JSON cannot hold exactly.
#[derive(Clone, Debug, PartialEq, TS)]
#[ts(export, type = "string | null | number | { $int: string } | { $real: string } | { $hex: string }")]
pub enum SqlJson {
    Null,
    Text(String),
    /// An SQLite INTEGER with |n| <= 2^53 - 1.
    Int(i64),
    /// An SQLite INTEGER outside that range, as decimal.
    BigInt(String),
    /// An SQLite REAL as SQLite printed it (`printf('%!.17g')`).
    Real(String),
    /// A BLOB as lowercase hex.
    Hex(String),
}

fn is_big_int(s: &str) -> bool {
    let digits = s.strip_prefix('-').unwrap_or(s);
    let canonical = !digits.is_empty() && digits.bytes().all(|c| c.is_ascii_digit()) && (digits == "0" || !digits.starts_with('0'));
    canonical && s.parse::<i64>().is_ok_and(|n| n.unsigned_abs() > MAX_SAFE_INTEGER)
}

fn is_real_text(s: &str) -> bool {
    let b = s.strip_prefix('-').unwrap_or(s);
    let (mant, exp) = match b.find(['e', 'E']) {
        Some(i) => (&b[..i], Some(&b[i + 1..])),
        None => (b, None),
    };
    let mant_ok = match mant.split_once('.') {
        Some((i, f)) => !(i.is_empty() && f.is_empty()) && i.bytes().chain(f.bytes()).all(|c| c.is_ascii_digit()),
        None => !mant.is_empty() && mant.bytes().all(|c| c.is_ascii_digit()),
    };
    let exp_ok = exp.is_none_or(|e| {
        let e = e.strip_prefix(['+', '-']).unwrap_or(e);
        !e.is_empty() && e.bytes().all(|c| c.is_ascii_digit())
    });
    mant_ok && exp_ok
}

fn is_lower_hex_bytes(s: &str) -> bool {
    s.len() % 2 == 0 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

impl SqlJson {
    pub fn from_value(v: Value) -> Result<Self, String> {
        match v {
            Value::Null => Ok(Self::Null),
            Value::String(s) => Ok(Self::Text(s)),
            Value::Number(n) => match n.as_i64() {
                Some(i) if i.unsigned_abs() <= MAX_SAFE_INTEGER => Ok(Self::Int(i)),
                _ => Err(format!("{n} is not a safe integer; reals travel as $real and large integers as $int")),
            },
            Value::Object(o) if o.len() == 1 => {
                let (k, v) = o.into_iter().next().expect("one key");
                let Value::String(s) = v else { return Err(format!("{k} needs a string")) };
                match k.as_str() {
                    "$int" if is_big_int(&s) => Ok(Self::BigInt(s)),
                    "$real" if is_real_text(&s) => Ok(Self::Real(s)),
                    "$hex" if is_lower_hex_bytes(&s) => Ok(Self::Hex(s)),
                    _ => Err(format!("invalid {k}: {s:?}")),
                }
            }
            other => Err(format!("not an SQL value: {other}")),
        }
    }

    pub fn to_value(&self) -> Value {
        let tagged = |k: &str, s: &str| Value::Object(Map::from_iter([(k.to_owned(), Value::String(s.to_owned()))]));
        match self {
            Self::Null => Value::Null,
            Self::Text(s) => Value::String(s.clone()),
            Self::Int(i) => Value::from(*i),
            Self::BigInt(s) => tagged("$int", s),
            Self::Real(s) => tagged("$real", s),
            Self::Hex(s) => tagged("$hex", s),
        }
    }
}

impl Serialize for SqlJson {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        self.to_value().serialize(s)
    }
}

impl<'de> Deserialize<'de> for SqlJson {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Self::from_value(Value::deserialize(d)?).map_err(D::Error::custom)
    }
}

/// Column name to value. A BTreeMap keeps key order stable; JCS sorts by UTF-16 anyway.
pub type SqlRow = BTreeMap<String, SqlJson>;

/// `^[a-z_][a-z0-9_]{0,63}$`.
pub fn is_table_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 64 && (b[0].is_ascii_lowercase() || b[0] == b'_') && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

fn table_name<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if is_table_name(&s) { Ok(s) } else { Err(D::Error::custom(format!("invalid table name {s:?}"))) }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "op", rename_all = "snake_case")]
#[ts(export)]
pub enum RowChange {
    /// The full new row.
    Put {
        #[serde(deserialize_with = "table_name")]
        t: String,
        row: SqlRow,
    },
    /// Primary-key columns only.
    Del {
        #[serde(deserialize_with = "table_name")]
        t: String,
        key: SqlRow,
    },
    /// Fallback mode only: the whole table.
    Tbl {
        #[serde(deserialize_with = "table_name")]
        t: String,
        rows: Vec<SqlRow>,
    },
}

/// A resendable public RPC with its arguments, or a non-resendable one stored as the SHA-256 of its arguments.
#[derive(Clone, Debug, PartialEq, TS)]
#[ts(export, type = "{ method: string; args: JsonValue; key: string } | { method: string; key: string; args_sha256: string; resend: false }")]
pub enum ResendCmd {
    Resendable { method: String, args: Value, key: String },
    NotResendable { method: String, key: String, args_sha256: String },
}

impl Serialize for ResendCmd {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let v = match self {
            Self::Resendable { method, args, key } => serde_json::json!({ "method": method, "args": args, "key": key }),
            Self::NotResendable { method, key, args_sha256 } => serde_json::json!({ "method": method, "key": key, "args_sha256": args_sha256, "resend": false }),
        };
        v.serialize(s)
    }
}

impl<'de> Deserialize<'de> for ResendCmd {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let mut o = Map::<String, Value>::deserialize(d)?;
        let text = |o: &mut Map<String, Value>, k: &str| match o.remove(k) {
            Some(Value::String(s)) if !s.is_empty() => Ok(s),
            _ => Err(D::Error::custom(format!("ResendCmd needs a non-empty string {k}"))),
        };
        let method = text(&mut o, "method")?;
        let key = text(&mut o, "key")?;
        match o.remove("resend") {
            None => match (o.remove("args"), o.contains_key("args_sha256")) {
                (Some(args), false) => Ok(Self::Resendable { method, args, key }),
                _ => Err(D::Error::custom("a resendable command has args and no args_sha256")),
            },
            Some(Value::Bool(false)) => {
                if o.contains_key("args") {
                    return Err(D::Error::custom("a non-resendable command stores no args"));
                }
                let args_sha256 = text(&mut o, "args_sha256")?;
                if !is_hex64(&args_sha256) {
                    return Err(D::Error::custom("args_sha256 is 64 lowercase hex"));
                }
                Ok(Self::NotResendable { method, key, args_sha256 })
            }
            Some(_) => Err(D::Error::custom("resend is false or absent")),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum EntryKind {
    Changes,
    Epoch,
}

fn entry_seq<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let n = u64::deserialize(d)?;
    if n >= 1 { Ok(n) } else { Err(D::Error::custom("seq starts at 1")) }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ReplEntry {
    #[serde(deserialize_with = "entry_seq")]
    #[ts(type = "number")]
    pub seq: u64,
    pub epoch: Epoch,
    #[serde(deserialize_with = "rfc3339")]
    pub ts: String,
    pub kind: EntryKind,
    /// The external writes that produced these changes; empty for derived writes.
    pub cmds: Vec<ResendCmd>,
    pub changes: Vec<RowChange>,
    /// `sha256(prev.sha + "\n" + JCS({seq, epoch, ts, kind, cmds, changes}))`; genesis prev is 64 "0".
    #[serde(deserialize_with = "hex64")]
    pub sha: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum EpochMode {
    Initial,
    Handoff,
    Force,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ForcedFrom {
    pub cp: CpId,
    #[ts(type = "number")]
    pub seq: u64,
    #[serde(deserialize_with = "hex64")]
    pub sha: String,
}

/// The body of the `epochs` row an epoch entry puts; the first entry of every epoch.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct EpochEntryBody {
    pub epoch: Epoch,
    pub primary: CpId,
    pub mode: EpochMode,
    pub previous: Option<Epoch>,
    pub forced_from: Option<ForcedFrom>,
}

fn ship_entries<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<ReplEntry>, D::Error> {
    let v = Vec::<ReplEntry>::deserialize(d)?;
    if v.len() <= SHIP_MAX_ENTRIES { Ok(v) } else { Err(D::Error::custom(format!("{} entries in one ship; at most {SHIP_MAX_ENTRIES}", v.len()))) }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ShipBatch {
    /// The sender's replication set; a receiver attached to another set refuses with `409 wrong_set`.
    pub set: SetId,
    pub from: CpId,
    #[ts(type = "number")]
    pub schema: u64,
    pub epoch: Epoch,
    pub prev: Tip,
    #[serde(deserialize_with = "ship_entries")]
    pub entries: Vec<ReplEntry>,
}

/// `{ ok: true, ...ok }` or `{ ok: false, reason, ...fields }`, with the failure an internally tagged enum.
macro_rules! ok_or_fail {
    ($name:ident, $ok:ty, $fail:ty, $ts:literal) => {
        #[derive(Clone, Debug, PartialEq, TS)]
        #[ts(export, type = $ts)]
        pub enum $name {
            Ok($ok),
            Fail($fail),
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                let (ok, v) = match self {
                    Self::Ok(x) => (true, serde_json::to_value(x).map_err(serde::ser::Error::custom)?),
                    Self::Fail(x) => (false, serde_json::to_value(x).map_err(serde::ser::Error::custom)?),
                };
                let mut o = match v {
                    Value::Object(o) => o,
                    _ => Map::new(),
                };
                o.insert("ok".into(), Value::Bool(ok));
                Value::Object(o).serialize(s)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                let mut o = Map::<String, Value>::deserialize(d)?;
                match o.remove("ok") {
                    Some(Value::Bool(true)) => serde_json::from_value(Value::Object(o)).map(Self::Ok).map_err(D::Error::custom),
                    Some(Value::Bool(false)) => serde_json::from_value(Value::Object(o)).map(Self::Fail).map_err(D::Error::custom),
                    _ => Err(D::Error::custom("ok must be true or false")),
                }
            }
        }
    };
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct TipOnly {
    pub tip: Tip,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "reason", rename_all = "snake_case")]
#[ts(export)]
pub enum ShipFailure {
    StaleEpoch { epoch: Epoch, primary: CpId },
    /// The receiver's tip; the sender backs up or snapshots.
    Mismatch { tip: Tip },
    /// The receiver is fresh, or `prev` is before the sender's oldest entry.
    NeedSnapshot,
    SchemaMismatch {
        #[ts(type = "number")]
        schema: u64,
    },
}

ok_or_fail!(ShipReply, TipOnly, ShipFailure, "({ ok: true } & TipOnly) | ({ ok: false } & ShipFailure)");

fn pull_bytes<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let n = u64::deserialize(d)?;
    if (1..=PULL_MAX_BYTES).contains(&n) { Ok(n) } else { Err(D::Error::custom(format!("max_bytes {n} is not 1 to {PULL_MAX_BYTES}"))) }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PullRequest {
    /// The sender's replication set; a receiver attached to another set refuses with `409 wrong_set`.
    pub set: SetId,
    pub from: CpId,
    #[ts(type = "number")]
    pub schema: u64,
    pub seen: Epoch,
    pub after: Tip,
    #[serde(deserialize_with = "pull_bytes")]
    #[ts(type = "number")]
    pub max_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PullOk {
    pub role: RoleView,
    pub entries: Vec<ReplEntry>,
    pub tip: Tip,
    pub handoff_to: Option<CpId>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum PullFailReason {
    Mismatch,
    NeedSnapshot,
    SchemaMismatch,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PullFailure {
    pub reason: PullFailReason,
    pub tip: Option<Tip>,
    #[ts(type = "number | null")]
    pub schema: Option<u64>,
}

ok_or_fail!(PullReply, PullOk, PullFailure, "({ ok: true } & PullOk) | ({ ok: false } & PullFailure)");

/// The last row's primary-key values, in key order.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct SnapshotCursor {
    #[serde(deserialize_with = "table_name")]
    pub table: String,
    pub after: Vec<SqlJson>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct SnapshotRequest {
    /// The sender's replication set; a receiver attached to another set refuses with `409 wrong_set`.
    pub set: SetId,
    pub from: CpId,
    #[ts(type = "number")]
    pub schema: u64,
    pub cursor: Option<SnapshotCursor>,
}

/// At most 1 MiB; `as_of` is fixed at the first page.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct SnapshotPage {
    pub as_of: Tip,
    #[ts(type = "number")]
    pub schema: u64,
    #[serde(deserialize_with = "table_name")]
    pub table: String,
    pub rows: Vec<SqlRow>,
    pub next: Option<SnapshotCursor>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct TableDigest {
    #[serde(deserialize_with = "table_name")]
    pub table: String,
    #[ts(type = "number")]
    pub rows: u64,
    /// SHA-256 over the JCS rows in key order, joined by "\n".
    #[serde(deserialize_with = "hex64")]
    pub sha: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct DigestReply {
    pub tip: Tip,
    pub tables: Vec<TableDigest>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct CpProbe {
    pub cp: CpId,
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HelloRequest {
    /// Members the callee should try to reach.
    pub probe: Vec<CpProbe>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HelloReply {
    pub cp: CpId,
    pub index: CpIndex,
    pub url: String,
    #[ts(type = "Partial<Record<ReplClass, number>>")]
    pub schema: BTreeMap<ReplClass, u64>,
    #[serde(deserialize_with = "hex64")]
    pub bundle_sha256: String,
    /// The probes that answered the callee's own hello.
    pub reached: Vec<CpProbe>,
    /// The replication set the callee belongs to; null before any `join` or `replicate` bound it.
    pub set: Option<SetId>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AssumeMode {
    Handoff,
}

/// Push hand-off: the target becomes primary.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct AssumeRequest {
    /// The sender's replication set; a receiver attached to another set refuses with `409 wrong_set`.
    pub set: SetId,
    pub from: CpId,
    pub tip: Tip,
    pub mode: AssumeMode,
}

/// Pull hand-off: the draining primary becomes a replica.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ReleaseRequest {
    /// The sender's replication set; a receiver attached to another set refuses with `409 wrong_set`.
    pub set: SetId,
    pub from: CpId,
    pub tip: Tip,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct EpochOnly {
    pub epoch: Epoch,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum HandoffFailReason {
    TipMoved,
    NotDraining,
    StaleEpoch,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HandoffFailure {
    pub reason: HandoffFailReason,
    pub tip: Tip,
}

ok_or_fail!(HandoffReply, EpochOnly, HandoffFailure, "({ ok: true } & EpochOnly) | ({ ok: false } & HandoffFailure)");

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct EntryRef {
    #[ts(type = "number")]
    pub seq: u64,
    pub epoch: Epoch,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ResendRequest {
    /// The sender's replication set; a receiver attached to another set refuses with `409 wrong_set`.
    pub set: SetId,
    pub from: CpId,
    pub entry: EntryRef,
    pub cmd: ResendCmd,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ResendOutcome {
    Applied,
    AlreadyPresent,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ResendOk {
    pub outcome: ResendOutcome,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ResendFailReason {
    NotPrimary,
    NotResendable,
    Rejected,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ResendFailure {
    pub reason: ResendFailReason,
    pub detail: String,
}

ok_or_fail!(ResendReply, ResendOk, ResendFailure, "({ ok: true } & ResendOk) | ({ ok: false } & ResendFailure)");

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SelfRole {
    Primary,
    Replica,
    Draining,
    Deposed,
    /// While a hand-off moves objects.
    Mixed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct SelfStatus {
    pub cp: CpId,
    pub index: CpIndex,
    pub url: String,
    pub role: SelfRole,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum MemberRole {
    Primary,
    Draining,
    Replica,
    Deposed,
    Fresh,
    Detached,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct DeploymentStatus {
    pub cp: CpMember,
    pub role: MemberRole,
    #[ts(type = "number")]
    pub lag_entries: u64,
    #[ts(type = "number")]
    pub lagging_objects: u64,
    pub last_contact_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum HandoffPhase {
    Fence,
    Drain,
    Assume,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HandoffProgress {
    pub to: CpId,
    pub phase: HandoffPhase,
    #[serde(deserialize_with = "rfc3339")]
    pub started_at: String,
    #[ts(type = "number")]
    pub remaining: u64,
    /// The hand-off is being cancelled: `waiting` are the objects not yet back to primary.
    #[serde(default)]
    pub cancelling: bool,
    /// Every object the current stage has not passed yet.
    #[serde(default)]
    pub waiting: Vec<HandoffWaiting>,
}

/// An object a stage of a hand-off has not passed yet, and what it last answered.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HandoffWaiting {
    pub name: ObjectName,
    /// The reply, or the error, of the stage's last call to it; null until the stage asked it.
    pub last: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum HandoffCancelCause {
    /// Someone asked for the cancel.
    Requested,
    /// No object got through the phase for the hand-off's timeout.
    Timeout,
}

/// Why a hand-off was cancelled, as it stood when the cancel began.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HandoffCancel {
    pub cause: HandoffCancelCause,
    pub phase: HandoffPhase,
    /// Since the last object got through the phase.
    #[ts(type = "number")]
    pub stalled_ms: u64,
    pub waiting: Vec<HandoffWaiting>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum HandoffOutcome {
    Assumed,
    Cancelled,
}

/// The last hand-off this deployment ran as its source: every phase it entered, in order.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HandoffRecord {
    pub to: CpId,
    pub phases: Vec<HandoffPhase>,
    pub outcome: HandoffOutcome,
    #[serde(deserialize_with = "rfc3339")]
    pub started_at: String,
    #[serde(deserialize_with = "rfc3339")]
    pub ended_at: String,
    /// A cancelled hand-off: why.
    #[serde(default)]
    pub cancel: Option<HandoffCancel>,
}

/// On the sync replica only: the primary silent for at least `force_after_ms`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ForceStatus {
    pub allowed: bool,
    #[ts(type = "number")]
    pub silent_ms: u64,
    #[ts(type = "number")]
    pub lag_entries: u64,
    #[ts(type = "number")]
    pub not_resendable: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ReplicationStatus {
    #[serde(rename = "self")]
    pub self_: SelfStatus,
    pub primary: Option<CpEndpoint>,
    /// `UserDO`'s epoch.
    pub epoch: Epoch,
    pub deployments: Vec<DeploymentStatus>,
    pub links: Vec<CpLink>,
    #[ts(type = "number")]
    pub objects: u64,
    pub handoff: Option<HandoffProgress>,
    #[serde(default)]
    pub last_handoff: Option<HandoffRecord>,
    pub force: ForceStatus,
    /// The sync replica, while it is unreachable.
    pub claims_paused: Option<CpId>,
    /// Non-resendable writes a deposed primary acked alone and reported here, for the human to re-issue.
    #[serde(default)]
    pub reissue: Vec<Reissue>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct Reissue {
    pub method: String,
    pub key: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct PeerProgress {
    pub cp: CpId,
    pub acked: Option<Tip>,
    pub last_ok_at: Option<String>,
    /// Why the last exchange with this peer did not move the object forward; null once one did.
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ObjectReplState {
    pub name: ObjectName,
    pub class: ReplClass,
    pub role: RoleName,
    pub epoch: Epoch,
    pub tip: Tip,
    pub peers: Vec<PeerProgress>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ReplicateRequest {
    /// The new deployment's public URL.
    pub url: String,
    /// Null: sync if no member is.
    pub sync: Option<bool>,
    pub client_request_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct HandoffRequest {
    pub to: CpId,
    pub client_request_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ForceRequest {
    pub client_request_id: String,
    /// Must equal `force.lag_entries` as last shown.
    #[ts(type = "number")]
    pub acknowledge_lag: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct SyncRequest {
    pub cp: CpId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ReplicateResponse {
    pub deployment: CpMember,
    pub links: Vec<CpLink>,
    #[ts(type = "number")]
    pub objects: u64,
}

crate::object_only!(CpEndpoint, CpLink, CpMember, Tip, RoleView, RowChange, ReplEntry, ForcedFrom, EpochEntryBody, ShipBatch, TipOnly, ShipFailure);
crate::object_only!(PullRequest, PullOk, PullFailure, SnapshotCursor, SnapshotRequest, SnapshotPage, TableDigest, DigestReply, CpProbe, HelloRequest, HelloReply);
crate::object_only!(AssumeRequest, ReleaseRequest, EpochOnly, HandoffFailure, EntryRef, ResendRequest, ResendOk, ResendFailure, SelfStatus, DeploymentStatus, HandoffProgress, ForceStatus);
crate::object_only!(ReplicationStatus, HandoffRecord, HandoffWaiting, HandoffCancel, Reissue, PeerProgress, ObjectReplState, ReplicateRequest, HandoffRequest, ForceRequest, SyncRequest, ReplicateResponse);
