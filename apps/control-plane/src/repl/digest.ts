// Table digests (§1.4 `digest`): SHA-256 over each captured table's rows in key order, one JCS row
// per line. REALs are re-encoded as the shortest round-trip text first, because SQLite's
// `%!.17g` text differs between targets (P0 §3.2) while the stored double does not.
import type { SqlJson, TableDigest } from "@alethio/protocol";
import { createHash } from "node:crypto";
import type { Row, Sql, Table } from "./capture.ts";
import { jcs } from "./jcs.ts";
import { rowsAfter } from "./snapshot.ts";

const BATCH = 512;

export function normalize(v: SqlJson): SqlJson {
  return v !== null && typeof v === "object" && "$real" in v ? { $real: String(Number(v.$real)) } : v;
}

const normalRow = (r: Row): Row => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, normalize(v)]));

export function tableDigest(sql: Sql, t: Table): TableDigest {
  const h = createHash("sha256");
  let rows = 0;
  let after: SqlJson[] = [];
  for (;;) {
    const batch = rowsAfter(sql, t, after, BATCH);
    for (const { row } of batch) {
      h.update(`${rows ? "\n" : ""}${jcs(normalRow(row))}`);
      rows++;
      after = t.keys.map((k) => row[k] ?? null);
    }
    if (batch.length < BATCH) break;
  }
  return { table: t.name, rows, sha: h.digest("hex") };
}

export const digestTables = (sql: Sql, tables: Table[]): TableDigest[] => tables.map((t) => tableDigest(sql, t));
