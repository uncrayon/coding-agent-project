// Which stored packs a fetch sends (M0-5's planFetch). A ref version's pack holds what its push
// added; the versions the pusher was shown (`version_deps`) hold the rest. Walking from each want
// collects every pack its closure needs, minus packs whose tip the client already has. A covered
// pack is replaced by its cover; an object an earlier pack in the plan holds is dropped.
import type { Source } from "./splice.ts";
import { packChunks, packEntries, packRow } from "./store.ts";

export type Plan = { ok: true; known: string[]; sources: Source[] } | { ok: false; error: string };

/** The haves this remote knows, in the order the client sent them. */
export function knownHaves(sql: SqlStorage, haves: string[]): string[] {
  if (haves.length === 0) return [];
  const known = new Set(
    sql
      .exec<{ sha: string }>("SELECT value AS sha FROM json_each(?) WHERE value IN (SELECT sha FROM commits UNION SELECT new FROM ref_versions)", JSON.stringify(haves))
      .toArray()
      .map((r) => r.sha),
  );
  return haves.filter((h) => known.has(h));
}

function closure(sql: SqlStorage, roots: string[]): Set<string> {
  if (roots.length === 0) return new Set();
  return new Set(
    sql
      .exec<{ sha: string }>(
        `WITH RECURSIVE a(sha) AS (SELECT value FROM json_each(?) UNION SELECT p.parent FROM commit_parents p JOIN a ON p.sha = a.sha)
         SELECT sha FROM a`,
        JSON.stringify(roots),
      )
      .toArray()
      .map((r) => r.sha),
  );
}

/** The ref version a want starts from: the latest that set a ref to it, else the first whose pack brought it. */
function startVersion(sql: SqlStorage, want: string): number | null {
  const v =
    sql.exec<{ id: number }>("SELECT id FROM ref_versions WHERE new = ? ORDER BY id DESC LIMIT 1", want).toArray()[0] ??
    sql.exec<{ id: number }>("SELECT v.id FROM commits c JOIN ref_versions v ON v.pack = c.pack WHERE c.sha = ? ORDER BY v.id LIMIT 1", want).toArray()[0];
  return v?.id ?? null;
}

export function planFetch(sql: SqlStorage, wants: string[], haves: string[]): Plan {
  const known = knownHaves(sql, haves);
  const have = closure(sql, known);
  const stack: number[] = [];
  for (const w of wants) {
    const v = startVersion(sql, w);
    if (v === null) return { ok: false, error: `upload-pack: not our ref ${w}` };
    stack.push(v);
  }
  const seen = new Set<number>();
  const first = new Map<string, number>();
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const v = sql.exec<{ new: string; pack: string | null }>("SELECT new, pack FROM ref_versions WHERE id = ?", id).one();
    if (v.pack && !have.has(v.new)) {
      const pack = packRow(sql, v.pack)!;
      const sent = pack.covered_by ?? pack.id;
      first.set(sent, Math.min(id, first.get(sent) ?? id));
    }
    for (const d of sql.exec<{ dep: number }>("SELECT dep FROM version_deps WHERE version = ?", id)) stack.push(d.dep);
  }
  const ids = [...first.keys()].sort((a, b) => first.get(a)! - first.get(b)!);
  const sent = new Set<string>();
  const sources = ids.map((id): Source => {
    const entries = packEntries(sql, id);
    const drop = new Set(entries.filter((e) => sent.has(e.oid)).map((e) => e.offset));
    for (const e of entries) sent.add(e.oid);
    return { bytes: packRow(sql, id)!.bytes, chunks: packChunks(sql, id), entries, drop };
  });
  return { ok: true, known, sources };
}
