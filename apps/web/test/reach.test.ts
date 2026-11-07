import assert from "node:assert/strict";
import { test } from "node:test";
import type { Failure, Result } from "../src/api.ts";
import { reachOf, settle } from "../src/reach.ts";

type Me = Result<{ scope: "full" }>;
const paired: Me = { ok: true, value: { scope: "full" } };
const lost = (status: number, failure: Failure): Me => ({ ok: false, status, failure });
const network = lost(0, { error: "network" });
const notJson = lost(503, { error: "malformed", status: 503 });

/** A control plane that answers `replies` in order, then the last one forever; counts the calls and the waits. */
function plane(...replies: Me[]) {
  const seen = { calls: 0, waits: [] as number[] };
  const me = async () => replies[Math.min(seen.calls++, replies.length - 1)]!;
  const wait = async (ms: number) => void seen.waits.push(ms);
  return { me, wait, seen };
}

test("reach: a lost reply, a 503 that is not JSON and a 502 are asked again until the control plane answers", async () => {
  const p = plane(network, notJson, lost(502, { error: "malformed", status: 502 }), paired);
  const r = await settle(p.me, p.wait);
  assert.equal(reachOf(r), "paired");
  assert.equal(p.seen.calls, 4);
  assert.deepEqual(p.seen.waits, [500, 1000, 2000]);
});

test("reach: unauthorized is unpaired at once, and an error the control plane meant is not asked again", async () => {
  const u = plane(lost(401, { error: "unauthorized" }));
  assert.equal(reachOf(await settle(u.me, u.wait)), "unpaired");
  assert.equal(u.seen.calls, 1);
  const f = plane(lost(403, { error: "forbidden" }), paired);
  assert.equal(reachOf(await settle(f.me, f.wait)), "offline");
  assert.equal(f.seen.calls, 1);
});

test("reach: a control plane that never answers is offline after five tries over 7.5 s", async () => {
  const p = plane(network);
  assert.equal(reachOf(await settle(p.me, p.wait)), "offline");
  assert.equal(p.seen.calls, 5);
  assert.equal(p.seen.waits.reduce((a, b) => a + b, 0), 7500);
});

test("reach: a check after the control plane comes back is paired", async () => {
  const p = plane(network, network, network, network, network, paired);
  assert.equal(reachOf(await settle(p.me, p.wait)), "offline");
  assert.equal(reachOf(await settle(p.me, p.wait)), "paired");
  assert.equal(p.seen.calls, 6);
});
