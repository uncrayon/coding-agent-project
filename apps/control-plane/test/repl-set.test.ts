// Replication set identity (docs/M4-PLAN.md §1.2 addendum): every replication message names the
// set it belongs to, and an object refuses a message of any set but the one it was attached to.
// Deployment ids and indexes are reused from one set to the next, so neither `from` nor an epoch
// can tell a member from a peer still running an earlier set.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { call, conf, converged, deployment, digests, OTHER_SET, repl, role, TEST_SET, until, type Deployment } from "./repl-stack.ts";

const TOPIC = "TopicDO";
const GENESIS = { seq: 0, epoch: 0, sha: "0".repeat(64) };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const rpc = (d: Deployment, name: string, op: string, body: unknown = {}) => call(d, TOPIC, name, "replRpc", [op, { name, body }]);

async function write(d: Deployment, name: string, session: string): Promise<void> {
  assert.equal((await call(d, TOPIC, name, "subscribe", ["root", `session:${session}`])).error, null, `${d.cp} takes a write`);
}

const peerOf = async (d: Deployment, name: string, cp: string) => ((await rpc(d, name, "state")).result.peers as { cp: string; acked: unknown; last_error: string | null }[]).find((p) => p.cp === cp);

/** Every table but `epochs`, which a promotion adds a row to. */
const rows = async (d: Deployment, name: string) => (await digests(d, TOPIC, name)).tables.filter((t) => t.table !== "epochs");

describe("repl-set (real workerd)", () => {
  let L: Deployment;
  let R: Deployment;
  let S: Deployment;
  before(async () => {
    L = await deployment("local", 1);
    R = await deployment("cf", 2);
    S = await deployment("stray", 1);
  });
  after(async () => {
    for (const d of [L, R, S]) await d?.stop();
  });

  test("repl-set: a pull from another set is refused by an attached object that has no role yet, and the set's primary leads", async () => {
    const name = "topic:00000000000000000000000a03:post-attach-orphan";
    for (const d of [L, R]) assert.equal((await rpc(d, name, "attach", conf(name, [L, R]))).error, null);
    const schema = (await rpc(R, name, "schema")).result;
    const r = await repl(R, TOPIC, name, "pull", { set: OTHER_SET, from: "local", schema, seen: 66, after: GENESIS, max_bytes: 1 << 20 });
    assert.equal(r.status, 409, `refused (${JSON.stringify(r.body)})`);
    assert.deepEqual(r.body, { error: "wrong_set", set: TEST_SET }, "the refusal names the set the object belongs to");
    await write(L, name, "00000000000000000000000001");
    const t = await converged([L, R], TOPIC, name);
    assert.ok(t.seq > 0, "the write replicated");
    const l = await role(L, TOPIC, name);
    const v = await role(R, TOPIC, name);
    assert.deepEqual([l.role, l.epoch], ["primary", 17], "L leads at the set's epoch");
    assert.deepEqual([v.role, v.epoch, v.primary], ["replica", 17, "local"], "R follows L, not the earlier set's epoch 66");
  });

  test("repl-set: a primary of another set with the same index and epoch cannot ship to the set's replica", async () => {
    const name = "topic:00000000000000000000000a04:stray-continues";
    await write(L, name, "00000000000000000000000001");
    for (const d of [L, R]) assert.equal((await rpc(d, name, "attach", conf(name, [L, R]))).error, null);
    await converged([L, R], TOPIC, name);
    await write(S, name, "00000000000000000000000009");
    assert.equal((await rpc(S, name, "attach", conf(name, [S, R], { set: OTHER_SET }))).error, null);
    for (let i = 0; i < 3; i++) {
      await write(L, name, `0000000000000000000000001${i}`);
      await write(S, name, `0000000000000000000000002${i}`);
      await sleep(1500);
    }
    const t = await converged([L, R], TOPIC, name);
    assert.deepEqual(await role(R, TOPIC, name).then((v) => [v.role, v.epoch, v.primary]), ["replica", 17, "local"], "R follows L");
    assert.deepEqual(await role(L, TOPIC, name).then((v) => [v.role, v.epoch]), ["primary", 17], "L still leads");
    assert.deepEqual((await digests(R, TOPIC, name)).tables, (await digests(L, TOPIC, name)).tables, "R holds every row L acked, and none of S's");
    assert.equal(t.sha, (await role(L, TOPIC, name)).tip.sha);
    const p = await peerOf(S, name, "cf");
    assert.equal(p?.acked, null, "R took nothing from S");
    assert.match(p?.last_error ?? "", /wrong_set/, "S names why R does not move");
  });
});

describe("repl-set: a replica whose UserDO names a lower epoch (real workerd)", () => {
  test("repl-set: a replica attached at a lower epoch than it has seen keeps its log, and a force on it keeps every acked entry", async () => {
    const L = await deployment("local", 1);
    const R = await deployment("cf", 2);
    try {
      const name = "topic:00000000000000000000000a01:ahead-force";
      await write(L, name, "00000000000000000000000001");
      assert.equal((await rpc(L, name, "attach", conf(name, [L, R], { userEpoch: 33 }))).error, null);
      // L ships to R before R's own UserDO attaches it, as the sweeps of two deployments race.
      await sleep(1500);
      assert.equal((await rpc(R, name, "attach", conf(name, [L, R], { userEpoch: 17 }))).error, null);
      const t = await converged([L, R], TOPIC, name);
      assert.ok(t.seq > 0);
      assert.equal((await rpc(R, name, "attach", conf(name, [L, R], { userEpoch: 17 }))).error, null, "R's sweep attaches it again");
      assert.equal((await role(R, TOPIC, name)).tip.sha, t.sha, "R kept its log");
      const held = await rows(L, name);
      await L.stop();
      const f = await rpc(R, name, "force");
      assert.equal(f.result?.ok, true, `force on R (${JSON.stringify(f.result)})`);
      const v = await role(R, TOPIC, name);
      assert.deepEqual([v.role, v.epoch, v.tip.seq], ["primary", 50, t.seq + 1], "R leads at the next epoch after 33, one epoch entry past L's tip");
      assert.deepEqual(await rows(R, name), held, "R holds every row L acked");
    } finally {
      for (const d of [L, R]) await d.stop();
    }
  });
});

async function api(d: Deployment, cookie: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(`${d.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie, origin: d.url, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, body: await r.json() };
}

async function login(d: Deployment): Promise<string> {
  const claim = await fetch(`${d.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: d.url }, body: JSON.stringify({ code: d.codes.device, kind: "device", name: "phone" }) });
  assert.equal(claim.status, 200);
  return claim.headers.get("set-cookie")!.split(";")[0]!;
}

const userSet = async (d: Deployment) => (await call(d, "UserDO", "user:default", "replRpc", ["set", { name: "user:default", body: {} }])).result as string | null;

describe("repl-set: sets form and refuse (real workerd)", () => {
  let L: Deployment;
  let R: Deployment;
  before(async () => {
    L = await deployment("local", 1);
    R = await deployment("cf", 2);
  });
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  test("repl-set: the first replicate mints the set and the member joins it; a deployment of another set cannot take the member", async () => {
    const cookie = await login(L);
    assert.equal(await userSet(L), null, "no set before the first replicate");
    const r = await api(L, cookie, "/api/replication/deployments", { url: R.url, sync: null, client_request_id: "s1" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const set = await userSet(L);
    assert.match(set ?? "", /^set_[0-7][0-9A-HJKMNP-TV-Z]{25}$/, "L minted a set id");
    assert.equal(await userSet(R), set, "R joined it");
    await until("R's UserDO follows L", async () => (await role(R, "UserDO", "user:default")).role === "replica");
    const X = await deployment("celld", 3);
    try {
      const xc = await login(X);
      const x = await api(X, xc, "/api/replication/deployments", { url: R.url, sync: null, client_request_id: "s2" });
      assert.deepEqual([x.status, x.body], [409, { error: "in_another_set", set }], "X cannot take a member of L's set");
      assert.equal(await userSet(X), null, "X minted nothing");
      assert.deepEqual((await api(X, xc, "/api/replication")).body.deployments, [], "X stored no member");
      assert.equal(await userSet(R), set, "R is still in L's set");
      const join = await repl(R, "UserDO", "user:default", "join", conf("user:default", [X, R], { set: OTHER_SET }));
      assert.deepEqual([join.status, join.body], [409, { error: "in_another_set", set }], "a join naming another set changes nothing");
      assert.equal((await role(R, "UserDO", "user:default")).primary, "local");
    } finally {
      await X.stop();
    }
  });

  test("repl-set: an object attached with another set drops what it held for the earlier set", async () => {
    const name = "topic:00000000000000000000000a05:rebind";
    await write(L, name, "00000000000000000000000001");
    for (const d of [L, R]) assert.equal((await rpc(d, name, "attach", conf(name, [L, R]))).error, null);
    assert.ok((await converged([L, R], TOPIC, name)).seq > 0);
    assert.equal((await rpc(R, name, "attach", conf(name, [L, R], { set: OTHER_SET }))).error, null);
    const st = (await rpc(R, name, "state")).result;
    assert.deepEqual([st.tip.seq, st.peers], [0, []], "R holds no log and no peer progress of the earlier set");
    assert.equal((await call(R, TOPIC, name, "subscribers", [])).result.length, 0, "nor its rows");
    await write(L, name, "00000000000000000000000002");
    const p = await until("L names why R stopped", async () => {
      const x = await peerOf(L, name, "cf");
      return x?.last_error?.includes("wrong_set") ? x : null;
    });
    assert.equal(p.last_error, `ship: 409 {"error":"wrong_set","set":"${OTHER_SET}"}`);
  });
});

describe("repl-set: an object made on a primary after it was forced out (real workerd)", () => {
  test("repl-set: deposed, it re-snapshots from the new primary's never-written copy and re-sends the write that made it", async () => {
    const L = await deployment("local", 1);
    const R = await deployment("cf", 2);
    try {
      const name = "topic:00000000000000000000000a06:made-after-force";
      const cut: [string, string][] = [["local", "cf"], ["cf", "local"]];
      assert.equal((await rpc(L, name, "attach", conf(name, [L, R], { unreachable: cut }))).error, null);
      await write(L, name, "00000000000000000000000001");
      assert.equal((await rpc(R, name, "attach", conf(name, [R, L], { userEpoch: 34 }))).error, null);
      assert.equal((await rpc(L, name, "attach", conf(name, [R, L], { userEpoch: 34 }))).error, null, "L's UserDO learns of the force");
      const v = await until("L re-snapshotted and following R", async () => {
        const x = await role(L, TOPIC, name);
        return x.role === "replica" ? x : null;
      });
      assert.equal(v.primary, "cf");
      await until("L's write re-sent", async () => (await rpc(L, name, "quarantine")).result.parked === 0);
      const t = await converged([L, R], TOPIC, name);
      assert.ok(t.seq > 1);
      assert.deepEqual((await call(R, TOPIC, name, "subscribers", [])).result.map((s: { session: string }) => s.session), ["session:00000000000000000000000001"], "the write L acked alone is on R");
    } finally {
      for (const d of [L, R]) await d.stop();
    }
  });
});
