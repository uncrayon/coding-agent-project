// A deployment reused for a new set can hold per-object state that an earlier set left after its
// wipe (an "orphan": unregistered, so the next wipe cannot find it). The earlier set's replica
// pulling a wiped object leaves it fresh with that set's epoch as `seen`; the new set's primary,
// at a lower epoch, must still replicate to it instead of being deposed by a primary nobody runs.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { call, conf, converged, deployment, repl, role, until, type Deployment } from "./repl-stack.ts";
import { freePort } from "./lib.ts";

const TOPIC = "TopicDO";
const GENESIS = { seq: 0, epoch: 0, sha: "0".repeat(64) };
const OLD_EPOCH = 66;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const rpc = (d: Deployment, name: string, op: string, body: unknown = {}) => call(d, TOPIC, name, "replRpc", [op, { name, body }]);

/** What the earlier set's replica sent after the wipe: a pull carrying the epoch it had seen. */
async function orphan(d: Deployment, name: string): Promise<void> {
  const schema = (await rpc(d, name, "schema")).result;
  const r = await repl(d, TOPIC, name, "pull", { from: "local", schema, seen: OLD_EPOCH, after: GENESIS, max_bytes: 1 << 20 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const v = await role(d, TOPIC, name);
  assert.equal(v.role, "fresh", "the pull left the wiped object fresh");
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
    L = await deployment(await freePort(), "local", 1);
    R = await deployment(await freePort(), "cf", 2);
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
    assert.ok(peer?.acked === null && typeof peer.last_error === "string" && peer.last_error.length > 0, `the stalled peer names why: ${JSON.stringify(st.peers)}`);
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
    const L2 = await deployment(await freePort(), "local", 1);
    const R2 = await deployment(await freePort(), "cf", 2);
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
    const r = await repl(L, TOPIC, name, "pull", { from: "cf", schema, seen: OLD_EPOCH, after: GENESIS, max_bytes: 1 << 20 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await role(L, TOPIC, name)).role, "primary", "still primary after the orphan's pull");
    await leadsOnceAttached(name);
  });

  test("repl-orphan: an earlier set's ship at a newer epoch does not depose an unattached primary", async () => {
    const name = "topic:00000000000000000000000905:ship-depose";
    await written(L, name);
    const schema = (await rpc(L, name, "schema")).result;
    const r = await repl(L, TOPIC, name, "ship", { from: "cf", schema, epoch: OLD_EPOCH, prev: GENESIS, entries: [], head: GENESIS });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await role(L, TOPIC, name)).role, "primary", `still primary after the ship (${JSON.stringify(r.body)})`);
    await leadsOnceAttached(name);
  });

  test("repl-orphan: the set's primary holding an orphan of an object it never wrote leads once attached", async () => {
    const name = "topic:00000000000000000000000906:primary-orphan";
    await orphan(L, name);
    await leadsOnceAttached(name);
  });

  test("repl-orphan: an attached replica that saw a newer epoch still fences an older primary", async () => {
    const name = "topic:00000000000000000000000902:fence";
    await written(L, name);
    for (const d of [L, R]) assert.equal((await rpc(d, name, "attach", conf(name, [L, R]))).error, null);
    await converged([L, R], TOPIC, name);
    const schema = (await rpc(R, name, "schema")).result;
    const tip = (await role(R, TOPIC, name)).tip;
    const stale = await repl(R, TOPIC, name, "ship", { from: "celld", schema, epoch: 3, prev: tip, entries: [], head: tip });
    assert.equal(stale.body.reason, "stale_epoch", JSON.stringify(stale.body));
    await until("R still a replica of local", async () => (await role(R, TOPIC, name)).role === "replica");
  });
});
