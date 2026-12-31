// G3 (docs/M4-PLAN.md §5): the compaction alarm against real workerd. Twelve pushes become one cover;
// clones made before it keep fetching; covered chunks go once their grace ends (the clock is moved
// by rewriting `covered_at` while workerd is stopped).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { COVER_MIN } from "../src/git/compact.ts";
import { gitStack, pushGate, seedRepo, type GitStack } from "./git-stack.ts";
import { until } from "./lib.ts";

describe("repo-compact", () => {
  let s: GitStack;
  let P1: string, P2: string;
  const trunkUrl = () => s.remote("demo", "import");
  const dir = (name: string) => join(s.tmp, name);
  const rev = async (d: string, r = "HEAD") => (await s.git(d, ["rev-parse", r])).out.trim();
  const fsck = async (d: string) => {
    const r = await s.git(d, ["fsck", "--full", "--strict"], { ok: false });
    assert.equal(r.code, 0, `fsck in ${d}:\n${r.out}`);
  };
  const commit = async (d: string, file: string, text: string) => {
    writeFileSync(join(d, file), text);
    await s.git(d, ["add", "-A"]);
    await s.git(d, ["commit", "-q", "-m", `${file}: ${text}`]);
  };
  const tips = () => Object.fromEntries(s.sql<{ name: string; tip: string }>("SELECT name, tip FROM refs").map((r) => [r.name, r.tip]));
  const fetchAndCheck = async (d: string) => {
    await s.git(d, ["fetch", "-q", "origin"]);
    assert.equal(await rev(d, "origin/main"), tips()["refs/heads/main"]);
    await fsck(d);
  };

  before(async () => {
    s = await gitStack();
    [P1, P2] = [await s.session("demo"), await s.session("demo")];
  });
  after(() => s.stop());

  test("12 pushes then the alarm: one cover, covered chunks deleted, clone and every old fetch fsck clean", async () => {
    const w = dir("w");
    seedRepo(w, [{ "README.md": "compact me\n", "src/a.txt": "a\n".repeat(500) }]);
    await s.git(w, ["remote", "add", "origin", s.remote("demo", P1)]);
    const old: string[] = [];
    for (let i = 1; i <= 12; i++) {
      await commit(w, "src/a.txt", `${"a\n".repeat(500)}push ${i}\n`);
      await commit(w, `n${i}.txt`, `push ${i}\n`);
      await s.git(w, i % 3 === 0 ? ["push", "-q", "origin", `HEAD:alethio/${P1}`] : ["push", "-q", trunkUrl(), "HEAD:main"]);
      if (i === 1 || i === 5 || i === 9) {
        old.push(dir(`old-${i}`));
        await s.git(s.tmp, ["clone", "-q", s.remote("demo", P2), old.at(-1)!]);
      }
    }
    const level0 = s.sql<{ n: number }>("SELECT count(*) AS n FROM packs WHERE level = 0")[0]!.n;
    assert.ok(level0 > COVER_MIN, `${level0} level-0 packs`);
    await until("the alarm builds a cover", () => s.sql<{ n: number }>("SELECT count(*) AS n FROM packs WHERE level = 1")[0]!.n === 1 && s.sql("SELECT 1 FROM packs WHERE level = 0 AND covered_by IS NULL").length <= COVER_MIN, 15_000);
    const covered = s.sql<{ id: string; cover: string }>("SELECT id, covered_by AS cover FROM packs WHERE covered_by IS NOT NULL");
    assert.ok(covered.length > COVER_MIN, `${covered.length} packs covered`);
    assert.equal(new Set(covered.map((c) => c.cover)).size, 1, "one cover");
    assert.ok(s.sql("SELECT 1 FROM pack_chunks WHERE pack IN (SELECT id FROM packs WHERE covered_by IS NOT NULL)").length > 0, "covered chunks stay through the grace");

    for (const d of old) await fetchAndCheck(d);
    const fresh1 = dir("fresh-1");
    await s.git(s.tmp, ["clone", "-q", s.remote("demo", P2), fresh1]);
    await fsck(fresh1);

    await s.edit(["UPDATE packs SET covered_at = '2000-01-01T00:00:00.000Z' WHERE covered_by IS NOT NULL"], "SELECT 1 FROM packs WHERE level = 1");
    await commit(w, "after.txt", "after the grace\n");
    await s.git(w, ["push", "-q", trunkUrl(), "HEAD:main"]);
    await until("covered chunks are deleted", () => s.sql("SELECT 1 FROM pack_chunks WHERE pack IN (SELECT id FROM packs WHERE covered_by IS NOT NULL)").length === 0, 15_000);
    assert.equal(s.sql("SELECT 1 FROM pack_index WHERE pack IN (SELECT id FROM packs WHERE covered_by IS NOT NULL)").length, 0, "and their entry tables");

    for (const d of old) await fetchAndCheck(d);
    const fresh2 = dir("fresh-2");
    await s.git(s.tmp, ["clone", "-q", s.remote("demo", P2), fresh2]);
    await fsck(fresh2);
    assert.equal(await rev(fresh2), await rev(w));
    assert.equal(execFileSync("diff", ["-r", "-x", ".git", w, fresh2], { encoding: "utf8" }), "", "the clone after compaction has the pusher's tree");
  });

  test("race loser leaves no pack to collect", async () => {
    const gate = await pushGate(s.url);
    try {
      const dirs = ["race-0", "race-1"].map(dir);
      for (const i of dirs.keys()) {
        await s.git(s.tmp, ["clone", "-q", `${gate.url}/git/demo/a/import`, dirs[i]!]);
        await commit(dirs[i]!, `race-${i}.txt`, String(i));
      }
      const pushes = Promise.all(dirs.map((d) => s.git(d, ["push", "origin", "HEAD:main"], { ok: false })));
      await gate.held(2);
      gate.release();
      assert.equal((await pushes).filter((r) => r.code === 0).length, 1, "one push wins");
    } finally {
      await gate.close();
    }
    assert.deepEqual(s.sql("SELECT id FROM packs WHERE level = 0 AND id NOT IN (SELECT pack FROM ref_versions WHERE pack IS NOT NULL)"), [], "every level-0 pack backs a ref version: the CAS and the pack land together");
  });
});
