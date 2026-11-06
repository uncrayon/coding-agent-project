// G2 (docs/M4-PLAN.md §5): M0-5's five conformance checks with stock git against real workerd, plus
// a clone after a restart. Every clone and fetch is checked with `git fsck --full --strict`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { decodeEntries } from "../src/git/indexer.ts";
import { gitStack, pushGate, seedRepo, type GitStack } from "./git-stack.ts";
import { freePort } from "./lib.ts";

const PORT = await freePort();
const P1 = "01JB4TWKCRQRP9P82N4BENY100";
const P2 = "01JB4TWKCRQRP9P82N4BENY200";

/** 40 commits over 60 files, each commit editing a few lines, so the pack holds delta chains; one merge. */
function history(): Record<string, string>[] {
  const files = Array.from({ length: 60 }, (_, f) => Array.from({ length: 80 }, (_, l) => `file ${f} line ${l} ${"abcdefgh".repeat(l % 9)}`));
  return Array.from({ length: 40 }, (_, c) => {
    const out: Record<string, string> = {};
    for (let k = 0; k < 4; k++) {
      const f = (c * 7 + k * 13) % files.length;
      files[f]![(c * 11 + k) % 80] = `changed by commit ${c}`;
      out[`dir${f % 6}/f${f}.txt`] = files[f]!.join("\n");
    }
    return out;
  });
}

describe("git-conformance", () => {
  let s: GitStack;
  let seed: string;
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
    return rev(d);
  };
  const clone = async (name: string, pusher = P1) => {
    await s.git(s.tmp, ["clone", "-q", s.remote("demo", pusher), dir(name)]);
    return dir(name);
  };
  const refs = () => Object.fromEntries(s.sql<{ name: string; tip: string }>("SELECT name, tip FROM refs").map((r) => [r.name, r.tip]));

  before(async () => {
    s = await gitStack(PORT);
    seed = dir("seed");
    seedRepo(seed, history());
    await s.git(seed, ["checkout", "-q", "-b", "side", "HEAD~5"]);
    await commit(seed, "side.txt", "side work");
    await s.git(seed, ["checkout", "-q", "main"]);
    await s.git(seed, ["merge", "-q", "--no-edit", "side"]);
    await s.git(seed, ["repack", "-adq", "--depth=50"]);
    await s.git(seed, ["remote", "add", "origin", s.remote("demo", P1)]);
  });
  after(() => s.stop());

  test("push, clone, diff -r empty, fsck --full --strict clean", async () => {
    await s.git(seed, ["push", "-q", "origin", "main"]);
    const c = await clone("c1");
    assert.equal(await rev(c), await rev(seed));
    assert.equal(await rev(c, "HEAD^{tree}"), await rev(seed, "HEAD^{tree}"));
    assert.equal(execFileSync("diff", ["-r", "-x", ".git", seed, c], { encoding: "utf8" }), "", "diff -r is empty");
    await fsck(c);
  });

  test("two branches at once", async () => {
    const gate = await pushGate(s.url);
    try {
      const dirs = [P1, P2].map((p) => dir(`two-${p}`));
      for (const [i, p] of [P1, P2].entries()) {
        await s.git(s.tmp, ["clone", "-q", `${gate.url}/git/demo/a/${p}`, dirs[i]!]);
        await commit(dirs[i]!, `two-${i}.txt`, `branch ${i}`);
      }
      const pushes = Promise.all(dirs.map((d, i) => s.git(d, ["push", "origin", `HEAD:alethio/${[P1, P2][i]}`], { ok: false })));
      await gate.held(2);
      gate.release();
      assert.deepEqual((await pushes).map((r) => r.code), [0, 0]);
      const c = await clone("two-check");
      for (const [i, p] of [P1, P2].entries()) assert.equal(await rev(c, `origin/alethio/${p}`), await rev(dirs[i]!));
      await fsck(c);
    } finally {
      await gate.close();
    }
  });

  test("same-branch race then pull --rebase and push", async () => {
    const gate = await pushGate(s.url);
    try {
      const dirs = ["race-a", "race-b"].map(dir);
      for (const [i, d] of dirs.entries()) {
        await s.git(s.tmp, ["clone", "-q", `${gate.url}/git/demo/a/${[P1, P2][i]}`, d]);
        await commit(d, `race-${i}.txt`, `racer ${i}`);
      }
      const pushes = Promise.all(dirs.map((d) => s.git(d, ["push", "origin", "HEAD:main"], { ok: false })));
      await gate.held(2);
      gate.release();
      const results = await pushes;
      assert.equal(results.filter((r) => r.code === 0).length, 1, "exactly one wins");
      const loser = dirs[results.findIndex((r) => r.code !== 0)]!;
      assert.match(results.find((r) => r.code !== 0)!.out, /\(non-fast-forward \(ref is at [0-9a-f]{7}, push expected [0-9a-f]{7}\)\)/);
      await s.git(loser, ["pull", "-q", "--rebase", "origin", "main"]);
      const pushed = s.git(loser, ["push", "-q", "origin", "HEAD:main"]);
      await gate.held(1);
      gate.release();
      await pushed;
      assert.equal(refs()["refs/heads/main"], await rev(loser));
      await fsck(await clone("race-check"));
    } finally {
      await gate.close();
    }
  });

  test("fetch after 12 pushes: duplicates dropped, fsck clean", async () => {
    const c = await clone("fetcher");
    const w1 = await clone("pusher-1", P1);
    const w2 = await clone("pusher-2", P2);
    let pushes = 0;
    for (let i = 0; i < 4; i++) {
      await s.git(w1, ["reset", "-q", "--hard", refs()["refs/heads/main"]!]);
      await commit(w1, `w1-${i}.txt`, `w1 ${i}`);
      await s.git(w1, ["push", "-q", "origin", "HEAD:main"]);
      pushes++;
      await commit(w1, `w1b-${i}.txt`, `only on alethio/${P1}`);
      await s.git(w1, ["push", "-q", "--force", "origin", `HEAD:alethio/${P1}`]);
      pushes++;
      await s.git(w2, ["fetch", "-q", "origin"]);
      await s.git(w2, ["reset", "-q", "--hard", `origin/alethio/${P1}`]);
      await commit(w2, `w2-${i}.txt`, `w2 ${i}`);
      await s.git(w2, ["push", "-q", "origin", `HEAD:alethio/${P2}`, "--force"]);
      pushes++;
    }
    assert.equal(pushes, 12);
    const stored = s.sql<{ n: number }>("SELECT sum(objects) AS n FROM packs")[0]!.n;
    const tipPacks = s.sql<{ pack: string; data: string }>("SELECT i.pack, hex(i.data) AS data FROM pack_index i JOIN ref_versions v ON v.pack = i.pack JOIN refs r ON r.version = v.id");
    const holders = new Map<string, Set<string>>();
    for (const row of tipPacks) for (const e of decodeEntries(Buffer.from(row.data, "hex"))) (holders.get(e.oid) ?? holders.set(e.oid, new Set()).get(e.oid)!).add(row.pack);
    assert.ok([...holders.values()].some((p) => p.size > 1), "the packs behind the current tips hold the same object twice");
    await s.git(c, ["fetch", "-q", "origin"]);
    await s.git(c, ["merge", "-q", "--ff-only", "origin/main"]);
    assert.equal(await rev(c, "origin/main"), refs()["refs/heads/main"]);
    assert.equal(await rev(c, `origin/alethio/${P2}`), refs()[`refs/heads/alethio/${P2}`]);
    await fsck(c);
    const fresh = dir("fresh-after-12");
    const cloned = await s.git(s.tmp, ["clone", "--progress", s.remote("demo", P1), fresh]);
    const sent = Number(cloned.out.match(/Receiving objects: 100% \((\d+)\/\d+\)/)?.[1] ?? NaN);
    assert.ok(sent < stored, `the stored packs repeat objects (${stored} stored) and the clone took ${sent}: duplicates dropped`);
    await fsck(fresh);
  });

  test("force-with-lease: matching, stale (client), stale between advertisement and CAS (server)", async () => {
    const branch = `alethio/${P1}`;
    const a = await clone("lease-a", P1);
    await s.git(a, ["checkout", "-q", "-b", "lease", `origin/${branch}`]);
    const before = await rev(a);
    await s.git(a, ["reset", "-q", "--hard", "HEAD~1"]);
    const rewritten = await commit(a, "lease.txt", "rewritten");
    const ok = await s.git(a, ["push", `--force-with-lease=${branch}:${before}`, "origin", `HEAD:${branch}`]);
    assert.match(ok.out, /\(forced update\)/, "a matching lease force-updates");
    assert.equal(refs()[`refs/heads/${branch}`], rewritten);

    const stale = await s.git(a, ["push", `--force-with-lease=${branch}:${before}`, "origin", `HEAD~1:${branch}`], { ok: false });
    assert.match(stale.out, /! \[rejected\] +HEAD~1 -> alethio\/[0-9A-Z]+ \(stale info\)/, "the client refuses a stale lease");

    const gate = await pushGate(s.url);
    try {
      const b = dir("lease-b");
      await s.git(s.tmp, ["clone", "-q", `${gate.url}/git/demo/a/${P1}`, b]);
      await s.git(b, ["checkout", "-q", "-b", "lease", `origin/${branch}`]);
      await s.git(b, ["reset", "-q", "--hard", "HEAD~1"]);
      await commit(b, "lease-b.txt", "b's rewrite");
      const leased = s.git(b, ["push", `--force-with-lease=${branch}:${rewritten}`, "origin", `HEAD:${branch}`], { ok: false });
      await gate.held(1);
      const moved = await commit(a, "lease-a2.txt", "a moves on");
      await s.git(a, ["push", "-q", "origin", `HEAD:${branch}`]);
      gate.release();
      const r = await leased;
      assert.notEqual(r.code, 0);
      assert.match(r.out, /! \[remote rejected\] HEAD -> alethio\/[0-9A-Z]+ \(non-fast-forward \(ref is at [0-9a-f]{7}, push expected [0-9a-f]{7}\)\)/, "the server's CAS refuses the lease that went stale in flight");
      assert.equal(refs()[`refs/heads/${branch}`], moved, "the other push is kept");
    } finally {
      await gate.close();
    }
  });

  test("clone after a workerd restart", async () => {
    const expected = refs();
    await s.restart();
    const c = await clone("after-restart");
    assert.equal(await rev(c), expected["refs/heads/main"]);
    assert.equal(await rev(c, `origin/alethio/${P2}`), expected[`refs/heads/alethio/${P2}`]);
    await fsck(c);
  });
});
