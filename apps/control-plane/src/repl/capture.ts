// Physical capture (docs/M4-PLAN.md §1.3, P0 row 1 outcome A): generated triggers write every row
// change of a captured table into `repl_pending`; `cut` moves them into chained `repl_log` entries in
// the writer's transaction; `apply` replays an entry on a replica with capture off.
import type { Epoch, ReplClass, ReplEntry, ResendCmd, RowChange, SqlJson, Tip } from "@alethio/protocol";
import { LOCAL_TABLES } from "./classes.ts";
import { entrySha, GENESIS_SHA } from "./jcs.ts";

/** The slice of `SqlStorage` replication uses; `node:sqlite` satisfies it in the simulation. */
export interface Sql {
  exec<T = Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): { toArray(): T[] };
}

export type Row = Record<string, SqlJson>;
interface Column {
  name: string;
  pk: number;
}
export interface Table {
  name: string;
  cols: string[];
  keys: string[];
}

export const MAX_ENTRY_BYTES = 1 << 20;
const MAX_SAFE = "9007199254740991";
const ENTRY_OVERHEAD = 512;
const GENESIS: Tip = { seq: 0, epoch: 0 as Epoch, sha: GENESIS_SHA };

const q = (id: string) => `"${id.replaceAll('"', '""')}"`;
const AUTO_INC = new RegExp(["\\bAUTO", "INCREMENT\\b"].join(""), "i");

/** One column as `SqlJson` (P0 §3.1: explicit integer bounds, lowercase hex). */
export function encodeSql(ref: string): string {
  return (
    `CASE typeof(${ref}) WHEN 'blob' THEN json_object('$hex', lower(hex(${ref}))) ` +
    `WHEN 'real' THEN json_object('$real', printf('%!.17g', ${ref})) ` +
    `WHEN 'integer' THEN CASE WHEN ${ref} > ${MAX_SAFE} OR ${ref} < -${MAX_SAFE} THEN json_object('$int', CAST(${ref} AS TEXT)) ELSE ${ref} END ` +
    `ELSE ${ref} END`
  );
}

/** `json_object(...)` of `cols` read through `alias` ("NEW", "OLD", or a table alias). */
export function rowSql(alias: string, cols: readonly string[]): string {
  return `json_object(${cols.map((c) => `'${c.replaceAll("'", "''")}', ${encodeSql(`${alias}.${q(c)}`)}`).join(", ")})`;
}

/** The engine's own tables: SQLite's, Cloudflare's, and the Litestream tables Celld keeps (and refuses to describe). */
const isInternal = (t: string) => t.startsWith("sqlite_") || t.startsWith("_cf_") || t.startsWith("_litestream_");

/** Every table this class replicates, in name order, with its columns and primary key. */
export function capturedTables(sql: Sql, cls: ReplClass): Table[] {
  const local = new Set(LOCAL_TABLES[cls]);
  const names = sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .toArray()
    .map((r) => r.name)
    .filter((t) => !isInternal(t) && !local.has(t));
  return names.map((name) => {
    const cols = sql.exec<Column>("SELECT name, pk FROM pragma_table_info(?) ORDER BY cid", name).toArray();
    return { name, cols: cols.map((c) => c.name), keys: cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name) };
  });
}

function triggers(t: Table): Record<string, string> {
  const guard = "WHEN (SELECT value FROM repl_state WHERE key = 'capture') = '1'";
  const name = (op: string) => `repl_${t.name}_${op}`;
  const put = (alias: string) => `INSERT INTO repl_pending(t, op, data) VALUES ('${t.name}', 'put', ${rowSql(alias, t.cols)});`;
  const del = (alias: string) => `INSERT INTO repl_pending(t, op, data) VALUES ('${t.name}', 'del', ${rowSql(alias, t.keys)});`;
  const moved = t.keys.map((k) => `OLD.${q(k)} IS NOT NEW.${q(k)}`).join(" OR ");
  const delMoved = `INSERT INTO repl_pending(t, op, data) SELECT '${t.name}', 'del', ${rowSql("OLD", t.keys)} WHERE ${moved};`;
  return {
    [name("ins")]: `CREATE TRIGGER ${q(name("ins"))} AFTER INSERT ON ${q(t.name)} ${guard} BEGIN ${put("NEW")} END`,
    [name("upd")]: `CREATE TRIGGER ${q(name("upd"))} AFTER UPDATE ON ${q(t.name)} ${guard} BEGIN ${delMoved} ${put("NEW")} END`,
    [name("del")]: `CREATE TRIGGER ${q(name("del"))} AFTER DELETE ON ${q(t.name)} ${guard} BEGIN ${del("OLD")} END`,
  };
}

/**
 * Generates capture triggers from `pragma_table_info` for every captured table, so a column a
 * migration step adds is captured without a hand edit. Rewrites only triggers whose SQL changed:
 * DDL on every wake would cost rows written on Cloudflare. Refuses a table capture cannot replay.
 */
export function installCapture(sql: Sql, cls: ReplClass): void {
  const tables = capturedTables(sql, cls);
  const want: Record<string, string> = {};
  for (const t of tables) {
    if (!t.keys.length) throw new Error(`${cls}.${t.name}: a captured table needs a declared primary key`);
    const ddl = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", t.name).toArray()[0]?.sql ?? "";
    if (AUTO_INC.test(ddl)) throw new Error(`${cls}.${t.name}: an auto-increment key is not replicable (sqlite_sequence is local)`);
    Object.assign(want, triggers(t));
  }
  const have = new Map(
    sql
      .exec<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'repl\\_%' ESCAPE '\\'")
      .toArray()
      .map((r) => [r.name, r.sql]),
  );
  for (const [name, ddl] of have) if (want[name] !== ddl) sql.exec(`DROP TRIGGER ${q(name)}`);
  for (const [name, ddl] of Object.entries(want)) if (have.get(name) !== ddl) sql.exec(ddl);
  sql.exec("INSERT INTO repl_state(key, value) VALUES ('capture', '1') ON CONFLICT(key) DO NOTHING");
}

/** Drops every capture trigger; `installCapture` regenerates them after the migration steps. */
export function dropCapture(sql: Sql): void {
  for (const r of sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'repl\\_%' ESCAPE '\\'").toArray()) sql.exec(`DROP TRIGGER ${q(r.name)}`);
}

export function setCapture(sql: Sql, on: boolean): void {
  sql.exec("INSERT INTO repl_state(key, value) VALUES ('capture', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", on ? "1" : "0");
}

// ---------- the log ----------

interface LogRow {
  seq: number;
  epoch: number;
  ts: string;
  kind: string;
  cmds: string;
  changes: string;
  sha: string;
}

const toEntry = (r: LogRow): ReplEntry => ({
  seq: r.seq,
  epoch: r.epoch as Epoch,
  ts: r.ts,
  kind: r.kind as ReplEntry["kind"],
  cmds: JSON.parse(r.cmds) as ResendCmd[],
  changes: JSON.parse(r.changes) as RowChange[],
  sha: r.sha,
});

export function stateGet(sql: Sql, key: string): string | null {
  return sql.exec<{ value: string | null }>("SELECT value FROM repl_state WHERE key = ?", key).toArray()[0]?.value ?? null;
}

export function stateSet(sql: Sql, key: string, value: string | null): void {
  if (value === null) sql.exec("DELETE FROM repl_state WHERE key = ?", key);
  else sql.exec("INSERT INTO repl_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
}

/** Where the log starts: genesis, or the `as_of` of the snapshot this deployment imported. */
export function base(sql: Sql): Tip {
  const b = stateGet(sql, "base");
  return b ? (JSON.parse(b) as Tip) : GENESIS;
}

export function tip(sql: Sql): Tip {
  const r = sql.exec<{ seq: number; epoch: number; sha: string }>("SELECT seq, epoch, sha FROM repl_log ORDER BY seq DESC LIMIT 1").toArray()[0];
  return r ? { seq: r.seq, epoch: r.epoch as Epoch, sha: r.sha } : base(sql);
}

/** The stored entry at `seq`, if this deployment still has it. */
export function entryAt(sql: Sql, seq: number): ReplEntry | null {
  const r = sql.exec<LogRow>("SELECT * FROM repl_log WHERE seq = ?", seq).toArray()[0];
  return r ? toEntry(r) : null;
}

/** The tip as of `seq`: the entry there, or the base when `seq` is the base. */
export function tipAt(sql: Sql, seq: number): Tip | null {
  const b = base(sql);
  if (seq === b.seq) return b;
  const e = entryAt(sql, seq);
  return e ? { seq: e.seq, epoch: e.epoch, sha: e.sha } : null;
}

/** Entries after `seq`, at most `maxEntries` and about `maxBytes` (always at least one). */
export function entriesAfter(sql: Sql, seq: number, maxEntries: number, maxBytes: number): ReplEntry[] {
  const out: ReplEntry[] = [];
  let bytes = 0;
  const rows = sql.exec<LogRow>("SELECT * FROM repl_log WHERE seq > ? ORDER BY seq LIMIT ?", seq, maxEntries).toArray();
  for (const r of rows) {
    const size = r.cmds.length + r.changes.length + ENTRY_OVERHEAD;
    if (out.length && bytes + size > maxBytes) break;
    bytes += size;
    out.push(toEntry(r));
  }
  return out;
}

function store(sql: Sql, e: ReplEntry): void {
  sql.exec(
    "INSERT INTO repl_log(seq, epoch, ts, kind, cmds, changes, sha) VALUES (?, ?, ?, ?, ?, ?, ?)",
    e.seq,
    e.epoch,
    e.ts,
    e.kind,
    JSON.stringify(e.cmds),
    JSON.stringify(e.changes),
    e.sha,
  );
}

/**
 * Moves `repl_pending` into entries of at most 1 MiB, chained from the tip; the command rides on
 * the last one. Synchronous, so it runs in the caller's transaction. Nothing pending, nothing cut:
 * a command that changed no row has nothing to replicate or re-send.
 */
export function cut(sql: Sql, cmd: ResendCmd | null, epoch: Epoch, ts: string, kind: ReplEntry["kind"] = "changes"): ReplEntry[] {
  const pending = sql.exec<{ t: string; op: string; data: string }>("SELECT t, op, data FROM repl_pending ORDER BY id").toArray();
  if (!pending.length) return [];
  sql.exec("DELETE FROM repl_pending");
  const cmdBytes = cmd ? JSON.stringify(cmd).length : 0;
  const groups: RowChange[][] = [[]];
  let bytes = ENTRY_OVERHEAD + cmdBytes;
  for (const p of pending) {
    const data = JSON.parse(p.data) as Row;
    const change: RowChange = p.op === "del" ? { t: p.t, op: "del", key: data } : { t: p.t, op: "put", row: data };
    const size = p.data.length + p.t.length + 32;
    const current = groups[groups.length - 1]!;
    if (current.length && bytes + size > MAX_ENTRY_BYTES) {
      groups.push([change]);
      bytes = ENTRY_OVERHEAD + cmdBytes + size;
    } else {
      current.push(change);
      bytes += size;
    }
  }
  let prev = tip(sql);
  const out: ReplEntry[] = [];
  groups.forEach((changes, i) => {
    const body = { seq: prev.seq + 1, epoch, ts, kind, cmds: i === groups.length - 1 && cmd ? [cmd] : [], changes };
    const e: ReplEntry = { ...body, sha: entrySha(prev.sha, body) };
    store(sql, e);
    out.push(e);
    prev = e;
  });
  return out;
}

// ---------- apply ----------

/** A value as SQL and its bindings: `$int` and `$real` cast from their exact text; an empty blob is a literal. */
export function bindValue(v: SqlJson): [string, SqlValue[]] {
  if (v === null || typeof v === "string" || typeof v === "number") return ["?", [v]];
  if ("$int" in v) return ["CAST(? AS INTEGER)", [v.$int]];
  if ("$real" in v) return ["CAST(? AS REAL)", [v.$real]];
  if (v.$hex === "") return ["X''", []];
  const bytes = new Uint8Array(v.$hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(v.$hex.slice(2 * i, 2 * i + 2), 16);
  return ["?", [bytes.buffer]];
}

export class ApplyError extends Error {}

function tableOf(tables: Map<string, Table>, name: string): Table {
  const t = tables.get(name);
  if (!t) throw new ApplyError(`no captured table ${name}`);
  return t;
}

function checkCols(t: Table, cols: string[]): void {
  for (const c of cols) if (!t.cols.includes(c)) throw new ApplyError(`${t.name} has no column ${c}`);
}

export function putRow(sql: Sql, t: Table, row: Row): void {
  const cols = Object.keys(row);
  checkCols(t, cols);
  const bound = cols.map((c) => bindValue(row[c]!));
  sql.exec(`INSERT OR REPLACE INTO ${q(t.name)}(${cols.map(q).join(", ")}) VALUES (${bound.map((b) => b[0]).join(", ")})`, ...bound.flatMap((b) => b[1]));
}

function delRow(sql: Sql, t: Table, key: Row): void {
  const cols = Object.keys(key);
  checkCols(t, cols);
  const bound = cols.map((c) => bindValue(key[c]!));
  sql.exec(`DELETE FROM ${q(t.name)} WHERE ${cols.map((c, i) => `${q(c)} IS ${bound[i]![0]}`).join(" AND ")}`, ...bound.flatMap((b) => b[1]));
}

/**
 * Replays one entry with capture off and stores it verbatim. `put` is a full-row INSERT OR REPLACE
 * and `del` deletes by key, both idempotent, so a fuzzy snapshot plus every entry after its `as_of`
 * converges (§1.3). The caller runs this inside one transaction and checks the chain first.
 */
export function applyEntry(sql: Sql, tables: Map<string, Table>, e: ReplEntry): void {
  for (const c of e.changes) {
    const t = tableOf(tables, c.t);
    if (c.op === "put") putRow(sql, t, c.row);
    else if (c.op === "del") delRow(sql, t, c.key);
    else {
      sql.exec(`DELETE FROM ${q(t.name)}`);
      for (const r of c.rows) putRow(sql, t, r);
    }
  }
  store(sql, e);
}

export const tableMap = (sql: Sql, cls: ReplClass) => new Map(capturedTables(sql, cls).map((t) => [t.name, t]));
