import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { api, deployment, device, lagZero, session, until, type Deployment } from "./repl-stack.ts";

// e2e-m4's sets hold 21 to 41 objects, under one step's CALLS_PER_STEP (40). A step runs every tick,
// so with a 2 s tick the hand-off's duration counts its steps: fence, drain and assume take one each.
const TICK_MS = 2000;
const SESSIONS = Array.from({ length: 24 }, (_, i) => `${String(700 + i).padStart(26, "0")}`);

describe("repl-handoff-steps (real workerd)", () => {
  let L: Deployment;
  let R: Deployment;
  let cookie = "";
  before(async () => {
    L = await deployment("local", 1, { ALETHIO_REPL_TICK_MS: String(TICK_MS) });
    R = await deployment("cf", 2, { ALETHIO_REPL_TICK_MS: String(TICK_MS) });
    cookie = await device(L);
    for (const id of SESSIONS) await session(L, id);
    const r = await api(L, cookie, "/api/replication/deployments", { url: R.url, sync: null, client_request_id: "s1" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.objects, SESSIONS.length + 2);
    await lagZero(L, cookie, 60_000);
  });
  after(async () => {
    for (const d of [L, R]) await d?.stop();
  });

  test("repl-handoff-steps: a hand-off of 26 objects takes one step each to fence, drain and assume", async () => {
    const h = await api(L, cookie, "/api/replication/handoff", { to: "cf", client_request_id: "h1" });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    const done = await until("the hand-off to end", async () => (await api(L, cookie, "/api/replication")).body.last_handoff, 60_000);
    assert.equal(done.outcome, "assumed", JSON.stringify(done));
    const ms = Date.parse(done.ended_at) - Date.parse(done.started_at);
    console.log(`OBSERVE handoff_ms: ${ms} (tick ${TICK_MS} ms)`);
    // Three steps end two ticks after the first; a fourth would end three ticks after it.
    assert.ok(ms < 2.5 * TICK_MS, `the hand-off took ${ms} ms, more than three steps of ${TICK_MS} ms`);
  });
});
