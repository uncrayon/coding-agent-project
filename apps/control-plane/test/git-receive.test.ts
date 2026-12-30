// G1b (docs/M4-PLAN.md §5): receive-pack with stock git against real workerd. Pushers are session
// ulids, as the node forwards them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { PACK_MAX_BYTES } from "../src/p0.ts";
import { GIT_ENV, gitStack, pushGate, seedRepo, type GitStack } from "./git-stack.ts";
import { until } from "./lib.ts";
import { call, deployment, type Deployment } from "./repl-stack.ts";

const MIB = 1 << 20;

describe("git-receive", () => {
  let s: GitStack;
  let P1: string, P2: string, P3: string, P4: string;
  const trunkUrl = (repo = "demo") => s.remote(repo, "import");
  const refs = () => Object.fromEntries(s.sql<{ name: string; tip: string }>("SELECT name, tip FROM refs").map((r) => [r.name, r.tip]));
  const head = async (dir: string, rev = "HEAD") => (await s.git(dir, ["rev-parse", rev])).out.trim();
  const commit = async (dir: string, file: string, text: string) => {
    writeFileSync(join(dir, file), text);
    await s.git(dir, ["add", "-A"]);
    await s.git(dir, ["commit", "-q", "-m", `${file}: ${text}`]);
    return head(dir);
  };

  before(async () => {
    s = await gitStack();
    [P1, P2, P3, P4] = [await s.session("demo"), await s.session("demo"), await s.session("demo"), await s.session("demo")];
  });
  after(() => s.stop());

  test("stock git pushes trunk and a pusher branch", async () => {
    const a = join(s.tmp, "a");
    seedRepo(a, [{ "README.md": "hello\n", "src/main.rs": "fn main() {}\n" }, { "README.md": "hello again\n" }]);
    await s.git(a, ["remote", "add", "origin", s.remote("demo", P1)]);
    await s.git(a, ["push", "-q", trunkUrl(), "main"]);
    await s.git(a, ["push", "-q", "origin", `main:alethio/${P1}`]);
    const tip = await commit(a, "work.txt", "agent work");
    await s.git(a, ["push", "-q", "origin", `HEAD:alethio/snap/${P1}/feature`]);
    assert.deepEqual(refs(), {
      "refs/heads/main": await head(a, "HEAD~1"),
      [`refs/heads/alethio/${P1}`]: await head(a, "HEAD~1"),
      [`refs/heads/alethio/snap/${P1}/feature`]: tip,
    });
    const shown = (await s.git(a, ["ls-remote", "origin"])).out;
    assert.match(shown, /refs\/heads\/main/);
    const asP2 = (await s.git(a, ["ls-remote", "--heads", s.remote("demo", P2)])).out;
    assert.match(asP2, /refs\/heads\/alethio\//, "upload-pack shows every ref");
    const versions = s.sql<{ pusher: string; pack: string | null }>("SELECT pusher, pack FROM ref_versions ORDER BY id");
    assert.equal(versions.length, 3);
    assert.deepEqual(versions.map((v) => v.pusher), ["import", P1, P1]);
    assert.ok(versions.every((v) => v.pack !== null));
    assert.equal(s.sql("SELECT 1 FROM packs").length, 3, "one pack per push, the empty one included");
  });

  test("push to another pusher's branch is refused", async () => {
    const b = join(s.tmp, "b");
    await s.git(s.tmp, ["clone", "-q", s.remote("demo", P2), b]);
    await commit(b, "intruder.txt", "x");
    const before = refs();
    const r = await s.git(b, ["push", "origin", `HEAD:alethio/${P1}`], { ok: false });
    assert.notEqual(r.code, 0);
    assert.match(r.out, new RegExp(`! \\[remote rejected\\] HEAD -> alethio/${P1} \\(outside your namespace`));
    const tag = await s.git(b, ["push", "origin", "HEAD:refs/tags/v1"], { ok: false });
    assert.match(tag.out, /\[remote rejected\].*not a branch name/);
    const df = await s.git(b, ["push", s.remote("demo", P1), `HEAD:alethio/${P1}/sub`], { ok: false });
    assert.match(df.out, new RegExp(`\\[remote rejected\\] HEAD -> alethio/${P1}/sub \\(cannot lock ref 'refs/heads/alethio/${P1}/sub': 'refs/heads/alethio/${P1}' exists\\)`), "a ref inside an existing ref's name is refused (git's D/F rule), so every clone can take every ref");
    assert.deepEqual(refs(), before);
  });

  test("same-branch race: one wins, loser sees non-fast-forward", async () => {
    const proxy = await pushGate(s.url);
    try {
      const dirs = ["r1", "r2"].map((d) => join(s.tmp, d));
      for (const [i, d] of dirs.entries()) {
        await s.git(s.tmp, ["clone", "-q", `${proxy.url}/git/demo/a/import`, d]);
        await commit(d, `race-${i}.txt`, String(i));
      }
      const packs = s.sql("SELECT 1 FROM packs").length;
      const pushes = Promise.all(dirs.map((d) => s.git(d, ["push", "origin", "HEAD:main"], { ok: false })));
      await proxy.held(2);
      proxy.release();
      const results = await pushes;
      const won = results.filter((r) => r.code === 0);
      const lost = results.filter((r) => r.code !== 0);
      assert.equal(won.length, 1, "exactly one push wins");
      assert.match(lost[0]!.out, /! \[remote rejected\] HEAD -> main \(non-fast-forward \(ref is at [0-9a-f]{7}, push expected [0-9a-f]{7}\)\)/);
      const winner = dirs[results.indexOf(won[0]!)]!;
      assert.equal(refs()["refs/heads/main"], await head(winner));
      assert.equal(s.sql("SELECT 1 FROM packs").length, packs + 1, "the loser stored no pack");
    } finally {
      await proxy.close();
    }
  });

  test("two branches at once both accepted", async () => {
    const proxy = await pushGate(s.url);
    try {
      const pushers = [P3, P4];
      const dirs = pushers.map((p) => join(s.tmp, `two-${p}`));
      for (const [i, d] of dirs.entries()) {
        await s.git(s.tmp, ["clone", "-q", `${proxy.url}/git/demo/a/${pushers[i]}`, d]);
        await commit(d, `two-${i}.txt`, String(i));
      }
      const pushes = Promise.all(dirs.map((d, i) => s.git(d, ["push", "origin", `HEAD:alethio/${pushers[i]}`], { ok: false })));
      await proxy.held(2);
      proxy.release();
      const results = await pushes;
      assert.deepEqual(results.map((r) => r.code), [0, 0], results.map((r) => r.out).join("\n"));
      for (const [i, d] of dirs.entries()) assert.equal(refs()[`refs/heads/alethio/${pushers[i]}`], await head(d));
    } finally {
      await proxy.close();
    }
  });

  test("pusher branch force and delete accepted, trunk force refused", async () => {
    const c = join(s.tmp, "c");
    await s.git(s.tmp, ["clone", "-q", s.remote("demo", P1), c]);
    await s.git(c, ["checkout", "-q", "-b", "mine", `origin/alethio/snap/${P1}/feature`]);
    await s.git(c, ["reset", "-q", "--hard", "HEAD~1"]);
    const rewritten = await commit(c, "rewritten.txt", "history rewritten");
    const forced = await s.git(c, ["push", "-f", "origin", `HEAD:alethio/snap/${P1}/feature`]);
    assert.match(forced.out, /\(forced update\)/);
    assert.equal(refs()[`refs/heads/alethio/snap/${P1}/feature`], rewritten);
    const deleted = await s.git(c, ["push", "origin", `:alethio/snap/${P1}/feature`]);
    assert.match(deleted.out, /\[deleted\]/);
    assert.equal(refs()[`refs/heads/alethio/snap/${P1}/feature`], undefined);

    const trunk = refs()["refs/heads/main"];
    const force = await s.git(c, ["push", "-f", trunkUrl(), "HEAD:main"], { ok: false });
    assert.match(force.out, /! \[remote rejected\] HEAD -> main \(non-fast-forward: trunk moves only by fast-forward\)/);
    const del = await s.git(c, ["push", trunkUrl(), ":main"], { ok: false });
    assert.match(del.out, /! \[remote rejected\] main \(trunk cannot be deleted\)/);
    assert.equal(refs()["refs/heads/main"], trunk);
  });

  test("a session cannot move trunk, even by fast-forward; an import can", async () => {
    const d = join(s.tmp, "forward");
    await s.git(s.tmp, ["clone", "-q", s.remote("demo", P1), d]);
    const trunk = refs()["refs/heads/main"];
    const tip = await commit(d, "forward.txt", "on top of trunk");
    const asSession = await s.git(d, ["push", "origin", "HEAD:main"], { ok: false });
    assert.match(asSession.out, /! \[remote rejected\] HEAD -> main \(trunk moves only by an import from your home machine; push alethio\/<you>\/\.\.\.\)/);
    assert.equal(refs()["refs/heads/main"], trunk);
    await s.git(d, ["push", "-q", trunkUrl(), "HEAD:main"]);
    assert.equal(refs()["refs/heads/main"], tip);
  });

  test("receivePack's command is stored as args_sha256 only", async () => {
    const d = join(s.tmp, "sentinel");
    await s.git(s.tmp, ["clone", "-q", s.remote("demo", P1), d]);
    const sentinel = `SENTINEL-${Math.random().toString(36).slice(2)}`;
    await commit(d, "sentinel.txt", sentinel);
    await s.git(d, ["push", "-q", "origin", `HEAD:alethio/${P1}`]);
    const cmds = s.sql<{ cmds: string }>("SELECT cmds FROM repl_log WHERE cmds LIKE '%receivePack%'");
    assert.ok(cmds.length > 0, "receive-pack commits name their command");
    for (const row of cmds) {
      for (const c of JSON.parse(row.cmds) as Record<string, unknown>[]) {
        if (c.method !== "receivePack") continue;
        assert.deepEqual(Object.keys(c).sort(), ["args_sha256", "key", "method", "resend"]);
        assert.match(String(c.args_sha256), /^[0-9a-f]{64}$/);
        assert.equal(c.resend, false);
      }
    }
    assert.equal(s.sql(`SELECT 1 FROM repl_log WHERE cmds LIKE '%${sentinel}%' OR cmds LIKE '%refs/heads%'`).length, 0, "no pushed bytes or ref names in any command");
  });

  test("a pack over PACK_MAX_BYTES is refused before anything is stored, with the repo push hint", async () => {
    const big = join(s.tmp, "big");
    seedRepo(big, [{ "README.md": "big\n" }]);
    mkdirSync(join(big, "blobs"));
    const { randomBytes } = await import("node:crypto");
    for (let i = 0; i < 3; i++) writeFileSync(join(big, "blobs", `r${i}`), randomBytes((PACK_MAX_BYTES + MIB) / 3 + 1024));
    await s.git(big, ["add", "-A"]);
    await s.git(big, ["commit", "-q", "-m", "random"]);
    // Not the covers: compaction of the earlier pushes can run while this one is refused.
    const stored = () => s.sql("SELECT 1 FROM pack_chunks WHERE pack NOT IN (SELECT id FROM packs WHERE level > 0)").length;
    const chunks = stored();
    const r = await s.git(big, ["push", trunkUrl("big"), "HEAD:main"], { ok: false });
    assert.notEqual(r.code, 0);
    assert.match(r.out, new RegExp(`remote unpack failed: error pack over ${PACK_MAX_BYTES / MIB} MiB; import with alethio-node repo push`));
    assert.equal(stored(), chunks, "no chunk stored");
    assert.equal(s.sql("SELECT 1 FROM settings WHERE value = 'big'").length, 0, "the repo was not even created");
  });
});

describe("git-receive on a replica", () => {
  let L: Deployment;
  let R: Deployment;
  let token = "";

  before(async () => {
    L = await deployment("local", 1);
    R = await deployment("cf", 2);
    const claim = (code: string, kind: string) => fetch(`${L.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: L.url }, body: JSON.stringify({ code, kind, name: kind }) });
    token = ((await (await claim(L.codes.node, "node")).json()) as { token: string }).token;
    const cookie = (await claim(L.codes.device, "device")).headers.get("set-cookie")!.split(";")[0]!;
    const rep = await fetch(`${L.url}/api/replication/deployments`, { method: "POST", headers: { "content-type": "application/json", origin: L.url, cookie }, body: JSON.stringify({ url: R.url, sync: null, client_request_id: "git-rep" }) });
    assert.equal(rep.status, 200, await rep.text());
    await until("the node token on the replica", async () => (await fetch(`${R.url}/git/fresh/a/import/info/refs?service=git-receive-pack`, { headers: { authorization: `Bearer ${token}` } })).status === 200, 40_000);
  });
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  test("a push to a repo the replica has never seen is refused read_only and lands nothing", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "git-replica-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    seedRepo(dir, [{ "a.txt": "a" }]);
    const push = spawnSync("git", ["-c", `http.extraHeader=Authorization: Bearer ${token}`, "push", `${R.url}/git/fresh/a/import`, "main"], { cwd: dir, env: { ...process.env, ...GIT_ENV, HOME: dir }, encoding: "utf8" });
    assert.notEqual(push.status, 0, `${push.stdout}${push.stderr}`);
    assert.match(push.stderr, /409/);
    const refs = (await call(R, "RepoDO", "repo:default:fresh", "__query", ["SELECT name FROM sqlite_master WHERE name = 'refs'"])).result as unknown[];
    const landed = refs.length ? ((await call(R, "RepoDO", "repo:default:fresh", "__query", ["SELECT name FROM refs"])).result as unknown[]) : [];
    assert.deepEqual(landed, [], "no ref on the replica");
  });
});
