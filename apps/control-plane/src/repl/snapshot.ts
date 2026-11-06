// Snapshot pages (§1.4): each captured table walked in primary-key order with a keyset cursor (the
// last row's key values), never by rowid, so composite keys and rows a REPLACE moved are handled.
import type { SnapshotCursor, SnapshotPage, SqlJson, Tip } from "@alethio/protocol";
import { bindValue, putRow, rowSql, type Row, type Sql, type Table } from "./capture.ts";

export const MAX_PAGE_BYTES = 1 << 20;
const BATCH = 256;

const q = (id: string) => `"${id.replaceAll('"', '""')}"`;

/** Rows of `t` after `after` (key values) in key order, encoded as `SqlJson`. */
export function rowsAfter(sql: Sql, t: Table, after: SqlJson[], limit: number): { row: Row; text: string }[] {
  const keys = t.keys.map(q).join(", ");
  const bound = after.map(bindValue);
  const where = after.length ? `WHERE (${keys}) > (${bound.map((b) => b[0]).join(", ")})` : "";
  return sql
    .exec<{ r: string }>(`SELECT ${rowSql(q(t.name), t.cols)} AS r FROM ${q(t.name)} ${where} ORDER BY ${keys} LIMIT ?`, ...bound.flatMap((b) => b[1]), limit)
    .toArray()
    .map(({ r }) => ({ row: JSON.parse(r) as Row, text: r }));
}

/** One page from `cursor` (null: the first table from its start). `as_of` is the caller's tip at the first page. */
export function exportPage(sql: Sql, tables: Table[], cursor: SnapshotCursor | null, asOf: Tip, schema: number, maxBytes = MAX_PAGE_BYTES): SnapshotPage {
  const at = cursor ? tables.findIndex((t) => t.name === cursor.table) : 0;
  const t = tables[at];
  if (!t) return { as_of: asOf, schema, table: cursor?.table ?? "meta", rows: [], next: null };
  const rows: Row[] = [];
  let bytes = 0;
  let after = cursor?.after ?? [];
  let more = true;
  let full = false;
  while (more && !full) {
    const batch = rowsAfter(sql, t, after, BATCH);
    more = batch.length === BATCH;
    for (const { row, text } of batch) {
      if (rows.length && bytes + text.length > maxBytes) {
        more = full = true;
        break;
      }
      rows.push(row);
      bytes += text.length;
      after = t.keys.map((k) => row[k] ?? null);
    }
  }
  const following = tables[at + 1];
  const next: SnapshotCursor | null = more ? { table: t.name, after } : following ? { table: following.name, after: [] } : null;
  return { as_of: asOf, schema, table: t.name, rows, next };
}

export function importRows(sql: Sql, t: Table, rows: Row[]): void {
  for (const r of rows) putRow(sql, t, r);
}

/** Empties every captured table except `meta`'s schema version, which `migrate` needs on the next wake. */
export function wipeTables(sql: Sql, tables: Table[]): void {
  for (const t of tables) sql.exec(t.name === "meta" ? "DELETE FROM meta WHERE key != 'schema_version'" : `DELETE FROM ${q(t.name)}`);
}
