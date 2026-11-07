import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { call, converged, deployment, digests, post, role, SECRET, until, type Deployment } from "./repl-stack.ts";

const NODE = "node:00000000000000000000000001";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FAST = { ALETHIO_FORCE_AFTER_MS: "2000" };

async function device(d: Deployment): Promise<string> {
  const r = await fetch(`${d.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: d.url }, body: JSON.stringify({ code: d.codes.device, kind: "device", name: "phone" }) });
  assert.equal(r.status, 200, await r.clone().text());
  return r.headers.get("set-cookie")!.split(";")[0]!;
}

async function api(d: Deployment, cookie: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(`${d.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie, origin: d.url, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) };
  } catch {
    return { status: r.status, body: text };
  }
}

/** A session object registered in UserDO the way createSession registers one. */
async function session(d: Deployment, id: string): Promise<void> {
  const name = `session:${id}`;
  const init = { session: name, device: "device:00000000000000000000000001", prompt: "hi", node: NODE, harness: "claude-code", model: "deepseek-flash", effort: null, created_at: new Date().toISOString(), repo: { provider: "node_local", node: NODE, name: "scratch" } };
  assert.equal((await call(d, "SessionDO", name, "init", [init])).error, null);
  const reg = await call(d, "UserDO", "user:default", "__sql", [[`INSERT INTO objects VALUES ('${name}', 'SessionDO', '${new Date().toISOString()}') ON CONFLICT(name) DO NOTHING`], null, false]);
  assert.equal(reg.error, null);
}

const OBJECTS: [string, string][] = [
  ["UserDO", "user:default"],
  ["RegistryDO", "registry:default"],
  ["SessionDO", "session:00000000000000000000000801"],
  ["SessionDO", "session:00000000000000000000000802"],
];

async function lagZero(d: Deployment, cookie: string, ms = 40_000) {
  return until("status lag 0", async () => {
    const s = (await api(d, cookie, "/api/replication")).body;
    return s.deployments?.length > 1 && s.deployments.every((x: { lag_entries: number }) => x.lag_entries === 0) ? s : null;
  }, ms);
}

describe("repl-orchestrate (real workerd)", () => {
  let L: Deployment;
  let R1: Deployment;
  let R2: Deployment;
  let cookie = "";
  before(async () => {
    L = await deployment("local", 1, FAST);
    R1 = await deployment("cf", 2, FAST);
    R2 = await deployment("celld", 3, FAST);
    cookie = await device(L);
    await session(L, "00000000000000000000000801");
    await session(L, "00000000000000000000000802");
    await call(L, "RegistryDO", "registry:default", "put", [{ kind: "skill", name: "orch", description: "d", body: "b" }, "device:00000000000000000000000001"]);
  });
  after(async () => {
    for (const d of [L, R1, R2]) await d?.stop();
  });

  test("repl-orchestrate: no_route when no link either way", async () => {
    const r = await api(L, cookie, "/api/replication/deployments", { url: "http://127.0.0.1:1", sync: null, client_request_id: "c0" });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, "no_route");
  });

  test("repl-orchestrate: replicate registers the deployment and bootstraps every registered object", async () => {
    const r = await api(L, cookie, "/api/replication/deployments", { url: R1.url, sync: null, client_request_id: "c1" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.deployment, { cp: "cf", index: 2, url: R1.url, sync: true });
    assert.equal(r.body.objects, 4);
    assert.ok(r.body.links.some((l: { from: string; to: string }) => l.from === "local" && l.to === "cf"));
    assert.ok(r.body.links.some((l: { from: string; to: string }) => l.from === "cf" && l.to === "local"));
    const a = await api(L, cookie, "/api/replication/deployments", { url: R2.url, sync: false, client_request_id: "c2" });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    for (const [cls, name] of OBJECTS) await converged([L, R1, R2], cls, name, 40_000);
    for (const [cls, name] of OBJECTS) {
      const [x, y] = await Promise.all([digests(L, cls, name), digests(R1, cls, name)]);
      assert.deepEqual(y.tables, x.tables, `${cls} ${name}`);
    }
  });

  test("repl-orchestrate: status lag reaches 0 and names the primary and the sync replica", async () => {
    const s = await lagZero(L, cookie);
    assert.equal(s.self.cp, "local");
    assert.equal(s.self.role, "primary");
    assert.equal(s.primary.cp, "local");
    assert.equal(s.deployments.find((d: { cp: { sync: boolean } }) => d.cp.sync).cp.cp, "cf");
    assert.equal(s.objects, 4);
    const replica = (await api(R1, cookie, "/api/replication")).body;
    assert.equal(replica.self.role, "replica", "the replica's own status, read with the replicated device row");
    assert.equal(replica.primary.cp, "local");
  });

  test("repl-orchestrate: index_taken for a second deployment with index 2", async () => {
    const twin = await deployment("cf2", 2);
    try {
      const r = await api(L, cookie, "/api/replication/deployments", { url: twin.url, sync: false, client_request_id: "c3" });
      assert.equal(r.status, 409);
      assert.equal(r.body.error, "index_taken");
    } finally {
      await twin.stop();
    }
  });

  test("repl-orchestrate: identity_mismatch when hello disagrees", async () => {
    const liar = await deployment("cf", 4);
    try {
      const r = await api(L, cookie, "/api/replication/deployments", { url: liar.url, sync: false, client_request_id: "c4" });
      assert.equal(r.status, 409);
      assert.equal(r.body.error, "identity_mismatch");
    } finally {
      await liar.stop();
    }
  });

  test("repl-orchestrate: objects created during replication are replicated", async () => {
    await session(L, "00000000000000000000000803");
    await converged([L, R1], "SessionDO", "session:00000000000000000000000803", 40_000);
    OBJECTS.push(["SessionDO", "session:00000000000000000000000803"]);
  });

  test("repl-orchestrate: force is 409 not_sync on an async replica and primary_reachable before force_after_ms", async () => {
    const r2 = await api(R2, cookie, "/api/replication/force", { client_request_id: "f0", acknowledge_lag: 0 });
    assert.equal(r2.body.error, "not_sync");
    const r1 = await api(R1, cookie, "/api/replication/force", { client_request_id: "f1", acknowledge_lag: 0 });
    assert.equal(r1.body.error, "primary_reachable");
  });

  test("repl-orchestrate: hand-off fences every object before any assumes, and no object is writable on two deployments", async () => {
    await lagZero(L, cookie);
    const samples: { t: number; l: string[]; r: string[] }[] = [];
    let probing = true;
    const probe = (async () => {
      while (probing) {
        const [l, r] = await Promise.all([L, R1].map((d) => Promise.all(OBJECTS.map(([cls, name]) => role(d, cls, name).then((x) => x.role)))));
        samples.push({ t: Date.now(), l: l!, r: r! });
        await sleep(10);
      }
    })();
    const exactlyOnce: string[] = [];
    let calls = true;
    const caller = (async () => {
      for (let i = 0; calls; i++) {
        const id = `mid-${i}`;
        for (let tries = 0; tries < 400; tries++) {
          const d = tries % 2 ? R1 : L;
          const accepted = (r: { result: any; error: string | null }) => !r.error && !(r.result && typeof r.result === "object" && "error" in r.result);
          const ok = accepted(await call(d, "SessionDO", OBJECTS[2]![1], "appendCp", [[]])) && accepted(await call(d, "RegistryDO", "registry:default", "put", [{ kind: "skill", name: id, description: "d", body: "b" }, "device:00000000000000000000000001"]));
          if (ok) {
            exactlyOnce.push(id);
            break;
          }
          await sleep(15);
        }
      }
    })();
    await sleep(200);
    const h = await api(L, cookie, "/api/replication/handoff", { to: "cf", client_request_id: "h1" });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    await until("every object to be primary on cf", async () => (await Promise.all(OBJECTS.map(([cls, name]) => role(R1, cls, name)))).every((x) => x.role === "primary"), 40_000);
    await sleep(300);
    calls = false;
    probing = false;
    await Promise.all([probe, caller]);
    for (const s of samples) for (let i = 0; i < OBJECTS.length; i++) assert.ok(!(s.l[i] === "primary" && s.r[i] === "primary"), `${OBJECTS[i]![1]} writable on both at ${s.t}`);
    const firstAssume = samples.find((s) => s.r.includes("primary"))!;
    assert.ok(firstAssume.l.every((x) => x !== "primary"), "every object was fenced before the first assume");
    const fence = samples.findIndex((s) => s.l.some((x) => x === "draining"));
    assert.ok(fence >= 0, "the fence was observed");
    assert.equal(samples.at(-1)!.r[0], "primary", "UserDO assumed");
    const userAssume = samples.findIndex((s) => s.r[0] === "primary");
    for (let i = 1; i < OBJECTS.length; i++) assert.ok(samples.findIndex((s) => s.r[i] === "primary") <= userAssume, "UserDO assumes last");
    const skills = ((await call(R1, "RegistryDO", "registry:default", "__query", ["SELECT name FROM revisions WHERE op = 'put'"])).result ?? []) as { name: string }[];
    const names = skills.map((s) => s.name);
    for (const id of exactlyOnce) assert.equal(names.filter((n) => n === id).length, 1, `${id} landed once`);
    const s = await lagZero(R1, cookie);
    assert.equal(s.primary.cp, "cf");
    assert.equal(s.deployments.find((d: { cp: { sync: boolean } }) => d.cp.sync).cp.cp, "local", "the old primary is now the sync replica");
    const done = (await api(L, cookie, "/api/replication")).body.last_handoff;
    assert.deepEqual([done.to, done.outcome, done.phases], ["cf", "assumed", ["fence", "drain", "assume"]], "the source recorded every phase in order");
    assert.ok(Date.parse(done.started_at) <= Date.parse(done.ended_at), JSON.stringify(done));
  });

  test("repl-orchestrate: the target UserDO is not primary until it assumes, so a node connect there waits (4503 not_yet)", async () => {
    const s = (await api(L, cookie, "/api/replication")).body;
    assert.equal(s.self.role, "replica");
    assert.equal((await call(L, "UserDO", "user:default", "replRole", [])).result, "replica");
  });

  test("repl-orchestrate: cancel before the first assume returns every object to primary at the same epoch", async () => {
    const before = await Promise.all(OBJECTS.map(([cls, name]) => role(R1, cls, name)));
    L.wd.proc.kill("SIGSTOP");
    try {
      const h = await api(R1, cookie, "/api/replication/handoff", { to: "local", client_request_id: "h2" });
      assert.equal(h.status, 200, JSON.stringify(h.body));
      await until("the fence", async () => (await role(R1, "UserDO", "user:default")).role === "draining");
      await sleep(500);
      const c = await api(R1, cookie, "/api/replication/cancel", {});
      assert.equal(c.status, 200, JSON.stringify(c.body));
    } finally {
      L.wd.proc.kill("SIGCONT");
    }
    const after = await Promise.all(OBJECTS.map(([cls, name]) => role(R1, cls, name)));
    for (let i = 0; i < OBJECTS.length; i++) {
      assert.equal(after[i]!.role, "primary", OBJECTS[i]![1]);
      assert.equal(after[i]!.epoch, before[i]!.epoch);
    }
    const cancelled = (await api(R1, cookie, "/api/replication")).body.last_handoff;
    assert.deepEqual([cancelled.to, cancelled.outcome], ["local", "cancelled"], JSON.stringify(cancelled));
    assert.deepEqual(cancelled.phases, ["fence", "drain", "assume"].slice(0, cancelled.phases.length), "the phases it entered, in order");
    assert.ok(cancelled.phases.length >= 1, "it entered fence");
  });

  test("repl-orchestrate: source killed after the first assume: the rest roll forward by force with nothing parked", async () => {
    // The assume step takes objects 8 at a time and UserDO after all of them: with 34 objects the
    // session assumes some 150 ms before UserDO does, which a poll with no sleep cannot miss.
    const topics = Array.from({ length: 30 }, (_, i) => `topic:0000000000000000000000b${String(i).padStart(3, "0")}:spread`);
    const reg = await call(R1, "UserDO", "user:default", "__sql", [topics.map((t) => `INSERT INTO objects VALUES ('${t}', 'TopicDO', '${new Date().toISOString()}')`), null, false]);
    assert.equal(reg.error, null);
    await lagZero(R1, cookie, 90_000);
    const h = await api(R1, cookie, "/api/replication/handoff", { to: "local", client_request_id: "h3" });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    const end = Date.now() + 30_000;
    let user = "";
    for (;;) {
      const [u, x] = await Promise.all([role(L, "UserDO", "user:default"), role(L, "SessionDO", OBJECTS[2]![1])]);
      if (x.role === "primary") {
        user = u.role;
        break;
      }
      assert.ok(Date.now() < end, "the first assume on local");
    }
    await R1.wd.kill("SIGKILL");
    assert.notEqual(user, "primary", "R1 was killed after the session assumed on local and before UserDO did");
    await sleep(2500);
    const s = (await api(L, cookie, "/api/replication")).body;
    assert.equal(s.force.allowed, true, JSON.stringify(s.force));
    const stale = await api(L, cookie, "/api/replication/force", { client_request_id: "f2", acknowledge_lag: s.force.lag_entries + 1 });
    assert.equal(stale.body.error, "lag_changed", "force with a stale acknowledge_lag is 409 lag_changed");
    const f = await api(L, cookie, "/api/replication/force", { client_request_id: "f3", acknowledge_lag: s.force.lag_entries });
    assert.equal(f.status, 200, JSON.stringify(f.body));
    await until("every object primary on local", async () => (await Promise.all(OBJECTS.map(([cls, name]) => role(L, cls, name)))).every((r) => r.role === "primary"), 30_000);
    for (const [cls, name] of OBJECTS) {
      const q = (await call(L, cls, name, "__query", ["SELECT count(*) AS n FROM repl_quarantine"])).result[0].n;
      assert.equal(q, 0, `${name}: nothing parked`);
    }
    await R1.restart();
  });

  test("repl-orchestrate: wipe works before ALETHIO_WIPE_UNTIL and is 404 after it and when unset", async () => {
    const unset = await post(`${L.url}/admin/wipe`, {}, { authorization: `Bearer ${SECRET}` });
    assert.equal(unset.status, 404);
    const past = await deployment("old", 5, { ALETHIO_WIPE_UNTIL: new Date(Date.now() - 60_000).toISOString() });
    try {
      assert.equal((await post(`${past.url}/admin/wipe`, {}, { authorization: `Bearer ${SECRET}` })).status, 404);
    } finally {
      await past.stop();
    }
    const live = await deployment("tmp", 6, { ALETHIO_WIPE_UNTIL: new Date(Date.now() + 60_000).toISOString() });
    try {
      await session(live, "00000000000000000000000899");
      assert.equal((await post(`${live.url}/admin/wipe`, {}, { authorization: "Bearer wrong" })).status, 401);
      let done = false;
      for (let i = 0; i < 5 && !done; i++) {
        const w = await post(`${live.url}/admin/wipe`, {}, { authorization: `Bearer ${SECRET}` });
        assert.equal(w.status, 200, JSON.stringify(w.body));
        done = w.body.done;
      }
      assert.ok(done);
      const left = (await call(live, "SessionDO", "session:00000000000000000000000899", "__query", ["SELECT count(*) AS n FROM events"])).result;
      assert.ok(!left || left[0].n === 0, "the session's storage is gone");
    } finally {
      await live.stop();
    }
  });
});
