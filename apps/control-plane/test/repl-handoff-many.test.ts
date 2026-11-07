import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { api, deployment, device, lagZero, role, session, until, type Deployment } from "./repl-stack.ts";

// More objects than one step's CALLS_PER_STEP (40), so every phase needs several alarms.
const SESSIONS = Array.from({ length: 45 }, (_, i) => `session:${String(900 + i).padStart(26, "0")}`);

async function roles(d: Deployment): Promise<string[]> {
  return Promise.all(["user:default", ...SESSIONS].map((n) => role(d, n === "user:default" ? "UserDO" : "SessionDO", n).then((x) => x.role)));
}

describe("repl-handoff-many (real workerd)", () => {
  let L: Deployment;
  let R: Deployment;
  let cookie = "";
  before(async () => {
    L = await deployment("local", 1, { ALETHIO_FORCE_AFTER_MS: "2000" });
    R = await deployment("cf", 2, { ALETHIO_FORCE_AFTER_MS: "2000" });
    cookie = await device(L);
    for (const name of SESSIONS) await session(L, name.slice("session:".length));
    const r = await api(L, cookie, "/api/replication/deployments", { url: R.url, sync: null, client_request_id: "m1" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.objects, SESSIONS.length + 2);
    await lagZero(L, cookie, 60_000);
  });
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  test("repl-handoff-many: a hand-off of 47 objects passes every phase and every object moves", async () => {
    const h = await api(L, cookie, "/api/replication/handoff", { to: "cf", client_request_id: "h1" });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    const done = await until("the hand-off to end", async () => (await api(L, cookie, "/api/replication")).body.last_handoff, 60_000);
    assert.deepEqual([done.outcome, done.phases, done.cancel], ["assumed", ["fence", "drain", "assume"], null], JSON.stringify(done));
    assert.deepEqual(await roles(R), ["primary", ...SESSIONS.map(() => "primary")]);
    await until("every object a replica on local", async () => (await roles(L)).every((r) => r === "replica"), 20_000);
  });

  test("repl-handoff-many: a cancel returns all 47 objects to primary, and last_handoff says what the drain waited for", async () => {
    await lagZero(R, cookie, 60_000);
    // With the target gone no object can drain, so the hand-off waits in drain until the cancel.
    await L.wd.kill("SIGKILL");
    const h = await api(R, cookie, "/api/replication/handoff", { to: "local", client_request_id: "h2" });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    await until("every object fenced", async () => (await roles(R)).every((r) => r === "draining"), 20_000);
    // Every object the drain asked answers with its tip and nothing acked by the dead target.
    type Waiting = { name: string; last: string | null };
    const answered = (w: Waiting) => w.last !== null && /^tip \d+, local acked nothing/.test(w.last);
    const drain = await until("the drain to have asked its objects", async () => {
      const h = (await api(R, cookie, "/api/replication")).body.handoff;
      return h?.phase === "drain" && h.waiting.length === SESSIONS.length + 2 && h.waiting.filter(answered).length >= 39 ? h : null;
    }, 20_000);
    assert.ok(drain.waiting.every((w: Waiting) => w.last === null || answered(w)), JSON.stringify(drain.waiting.slice(0, 3)));
    // A step asks at most 39 objects; while those cannot pass, the next steps ask the others.
    const all = await until("the drain to have asked every object", async () => {
      const h = (await api(R, cookie, "/api/replication")).body.handoff;
      return h?.waiting.every(answered) ? h : null;
    }, 10_000).catch(async () => (await api(R, cookie, "/api/replication")).body.handoff);
    assert.deepEqual(all.waiting.filter((w: Waiting) => !answered(w)).map((w: Waiting) => w.name), [], "objects the drain never asked");
    assert.deepEqual(drain.waiting.map((w: Waiting) => w.name).sort(), ["registry:default", "user:default", ...SESSIONS].sort());
    assert.equal(drain.cancelling, false);
    const c = await api(R, cookie, "/api/replication/cancel", {});
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const ended = await until("the hand-off to end", async () => (await api(R, cookie, "/api/replication")).body.last_handoff?.to === "local" && (await api(R, cookie, "/api/replication")).body.last_handoff, 20_000);
    assert.equal(ended.outcome, "cancelled", JSON.stringify(ended));
    assert.equal(ended.cancel?.cause, "requested", JSON.stringify(ended.cancel));
    assert.equal(ended.cancel.phase, "drain");
    assert.deepEqual(ended.cancel.waiting.map((w: Waiting) => w.name).sort(), ["registry:default", "user:default", ...SESSIONS].sort());
    assert.ok(ended.cancel.waiting.some(answered), JSON.stringify(ended.cancel.waiting.slice(0, 3)));
    assert.deepEqual(await roles(R), ["primary", ...SESSIONS.map(() => "primary")]);
  });
});
