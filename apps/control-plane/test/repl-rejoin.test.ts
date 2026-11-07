// A wiped member of the set (docs/M4-PLAN.md §1.2 addendum, rule 5) holds nothing, whatever the
// primary last heard from it. Replicated to again, it must end up holding every object, including
// one that never changes again; status must count it behind until it does; and a hand-off to it
// must either wait for it or be cancelled, never leave no deployment leading.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { call, converged, deployment, digests, post, role, SECRET, until, type Deployment } from "./repl-stack.ts";

const NODE = "node:00000000000000000000000001";
const SESSION = "session:00000000000000000000000901";
const OBJECTS: [string, string][] = [
  ["UserDO", "user:default"],
  ["RegistryDO", "registry:default"],
  ["SessionDO", SESSION],
];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  return { status: r.status, body: await r.json() };
}

/** A session object registered in UserDO the way createSession registers one. */
async function session(d: Deployment, name: string): Promise<void> {
  const init = { session: name, device: "device:00000000000000000000000001", prompt: "hi", node: NODE, harness: "claude-code", model: "deepseek-flash", effort: null, created_at: new Date().toISOString(), repo: { provider: "node_local", node: NODE, name: "scratch" } };
  assert.equal((await call(d, "SessionDO", name, "init", [init])).error, null);
  const reg = await call(d, "UserDO", "user:default", "__sql", [[`INSERT INTO objects VALUES ('${name}', 'SessionDO', '${new Date().toISOString()}') ON CONFLICT(name) DO NOTHING`], null, false]);
  assert.equal(reg.error, null);
}

async function wipe(d: Deployment): Promise<void> {
  for (let i = 0; i < 5; i++) {
    const w = await post(`${d.url}/admin/wipe`, {}, { authorization: `Bearer ${SECRET}` });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    if (w.body.done) break;
  }
  // The wiped instances abort 2 s after the wipe; the next request finds them empty.
  await sleep(2500);
  assert.equal((await role(d, "SessionDO", SESSION)).tip.seq, 0, `${d.cp} holds nothing of the session`);
}

const member = (s: any, cp: string) => s.deployments.find((x: { cp: { cp: string } }) => x.cp.cp === cp) as { lag_entries: number; lagging_objects: number };

/** The objects R does not hold at L's tip, following L. */
async function missing(L: Deployment, R: Deployment): Promise<string[]> {
  const out: string[] = [];
  for (const [cls, name] of OBJECTS) {
    const [l, r] = await Promise.all([role(L, cls, name), role(R, cls, name)]);
    if (r.role !== "replica" || r.tip.sha !== l.tip.sha) out.push(`${name}: ${R.cp} ${r.role}@${r.tip.seq}, ${L.cp} ${l.role}@${l.tip.seq}`);
  }
  return out;
}

const userSet = async (d: Deployment) => (await call(d, "UserDO", "user:default", "replRpc", ["set", { name: "user:default", body: {} }])).result as string | null;

/** Waits for the hand-off in progress on `d` to end; returns how it ended. */
async function handoffEnded(d: Deployment, cookie: string, ms: number): Promise<{ outcome: string; phases: string[] }> {
  let last: unknown = null;
  try {
    return await until("the hand-off to end", async () => {
      const s = (await api(d, cookie, "/api/replication")).body;
      last = { handoff: s.handoff, last: s.last_handoff };
      return s.handoff === null && s.last_handoff ? s.last_handoff : null;
    }, ms);
  } catch (e) {
    const roles = await Promise.all(OBJECTS.map(async ([cls, name]) => `${name} local:${(await role(d, cls, name)).role}`));
    throw new Error(`${(e as Error).message}: ${JSON.stringify(last)} ${roles.join(" ")}`);
  }
}

/** Each object has exactly one deployment that leads it. */
async function oneLeader(ds: Deployment[]): Promise<Map<string, string>> {
  const leaders = new Map<string, string>();
  for (const [cls, name] of OBJECTS) {
    const roles = await Promise.all(ds.map((d) => role(d, cls, name)));
    const leading = ds.filter((_, i) => roles[i]!.role === "primary");
    assert.equal(leading.length, 1, `${name} is led by exactly one deployment (${roles.map((r, i) => `${ds[i]!.cp}:${r.role}`).join(" ")})`);
    leaders.set(name, leading[0]!.cp);
  }
  return leaders;
}

describe("repl-rejoin (real workerd)", () => {
  let L: Deployment;
  let R: Deployment;
  let cookie = "";
  before(async () => {
    L = await deployment("local", 1);
    R = await deployment("cf", 2, { ALETHIO_WIPE_UNTIL: new Date(Date.now() + 3_600_000).toISOString() });
    cookie = await device(L);
    await session(L, SESSION);
    const r = await api(L, cookie, "/api/replication/deployments", { url: R.url, sync: null, client_request_id: "j1" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    for (const [cls, name] of OBJECTS) await converged([L, R], cls, name, 40_000);
    await until("status lag 0", async () => {
      const s = (await api(L, cookie, "/api/replication")).body;
      return s.deployments?.length === 2 && member(s, "cf").lag_entries === 0;
    }, 40_000);
  });
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  test("repl-rejoin: a wiped member replicated to again holds every object, and status counts it behind until it does", async () => {
    await wipe(R);
    const r = await api(L, cookie, "/api/replication/deployments", { url: R.url, sync: null, client_request_id: "j2" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    let behind = "";
    try {
      await until("R to hold every object", async () => {
        const s = (await api(L, cookie, "/api/replication")).body;
        const m = member(s, "cf");
        const lacks = await missing(L, R);
        // Read after status, so R lacked at least these then: status must count each of them.
        assert.ok(m.lagging_objects >= lacks.length && m.lag_entries >= lacks.length, `status says cf lags ${m.lag_entries} entries in ${m.lagging_objects} objects, but R lacks ${lacks.join("; ")}`);
        behind = lacks.join("; ");
        return lacks.length === 0;
      }, 40_000);
    } catch (e) {
      throw new Error(`${(e as Error).message} (${behind})`);
    }
    const [l, v] = await Promise.all([digests(L, "SessionDO", SESSION), digests(R, "SessionDO", SESSION)]);
    assert.deepEqual(v.tables, l.tables, "R holds the session's rows");
    assert.ok(v.tables.some((t) => t.rows > 0), "and they are not empty");
    await until("status lag 0 once R holds everything", async () => member((await api(L, cookie, "/api/replication")).body, "cf").lag_entries === 0, 20_000);
  });

  test("repl-rejoin: a hand-off to a wiped member nobody replicated to again is cancelled, and L leads again", async () => {
    assert.deepEqual(await missing(L, R), [], "R held every object before the wipe");
    await wipe(R);
    const before = await Promise.all(OBJECTS.map(([cls, name]) => role(L, cls, name)));
    const h = await api(L, cookie, "/api/replication/handoff", { to: "cf", client_request_id: "h1" });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    const done = await handoffEnded(L, cookie, 50_000);
    assert.equal(done.outcome, "cancelled", JSON.stringify(done));
    assert.ok(!done.phases.includes("assume"), `R never held L's tip, so no object was asked to assume (${done.phases})`);
    assert.equal(await userSet(R), null, "R is in no set, so L's is led by L alone");
    const now = await Promise.all(OBJECTS.map(([cls, name]) => role(L, cls, name)));
    for (let i = 0; i < OBJECTS.length; i++) assert.deepEqual([now[i]!.role, now[i]!.epoch], ["primary", before[i]!.epoch], `${OBJECTS[i]![1]} led by L at the same epoch`);
  });

  test("repl-rejoin: a hand-off right after replicating to a wiped member waits for it, then completes", async () => {
    assert.equal((await role(R, "SessionDO", SESSION)).tip.seq, 0, "R is still wiped");
    const r = await api(L, cookie, "/api/replication/deployments", { url: R.url, sync: null, client_request_id: "j3" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const h = await api(L, cookie, "/api/replication/handoff", { to: "cf", client_request_id: "h2" });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    const done = await handoffEnded(L, cookie, 50_000);
    const leaders = await oneLeader([L, R]);
    assert.equal(done.outcome, "assumed", `R caught up within the hand-off's 30 s (${JSON.stringify(done)})`);
    for (const [, name] of OBJECTS) assert.equal(leaders.get(name), "cf", `${name} is led by R`);
    await converged([L, R], "SessionDO", SESSION);
    const [l, v] = await Promise.all([digests(L, "SessionDO", SESSION), digests(R, "SessionDO", SESSION)]);
    assert.deepEqual(
      v.tables.filter((t) => t.table !== "epochs"),
      l.tables.filter((t) => t.table !== "epochs"),
      "R leads with the session's rows",
    );
  });
});
