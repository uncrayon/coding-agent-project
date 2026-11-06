import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { attach, call, converged, deployment, digests, post, readDb, repl, role, SECRET, sqliteFiles, until, type Deployment } from "./repl-stack.ts";
import { freePort } from "./lib.ts";

const TOPIC = "TopicDO";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `n` publishes on `d` from `clients` concurrent callers; the ones refused (a replica) are counted. */
async function publish(d: Deployment, name: string, n: number, clients: number, tag: string): Promise<number> {
  let next = 0;
  let ok = 0;
  await Promise.all(
    Array.from({ length: clients }, async () => {
      while (next < n) {
        const i = next++;
        const r = await call(d, TOPIC, name, "publish", [`agent-${i % clients}`, `${tag}-${i}`]);
        if (!r.error) ok++;
      }
    }),
  );
  return ok;
}

describe("repl-pair (two and three real workerd)", () => {
  let L: Deployment;
  let R1: Deployment;
  let R2: Deployment;
  before(async () => {
    L = await deployment(await freePort(), "local", 1);
    R1 = await deployment(await freePort(), "cf", 2);
    R2 = await deployment(await freePort(), "celld", 3);
  });
  after(async () => {
    for (const d of [L, R1, R2]) await d?.stop();
  });

  test("repl-pair: links are measured: a localhost-only member is reachable from one side only", async () => {
    const hidden = await deployment(await freePort(), "laptop", 4, { ALETHIO_CP_URL: "http://127.0.0.1:1" });
    try {
      const fromL = await post(`${L.url}/repl/_/hello`, { probe: [{ cp: "laptop", url: "http://127.0.0.1:1" }, { cp: "cf", url: R1.url }] }, { authorization: `Bearer ${SECRET}` });
      assert.equal(fromL.status, 200);
      assert.equal(fromL.body.cp, "local");
      assert.equal(fromL.body.index, 1);
      assert.deepEqual(fromL.body.reached.map((r: { cp: string }) => r.cp), ["cf"], "local cannot reach the laptop's public URL");
      const fromHidden = await post(`${hidden.url}/repl/_/hello`, { probe: [{ cp: "local", url: L.url }] }, { authorization: `Bearer ${SECRET}` });
      assert.equal(fromHidden.body.url, "http://127.0.0.1:1");
      assert.deepEqual(fromHidden.body.reached.map((r: { cp: string }) => r.cp), ["local"], "the laptop reaches local");
      const bad = await post(`${L.url}/repl/_/hello`, { probe: [] }, { authorization: "Bearer wrong" });
      assert.equal(bad.status, 401);
    } finally {
      await hidden.stop();
    }
  });

  test("repl-pair: 600 appends from 8 clients: chain and table digests equal on all three", async () => {
    const name = "topic:00000000000000000000000600:load";
    await call(L, TOPIC, name, "subscribe", ["root", "session:00000000000000000000000001"]);
    await attach([L, R1, R2], TOPIC, name);
    assert.equal(await publish(L, name, 600, 8, "load"), 600);
    const tip = await converged([L, R1, R2], TOPIC, name);
    assert.ok(tip.seq >= 600, `tip ${tip.seq}`);
    const [a, b, c] = await Promise.all([L, R1, R2].map((d) => digests(d, TOPIC, name)));
    assert.deepEqual(b!.tables, a!.tables);
    assert.deepEqual(c!.tables, a!.tables);
    assert.equal(a!.tables.find((t) => t.table === "log")!.rows, 601);
    for (const d of [R1, R2]) assert.equal((await role(d, TOPIC, name)).role, "replica");
    const refused = await call(R1, TOPIC, name, "publish", ["agent-x", "on-replica"]);
    assert.match(String(refused.error), /read only/, "a replica refuses writes");
  });

  test("repl-pair: replica SIGKILLed mid-stream catches up with no gap", async () => {
    const name = "topic:00000000000000000000000601:kill";
    await call(L, TOPIC, name, "subscribe", ["root", "session:00000000000000000000000001"]);
    await attach([L, R1, R2], TOPIC, name);
    const load = publish(L, name, 300, 4, "kill");
    await until("R2 to hold part of the log", async () => ((await role(R2, TOPIC, name)).tip.seq > 50 ? true : null));
    await R2.restart("SIGKILL");
    await load;
    await converged([L, R1, R2], TOPIC, name);
    for (const f of sqliteFiles(R2, TOPIC)) {
      const db = readDb(f);
      const seqs = (db.prepare("SELECT seq FROM repl_log ORDER BY seq").all() as { seq: number }[]).map((r) => r.seq);
      if (!seqs.length) continue;
      const base = db.prepare("SELECT value FROM repl_state WHERE key = 'base'").get() as { value: string } | undefined;
      const from = base ? JSON.parse(base.value).seq + 1 : 1;
      assert.equal(seqs[0], from, `${f}: the log starts right after its base`);
      assert.equal(seqs.at(-1)! - seqs[0]! + 1, seqs.length, `${f}: no gap`);
    }
    assert.deepEqual((await digests(R2, TOPIC, name)).tables, (await digests(L, TOPIC, name)).tables);
  });

  test("repl-pair: stale ship and stale append are 409 stale_epoch", async () => {
    const name = "topic:00000000000000000000000602:stale";
    await call(L, TOPIC, name, "subscribe", ["root", "session:00000000000000000000000001"]);
    await attach([L, R1, R2], TOPIC, name);
    const tip = await converged([L, R1, R2], TOPIC, name);
    const shipped = await repl(R1, TOPIC, name, "ship", { from: "local", schema: 1, epoch: 16, prev: tip, entries: [] });
    assert.equal(shipped.body.reason, "stale_epoch");
    assert.equal(shipped.body.epoch, 17);
    const entry = { seq: tip.seq + 1, epoch: 16, ts: new Date().toISOString(), kind: "changes", cmds: [], changes: [{ op: "put", t: "subscribers", row: { agent: "intruder", session: "x" } }], sha: "0".repeat(64) };
    const appended = await repl(R1, TOPIC, name, "ship", { from: "local", schema: 1, epoch: 16, prev: tip, entries: [entry] });
    assert.equal(appended.body.reason, "stale_epoch");
    const pulled = await repl(L, TOPIC, name, "ship", { from: "cf", schema: 1, epoch: 16, prev: tip, entries: [entry] });
    assert.equal(pulled.body.reason, "stale_epoch", "the primary refuses an older epoch too");
    assert.ok(!(await call(R1, TOPIC, name, "subscribers", [])).result.some((s: { agent: string }) => s.agent === "intruder"));
  });

  const BOARD = "TaskBoardDO";
  const claim = (d: Deployment, name: string, call: string) => call_(d, name, ["root", { op: "claim", task: "t1", expect_version: null }, null, call]);
  const call_ = (d: Deployment, name: string, args: unknown[]) => call(d, BOARD, name, "write", args);
  async function board(name: string): Promise<void> {
    assert.equal((await call_(L, name, ["root", { op: "add", task: "t1", title: "T", files: [] }, null])).error, null);
    await attach([L, R1, R2], BOARD, name);
    await converged([L, R1, R2], BOARD, name);
  }

  test("repl-pair: claims ack when the sync replica has the entry while the async replica is SIGSTOPped", async () => {
    const name = "board:00000000000000000000000603";
    await board(name);
    R2.wd.proc.kill("SIGSTOP");
    try {
      const t0 = Date.now();
      const r = await claim(L, name, "hc_01J00000000000000000000603");
      assert.equal(r.result.ok, true, JSON.stringify(r));
      assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
      const held = (await call(R1, BOARD, name, "__query", ["SELECT claimed_by FROM tasks WHERE id = 't1'"])).result;
      assert.deepEqual(held, [{ claimed_by: "root" }], "the sync replica holds the claim when it is acked");
    } finally {
      R2.wd.proc.kill("SIGCONT");
    }
    await converged([L, R1, R2], BOARD, name);
  });

  test("repl-pair: claims answer 503 unknown_outcome after 5 s when the sync replica is SIGSTOPped, and the retry answers the first result", async () => {
    const name = "board:00000000000000000000000604";
    await board(name);
    const call1 = "hc_01J00000000000000000000604";
    R1.wd.proc.kill("SIGSTOP");
    let r;
    try {
      const t0 = Date.now();
      r = await claim(L, name, call1);
      const ms = Date.now() - t0;
      assert.ok(ms >= 4900 && ms < 9000, `${ms} ms`);
    } finally {
      R1.wd.proc.kill("SIGCONT");
    }
    assert.deepEqual(r.result, { status: 503, error: { error: "unknown_outcome" }, headers: { "retry-after": "1" } });
    await converged([L, R1, R2], BOARD, name);
    const again = await claim(L, name, call1);
    assert.equal(again.result.ok, true);
    const version = (await call(L, BOARD, name, "view", [])).result.version;
    assert.equal(again.result.version, version, "the retry answered the stored result: the board moved once");
  });

  test("repl-pair: bootstrap of a 3 MiB SessionDO pages and converges", async () => {
    const name = "session:00000000000000000000000605";
    const chunk = "x".repeat(30_000);
    for (let i = 0; i < 4; i++) {
      const stmts = Array.from({ length: 26 }, (_, j) => `INSERT INTO meta(key, value) VALUES ('bulk-${i}-${j}', '${chunk}')`);
      const r = await call(L, "SessionDO", name, "__sql", [stmts, { method: "bulk", args: { i }, key: `bulk-${i}` }, false]);
      assert.equal(r.error, null);
    }
    await attach([L, R1], "SessionDO", name);
    await converged([L, R1], "SessionDO", name);
    await attach([L, R1, R2], "SessionDO", name);
    const tip = await converged([L, R1, R2], "SessionDO", name, 60_000);
    const base = (await call(R2, "SessionDO", name, "__query", ["SELECT value FROM repl_state WHERE key = 'base'"])).result[0];
    assert.ok(base, "the late replica bootstrapped from a snapshot");
    const [a, c] = await Promise.all([digests(L, "SessionDO", name), digests(R2, "SessionDO", name)]);
    assert.deepEqual(c.tables, a.tables);
    assert.ok(a.tables.find((t) => t.table === "meta")!.rows >= 104);
    assert.equal(c.tip.sha, tip.sha);
    await sleep(0);
  });
});
