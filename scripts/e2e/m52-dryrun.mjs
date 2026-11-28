// `m52.mjs --dry-run` (docs/M5.2-PLAN.md §5 row E2): the run's plan, checked without starting anything. The hermetic
// scenarios' step ids are read from the sources, so a scenario with no step, a step under the wrong letter or a
// duplicated id fails here. The live and app steps run through the same step wrapper with nothing executed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP, LIVE, planned } from "./m52-live.mjs";
import { SCENARIOS } from "./m52-scenarios.mjs";

const SOURCES = ["m52-scenarios.mjs", "m52-broker.mjs", "m52-plan.mjs", "m52-sandbox.mjs", "m52-revoke.mjs", "m52-window.mjs", "m52-opencode.mjs"];

/** Step ids per scenario letter, from `step(ctx, "<id>"` and the `report.waiting|skip("<id>"` lines outside steps. */
export function stepIds(dir = import.meta.dirname) {
  const byLetter = {};
  const seen = new Set();
  const dupes = [];
  for (const file of SOURCES) {
    const text = readFileSync(join(dir, file), "utf8");
    for (const m of text.matchAll(/\bstep\(ctx, "([a-z]\.[a-z0-9_]+)"/g)) {
      if (seen.has(m[1])) dupes.push(m[1]);
      seen.add(m[1]);
      (byLetter[m[1][0]] ??= new Set()).add(m[1]);
    }
    for (const m of text.matchAll(/\breport\.(?:waiting|skip)\("([a-z]\.[a-z0-9_]+)"/g)) (byLetter[m[1][0]] ??= new Set()).add(m[1]);
  }
  return { byLetter, dupes };
}

export async function dryRun() {
  const { byLetter, dupes } = stepIds();
  const keys = Object.keys(SCENARIOS);
  const problems = [];
  if (dupes.length) problems.push(`duplicate step ids ${dupes.join(",")}`);
  for (const k of keys) if (!byLetter[k]?.size) problems.push(`scenario ${k} declares no step`);
  for (const k of Object.keys(byLetter)) if (!keys.includes(k)) problems.push(`steps under unknown scenario ${k}`);
  for (const [k, s] of Object.entries(SCENARIOS)) if (typeof s.run !== "function" || !s.title) problems.push(`scenario ${k} is not { title, run }`);
  const liveIds = await planned(LIVE);
  const appIds = await planned(APP);
  const liveKeys = Object.keys(LIVE);
  const appKeys = Object.keys(APP);
  for (const [group, ids] of [[LIVE, liveIds], [APP, appIds]]) for (const k of Object.keys(group)) if (!ids.some((id) => id.startsWith(`${k}.`))) problems.push(`${k} plans no step`);
  if (problems.length) return { ok: false, line: `FAIL e2e-plan ${problems.join("; ")}` };
  return { ok: true, line: `OK e2e-plan scenarios=${keys.join(",")} live=${liveKeys.join(",")} app=${appKeys.join(",")}` };
}
