// G3 (docs/M4-PLAN.md §5): the repo API, the mirror job, and RepoDO's rows in the replication log.
import type { NodeId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { FakeNode, FAKE_CAPABILITIES } from "../dev/fake-node.ts";
import { gitStack, seedRepo, type GitStack } from "./git-stack.ts";
import { until } from "./lib.ts";

const MIRROR = "https://github.com/alethio-test/demo.git";

describe("repo-routes", () => {
  let s: GitStack;
  let work: string;
  let P1: string;
  const jobs = () => s.sql<{ node: string | null; state: string; commit_sha: string; url: string; ref: string }>("SELECT node, state, commit_sha, url, ref FROM mirror_jobs ORDER BY id");
  const push = async (text: string) => {
    writeFileSync(join(work, "f.txt"), text);
    await s.git(work, ["add", "-A"]);
    await s.git(work, ["commit", "-q", "-m", text]);
    await s.git(work, ["push", "-q", "origin", "HEAD:main"]);
    return (await s.git(work, ["rev-parse", "HEAD"])).out.trim();
  };

  before(async () => {
    s = await gitStack();
    work = join(s.tmp, "work");
    seedRepo(work, [{ "README.md": "routes\n" }]);
    await s.git(work, ["remote", "add", "origin", s.remote("demo", "import")]);
    P1 = await s.session("demo");
  });
  after(() => s.stop());

  test("PUT creates the repo and registers repo:default:<name> in UserDO", async () => {
    const r = await s.api("/api/repos/demo", { method: "PUT", body: { trunk: "main" } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { repo: "demo", trunk: "main", refs: [] });
    assert.deepEqual(s.sql("SELECT name, class FROM objects WHERE class = 'RepoDO'", "UserDO"), [{ name: "repo:default:demo", class: "RepoDO" }]);
    const tip = await push("first");
    const refs = await s.api("/api/repos/demo/refs");
    assert.deepEqual(refs.body, [{ name: "refs/heads/main", tip }]);
    const list = await s.api("/api/repos");
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body, [{ repo: "demo", trunk: "main", tip, mirror: null }]);
  });

  test("a repo created by a push is registered by the alarm", async () => {
    const d = join(s.tmp, "pushed");
    seedRepo(d, [{ "a.txt": "a\n" }]);
    await s.git(d, ["push", "-q", s.remote("pushed", "import"), "HEAD:main"]);
    // RepoDO marks itself registered only after UserDO has its row.
    await until("both repos registered", () => s.sql("SELECT 1 FROM settings WHERE key = 'registered' AND value = '1'").length === 2);
    assert.equal(s.sql("SELECT 1 FROM objects WHERE name = 'repo:default:pushed'", "UserDO").length, 1);
  });

  test("trunk must be a branch outside alethio/", async () => {
    for (const trunk of ["alethio/x", "alethio", "a..b", "bad name", ""]) {
      const r = await s.api("/api/repos/demo", { method: "PUT", body: { trunk } });
      assert.equal(r.status, 400, `trunk ${JSON.stringify(trunk)}`);
    }
    assert.equal((await s.api("/api/repos/demo", { method: "PUT", body: { trunk: "main" }, origin: null })).status, 403, "a cookie write needs the Origin");
  });

  test("mirror url other than https://github.com/<owner>/<repo>.git is 400", async () => {
    const bad = [
      "http://github.com/alethio-test/demo.git",
      "https://github.com.evil.example/alethio-test/demo.git",
      "https://gitlab.com/alethio-test/demo.git",
      "https://github.com/alethio-test/demo",
      "https://token@github.com/alethio-test/demo.git",
      "https://github.com/alethio-test/demo.git/extra",
      "https://github.com/alethio-test/../demo.git",
      "https://github.com/alethio-test/.git",
      "file:///tmp/mirror.git",
      "https://github.com:8443/alethio-test/demo.git",
    ];
    for (const url of bad) {
      const r = await s.api("/api/repos/demo", { method: "PUT", body: { mirror: { url } } });
      assert.equal(r.status, 400, url);
    }
    assert.equal(s.sql("SELECT 1 FROM settings WHERE key = 'mirror'").length, 0, "nothing was stored");
  });

  test("no mirror node: settings show pending_credentials", async () => {
    const r = await s.api("/api/repos/demo", { method: "PUT", body: { mirror: { url: MIRROR } } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await until("the alarm finds no mirror node", () => jobs().at(-1)?.state === "pending_credentials");
    const list = await s.api("/api/repos");
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body[0].mirror.url, MIRROR);
    assert.equal(list.body[0].mirror.state, "pending_credentials");
  });

  test("a node that is not the home machine is never handed a mirror job", async () => {
    const other = await s.enroll("other");
    const fake = await FakeNode.connect(s.url, other.token, other.node as NodeId);
    try {
      await fake.hello("other", { ...FAKE_CAPABILITIES, features: ["mirror"] });
      await push("not mirrored by a second machine");
      await until("the alarm reads the new job", () => jobs().at(-1)?.state !== "pending");
      assert.deepEqual([jobs().at(-1)?.state, jobs().at(-1)?.node], ["pending_credentials", null]);
    } finally {
      fake.close();
    }
  });

  test("trunk move enqueues one mirror_push for the mirror node", async () => {
    const fake = await FakeNode.connect(s.url, s.token, s.node as NodeId);
    try {
      await fake.hello("mirror-node", { ...FAKE_CAPABILITIES, features: ["mirror"] });
      const tip = await push("second");
      await until("the job is handed to the mirror node", () => jobs().at(-1)?.state === "queued");
      const all = jobs();
      assert.deepEqual(all.at(-1), { node: s.node, state: "queued", commit_sha: tip, url: MIRROR, ref: "refs/heads/main" });
      assert.equal(all.filter((j) => ["pending", "pending_credentials", "queued"].includes(j.state)).length, 1, "one open job");
      assert.ok(all.slice(0, -1).every((j) => j.state === "superseded"), "older jobs are superseded");
      await s.git(work, ["push", "-q", s.remote("demo", P1), `HEAD:alethio/${P1}`]);
      assert.equal(jobs().length, all.length, "a branch push enqueues nothing");
    } finally {
      fake.close();
    }
  });

  test("RepoDO rows are captured, blobs as $hex", async () => {
    const tip = await push("captured");
    const chunk = s.sql<{ pack: string; data: string }>("SELECT pack, lower(hex(data)) AS data FROM pack_chunks ORDER BY rowid DESC LIMIT 1")[0]!;
    const changes = s.sql<{ changes: string }>("SELECT changes FROM repl_log").flatMap((r) => JSON.parse(r.changes) as { t: string; op: string; row?: Record<string, unknown> }[]);
    const put = (t: string, match: (row: Record<string, unknown>) => boolean) => changes.some((c) => c.t === t && c.op === "put" && match(c.row!));
    assert.ok(put("pack_chunks", (r) => r.pack === chunk.pack && (r.data as { $hex: string }).$hex === chunk.data), "a pack chunk travels as $hex");
    assert.ok(put("refs", (r) => r.name === "refs/heads/main" && r.tip === tip), "the ref move");
    assert.ok(put("ref_versions", (r) => r.new === tip), "the ref version");
    assert.ok(put("commits", (r) => r.sha === tip), "the commit");
    assert.ok(put("pack_index", (r) => r.pack === chunk.pack), "the entry table");
    assert.ok(!changes.some((c) => c.t.startsWith("repl_") || c.t === "local_meta"), "deployment-local tables are not captured");
  });
});
