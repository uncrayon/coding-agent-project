// A deployment reused for a new set still meets the peers of an earlier set: its replica pulling a
// wiped object, its primary shipping. Their messages name the earlier set, so every object refuses
// them (409 wrong_set) and keeps nothing of them: the new set's primary, at a lower epoch than the
// earlier set reached, replicates as if they were not there, and nothing it holds is deposed.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { call, conf, converged, deployment, digests, OTHER_SET, repl, role, TEST_SET, until, type Deployment } from "./repl-stack.ts";

const TOPIC = "TopicDO";
const GENESIS = { seq: 0, epoch: 0, sha: "0".repeat(64) };
const OLD_EPOCH = 66;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const rpc = (d: Deployment, name: string, op: string, body: unknown = {}) => call(d, TOPIC, name, "replRpc", [op, { name, body }]);

/** What the earlier set's replica sent after the wipe: a pull naming that set and the epoch it had seen. */
async function orphan(d: Deployment, name: string): Promise<void> {
  const schema = (await rpc(d, name, "schema")).result;
  const r = await repl(d, TOPIC, name, "pull", { set: OTHER_SET, from: "local", schema, seen: OLD_EPOCH, after: GENESIS, max_bytes: 1 << 20 });
  assert.deepEqual([r.status, r.body], [409, { error: "wrong_set", set: null }], "an object no set attached refuses the earlier set's pull");
  assert.equal((await rpc(d, name, "state")).result.tip.seq, 0, "and keeps nothing of it");
}

async function api(d: Deployment, cookie: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(`${d.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie, origin: d.url, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, body: await r.json() };
}

async function written(d: Deployment, name: string): Promise<void> {
  assert.equal((await call(d, TOPIC, name, "subscribe", ["root", "session:00000000000000000000000001"])).error, null);
}

describe("repl-orphan (real workerd)", () => {
  let L: Deployment;
  let R: Deployment;
  before(async () => {
    L = await deployment("local", 1);
    R = await deployment("cf", 2);
  });
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  test("repl-orphan: a primary ships to an orphan before the replica's set attaches it: not deposed, converges once attached", async () => {
    const name = "topic:00000000000000000000000900:ship-first";
    await orphan(R, name);
    await written(L, name);
    assert.equal((await rpc(L, name, "attach", conf(name, [L, R]))).error, null);
    await sleep(1500);
    const l = await role(L, TOPIC, name);
    assert.equal(l.role, "primary", `the primary was not fenced by the orphan's epoch (${JSON.stringify(l)})`);
    const st = (await rpc(L, name, "state")).result;
    const peer = st.peers.find((p: { cp: string }) => p.cp === "cf");
    assert.equal(peer?.acked, null, "the orphan acked nothing");
    assert.equal(peer.last_error, 'ship: 409 {"error":"wrong_set","set":null}', "the stalled peer names why");
    assert.equal((await rpc(R, name, "attach", conf(name, [L, R]))).error, null);
    const t = await converged([L, R], TOPIC, name);
    assert.ok(t.seq > 0);
    assert.equal((await role(R, TOPIC, name)).role, "replica");
    assert.equal((await role(L, TOPIC, name)).role, "primary");
    const after = (await rpc(L, name, "state")).result.peers.find((p: { cp: string }) => p.cp === "cf");
    assert.equal(after.last_error, null, "a peer that caught up has no error");
  });

  test("repl-orphan: the replica's set attaches the orphan before the primary ships: converges", async () => {
    const name = "topic:00000000000000000000000901:attach-first";
    await orphan(R, name);
    assert.equal((await rpc(R, name, "attach", conf(name, [L, R]))).error, null);
    await written(L, name);
    assert.equal((await rpc(L, name, "attach", conf(name, [L, R]))).error, null);
    await converged([L, R], TOPIC, name);
    assert.equal((await role(R, TOPIC, name)).role, "replica");
    assert.equal((await role(L, TOPIC, name)).role, "primary");
  });

  test("repl-orphan: replicate to a deployment holding an orphan of a registered object: lag 0, nothing deposed", async () => {
    const L2 = await deployment("local", 1);
    const R2 = await deployment("cf", 2);
    try {
      const name = "topic:00000000000000000000000903:replicate";
      await orphan(R2, name);
      const claim = await fetch(`${L2.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: L2.url }, body: JSON.stringify({ code: L2.codes.device, kind: "device", name: "phone" }) });
      assert.equal(claim.status, 200);
      const cookie = claim.headers.get("set-cookie")!.split(";")[0]!;
      await written(L2, name);
      const reg = await call(L2, "UserDO", "user:default", "__sql", [[`INSERT INTO objects VALUES ('${name}', '${TOPIC}', '${new Date().toISOString()}') ON CONFLICT(name) DO NOTHING`], null, false]);
      assert.equal(reg.error, null);
      const r = await api(L2, cookie, "/api/replication/deployments", { url: R2.url, sync: null, client_request_id: "o1" });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      await converged([L2, R2], TOPIC, name, 40_000);
      const s = await until("status lag 0", async () => {
        const x = (await api(L2, cookie, "/api/replication")).body;
        return x.deployments?.length > 1 && x.deployments.every((d: { lag_entries: number }) => d.lag_entries === 0) ? x : null;
      }, 40_000);
      assert.equal(s.deployments.find((d: { cp: { cp: string } }) => d.cp.cp === "cf").last_error, null);
      const objs = (await api(L2, cookie, "/api/replication/objects")).body as { name: string; role: string }[];
      assert.deepEqual(objs.filter((o) => o.role !== "primary").map((o) => `${o.name} ${o.role}`), [], "every object still primary on local");
    } finally {
      for (const d of [L2, R2]) await d.stop();
    }
  });

  /** The set attaches `name` on L (primary) and R: L takes a write, R follows it. */
  async function leadsOnceAttached(name: string): Promise<void> {
    for (const d of [L, R]) assert.equal((await rpc(d, name, "attach", conf(name, [L, R]))).error, null);
    assert.equal((await call(L, TOPIC, name, "subscribe", ["root", "session:00000000000000000000000002"])).error, null, "L takes a write");
    assert.ok((await converged([L, R], TOPIC, name)).seq > 0, "the write replicates");
    assert.deepEqual([(await role(L, TOPIC, name)).role, (await role(R, TOPIC, name)).role], ["primary", "replica"], "L leads and R follows");
  }

  test("repl-orphan: an orphan replica's pull does not depose an unattached primary", async () => {
    const name = "topic:00000000000000000000000904:pull-depose";
    await written(L, name);
    const schema = (await rpc(L, name, "schema")).result;
    const r = await repl(L, TOPIC, name, "pull", { set: OTHER_SET, from: "cf", schema, seen: OLD_EPOCH, after: GENESIS, max_bytes: 1 << 20 });
    assert.deepEqual([r.status, r.body.error], [409, "wrong_set"], JSON.stringify(r.body));
    assert.equal((await role(L, TOPIC, name)).role, "primary", "still primary after the orphan's pull");
    await leadsOnceAttached(name);
  });

  test("repl-orphan: an earlier set's ship at a newer epoch does not depose an unattached primary", async () => {
    const name = "topic:00000000000000000000000905:ship-depose";
    await written(L, name);
    const schema = (await rpc(L, name, "schema")).result;
    const r = await repl(L, TOPIC, name, "ship", { set: OTHER_SET, from: "cf", schema, epoch: OLD_EPOCH, prev: GENESIS, entries: [], head: GENESIS });
    assert.deepEqual([r.status, r.body.error], [409, "wrong_set"], JSON.stringify(r.body));
    assert.equal((await role(L, TOPIC, name)).role, "primary", `still primary after the ship (${JSON.stringify(r.body)})`);
    await leadsOnceAttached(name);
  });

  test("repl-orphan: the set's primary holding an orphan of an object it never wrote leads once attached", async () => {
    const name = "topic:00000000000000000000000906:primary-orphan";
    await orphan(L, name);
    await leadsOnceAttached(name);
  });

  test("repl-orphan: a stale primary of the set is deposed by the set's replica in favour of the set's primary", async () => {
    const C = await deployment("celld", 3);
    try {
      const name = "topic:00000000000000000000000907:stale-fence";
      await written(L, name);
      // L's set leaves C out until the end, so only R can fence it, and it stays deposed with no leader to copy.
      assert.equal((await rpc(L, name, "attach", conf(name, [L, R], { userEpoch: 33 }))).error, null);
      assert.equal((await rpc(R, name, "attach", conf(name, [L, R, C], { userEpoch: 33 }))).error, null);
      await converged([L, R], TOPIC, name);
      assert.deepEqual(await role(R, TOPIC, name).then((v) => [v.role, v.epoch, v.primary]), ["replica", 33, "local"], "R follows L at 33");
      await written(C, name);
      assert.equal((await rpc(C, name, "attach", conf(name, [C, R]))).error, null);
      const c = await until("C deposed by R", async () => {
        const v = await role(C, TOPIC, name);
        return v.role === "deposed" ? v : null;
      });
      assert.equal(c.primary, "local", "deposed in favour of the set's primary");
      const st = (await rpc(C, name, "state")).result.peers.find((p: { cp: string }) => p.cp === "cf");
      assert.equal(st.last_error, "ship: stale_epoch, cf saw epoch 33 from local");
      assert.deepEqual([(await role(L, TOPIC, name)).role, (await role(R, TOPIC, name)).role], ["primary", "replica"]);
      // Once the set's primary reaches it, it copies that log and follows.
      assert.equal((await rpc(L, name, "attach", conf(name, [L, R, C], { userEpoch: 33 }))).error, null);
      await converged([L, C], TOPIC, name);
      assert.deepEqual(await role(C, TOPIC, name).then((v) => [v.role, v.epoch, v.primary]), ["replica", 33, "local"], "C follows L at 33");
    } finally {
      await C.stop();
    }
  });

  test("repl-orphan: a replica whose UserDO names a lower epoch than the primary's converges and keeps its log", async () => {
    const name = "topic:00000000000000000000000908:ahead";
    await written(L, name);
    assert.equal((await rpc(L, name, "attach", conf(name, [L, R], { userEpoch: 33 }))).error, null);
    // R's own UserDO still names epoch 17.
    assert.equal((await rpc(R, name, "attach", conf(name, [L, R], { userEpoch: 17 }))).error, null);
    const first = await converged([L, R], TOPIC, name);
    assert.equal((await rpc(R, name, "attach", conf(name, [L, R], { userEpoch: 17 }))).error, null);
    assert.equal((await role(R, TOPIC, name)).tip.sha, first.sha, "attached again at 17, R keeps its log");
    assert.equal((await call(L, TOPIC, name, "subscribe", ["root", "session:00000000000000000000000003"])).error, null);
    const t = await converged([L, R], TOPIC, name);
    assert.ok(t.seq > first.seq);
    assert.deepEqual([(await role(L, TOPIC, name)).role, (await role(R, TOPIC, name)).role], ["primary", "replica"], "L leads, R follows");
    assert.deepEqual((await digests(R, TOPIC, name)).tables, (await digests(L, TOPIC, name)).tables, "R holds every row L holds");
  });

  test("repl-orphan: an attached replica that saw a newer epoch still fences an older primary", async () => {
    const name = "topic:00000000000000000000000902:fence";
    await written(L, name);
    for (const d of [L, R]) assert.equal((await rpc(d, name, "attach", conf(name, [L, R]))).error, null);
    await converged([L, R], TOPIC, name);
    const schema = (await rpc(R, name, "schema")).result;
    const tip = (await role(R, TOPIC, name)).tip;
    const stale = await repl(R, TOPIC, name, "ship", { set: TEST_SET, from: "celld", schema, epoch: 3, prev: tip, entries: [], head: tip });
    assert.equal(stale.body.reason, "stale_epoch", JSON.stringify(stale.body));
    await until("R still a replica of local", async () => (await role(R, TOPIC, name)).role === "replica");
  });
});
