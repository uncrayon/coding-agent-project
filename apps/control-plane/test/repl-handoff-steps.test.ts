import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { api, deployment, device, lagZero, session, until, type Deployment } from "./repl-stack.ts";

// e2e-m4's sets hold 21 to 41 objects, under one step's CALLS_PER_STEP (40), so one step assumes
// all of them: status never shows an assume with part of the set through. A step runs every tick, a
// 2 s tick, so a status read every 50 ms sees each step's result.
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

  test("repl-handoff-steps: a hand-off of 26 objects assumes them all in one step", async () => {
    const h = await api(L, cookie, "/api/replication/handoff", { to: "cf", client_request_id: "h1" });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    const assuming = new Set<number>();
    const answered: string[] = [];
    const done = await until("the hand-off to end", async () => {
      const s = (await api(L, cookie, "/api/replication")).body;
      if (s.handoff?.phase === "assume") {
        assuming.add(s.handoff.remaining);
        for (const w of s.handoff.waiting) if (w.last !== null) answered.push(`${w.name}: ${w.last}`);
      }
      return s.last_handoff;
    }, 60_000);
    assert.equal(done.outcome, "assumed", JSON.stringify(done));
    console.log(`OBSERVE handoff_ms: ${Date.parse(done.ended_at) - Date.parse(done.started_at)} (tick ${TICK_MS} ms), remaining seen in assume: ${[...assuming]}`);
    assert.deepEqual([...assuming].filter((n) => n > 0 && n < SESSIONS.length + 1), [], "an assume step left part of the set behind");
    assert.deepEqual([...new Set(answered)], [], "an object or UserDO answered an assume with anything but having become a replica");
  });
});
