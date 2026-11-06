// Pack compaction (docs/M4-PLAN.md §1.8): more than `COVER_MIN` uncovered level-0 packs are spliced,
// without inflating, into one level-1 cover; fetch plans send the cover in their place. A covered
// pack's chunks outlive the cover by `CHUNK_GRACE_MS`, so a fetch already streaming them finishes.
import { Buffer } from "node:buffer";
import { PACK_MAX_BYTES } from "../p0.ts";
import type { Entry } from "./indexer.ts";
import { concat } from "./pktline.ts";
import { splice, type Source } from "./splice.ts";
import { packChunks, packEntries, putPack } from "./store.ts";

export const COVER_MIN = 8;
/** A cover is built in memory, so it stays within what one push may carry. */
export const COVER_MAX_BYTES = PACK_MAX_BYTES;
export const CHUNK_GRACE_MS = 10 * 60_000;

interface Candidate {
  id: string;
  bytes: number;
}

/** Uncovered level-0 packs in the order their first ref version landed, as many as fit one cover. */
function candidates(sql: SqlStorage): Candidate[] {
  const rows = sql
    .exec<Candidate>(
      `SELECT p.id, p.bytes FROM packs p JOIN ref_versions v ON v.pack = p.id
       WHERE p.level = 0 AND p.covered_by IS NULL AND p.bytes <= ? GROUP BY p.id ORDER BY min(v.id)`,
      COVER_MAX_BYTES,
    )
    .toArray();
  const out: Candidate[] = [];
  let total = 0;
  for (const r of rows) {
    if (total + r.bytes > COVER_MAX_BYTES) break;
    out.push(r);
    total += r.bytes;
  }
  return out;
}

/** Whether a cover would be built now. */
export const due = (sql: SqlStorage) => candidates(sql).length > COVER_MIN;

/** Builds one cover when enough packs wait; returns its id and the packs it covers. */
export function compactOnce(sql: SqlStorage, at: string): { cover: string; covered: string[] } | null {
  const members = candidates(sql);
  if (members.length <= COVER_MIN) return null;
  const sent = new Set<string>();
  const sources = members.map((m): Source => {
    const entries = packEntries(sql, m.id);
    const drop = new Set(entries.filter((e) => sent.has(e.oid)).map((e) => e.offset));
    for (const e of entries) sent.add(e.oid);
    return { bytes: m.bytes, chunks: packChunks(sql, m.id), entries, drop };
  });
  const entries: Entry[] = [];
  const bytes = concat([...splice(sources, (e) => entries.push(e))]);
  const cover = Buffer.from(bytes.subarray(bytes.length - 20)).toString("hex");
  putPack(sql, { id: cover, bytes, entries, level: 1, at });
  for (const m of members) sql.exec("UPDATE packs SET covered_by = ?, covered_at = ? WHERE id = ?", cover, at, m.id);
  return { cover, covered: members.map((m) => m.id) };
}

/** Deletes the chunks and entry tables of packs covered before `before`; the pack rows stay for the plan's mapping. */
export function dropCovered(sql: SqlStorage, before: string): number {
  const gone = sql.exec<{ id: string }>("SELECT id FROM packs WHERE covered_by IS NOT NULL AND covered_at < ? AND id IN (SELECT pack FROM pack_chunks)", before).toArray();
  for (const { id } of gone) {
    sql.exec("DELETE FROM pack_chunks WHERE pack = ?", id);
    sql.exec("DELETE FROM pack_index WHERE pack = ?", id);
  }
  return gone.length;
}

/** When the next covered pack's grace ends, if one still has chunks. */
export function nextDrop(sql: SqlStorage): number | null {
  const row = sql.exec<{ at: string | null }>("SELECT min(covered_at) AS at FROM packs WHERE covered_by IS NOT NULL AND id IN (SELECT pack FROM pack_chunks)").one();
  return row.at ? Date.parse(row.at) + CHUNK_GRACE_MS : null;
}
