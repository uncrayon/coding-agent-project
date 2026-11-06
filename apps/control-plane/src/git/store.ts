// Packs as immutable chunk rows in RepoDO's SQLite (docs/M4-PLAN.md §1.8; P0 row 4 keeps them out of
// R2): the pack bytes in `pack_chunks`, its entry table in `pack_index`, both cut at `CHUNK_BYTES`.
import { decodeEntries, encodeEntries, type Entry } from "./indexer.ts";

/** Under Cloudflare's 2 MB row limit, and under 1 MiB as hex in a replication entry. */
export const CHUNK_BYTES = 256 * 1024;

export interface PackRow {
  id: string;
  bytes: number;
  objects: number;
  level: number;
  created_at: string;
  covered_by: string | null;
  covered_at: string | null;
}

const ab = (b: Uint8Array): ArrayBuffer => b.slice().buffer;

function putChunks(sql: SqlStorage, table: "pack_chunks" | "pack_index", pack: string, bytes: Uint8Array): void {
  for (let n = 0, i = 0; i < bytes.length || n === 0; n++, i += CHUNK_BYTES) sql.exec(`INSERT INTO ${table}(pack, n, data) VALUES (?, ?, ?)`, pack, n, ab(bytes.subarray(i, i + CHUNK_BYTES)));
}

/** A new pack's rows; a pack already stored is left as it is. Returns whether it was new. */
export function putPack(sql: SqlStorage, p: { id: string; bytes: Uint8Array; entries: Entry[]; level: number; at: string }): boolean {
  if (sql.exec("SELECT 1 FROM packs WHERE id = ?", p.id).toArray().length) return false;
  sql.exec("INSERT INTO packs(id, bytes, objects, level, created_at) VALUES (?, ?, ?, ?, ?)", p.id, p.bytes.length, p.entries.length, p.level, p.at);
  putChunks(sql, "pack_chunks", p.id, p.bytes);
  putChunks(sql, "pack_index", p.id, encodeEntries(p.entries));
  return true;
}

/** The commits a pack brought, with their parents; a commit already known keeps its first pack. */
export function putCommits(sql: SqlStorage, pack: string, commits: { oid: string; parents: string[] }[]): void {
  for (const c of commits) {
    if (sql.exec("SELECT 1 FROM commits WHERE sha = ?", c.oid).toArray().length) continue;
    sql.exec("INSERT INTO commits(sha, pack) VALUES (?, ?)", c.oid, pack);
    c.parents.forEach((parent, n) => sql.exec("INSERT INTO commit_parents(sha, n, parent) VALUES (?, ?, ?)", c.oid, n, parent));
  }
}

/** A pack's bytes, chunk by chunk, read as they are consumed. */
export function* packChunks(sql: SqlStorage, pack: string): Generator<Uint8Array> {
  const count = sql.exec<{ n: number }>("SELECT count(*) AS n FROM pack_chunks WHERE pack = ?", pack).one().n;
  for (let n = 0; n < count; n++) yield new Uint8Array(sql.exec<{ data: ArrayBuffer }>("SELECT data FROM pack_chunks WHERE pack = ? AND n = ?", pack, n).one().data);
}

export function packEntries(sql: SqlStorage, pack: string): Entry[] {
  const parts = sql.exec<{ data: ArrayBuffer }>("SELECT data FROM pack_index WHERE pack = ? ORDER BY n", pack).toArray();
  const all = new Uint8Array(parts.reduce((n, p) => n + p.data.byteLength, 0));
  let o = 0;
  for (const p of parts) {
    all.set(new Uint8Array(p.data), o);
    o += p.data.byteLength;
  }
  return decodeEntries(all);
}

export function packRow(sql: SqlStorage, id: string): PackRow | null {
  return sql.exec<PackRow>("SELECT id, bytes, objects, level, created_at, covered_by, covered_at FROM packs WHERE id = ?", id).toArray()[0] ?? null;
}

/** Whether `anc` is `desc` or reachable from it through `commit_parents`. */
export function isAncestor(sql: SqlStorage, anc: string, desc: string): boolean {
  if (anc === desc) return true;
  return (
    sql
      .exec(
        `WITH RECURSIVE a(sha) AS (SELECT ? UNION SELECT p.parent FROM commit_parents p JOIN a ON p.sha = a.sha)
         SELECT 1 FROM a WHERE sha = ? LIMIT 1`,
        desc,
        anc,
      )
      .toArray().length > 0
  );
}
