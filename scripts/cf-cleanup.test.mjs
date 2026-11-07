import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanupCf } from "./e2e/cf-cleanup.mjs";

class Quota extends Error {}
const base = { name: "alethio-dev", wipeUntil: "2026-11-07T04:03:00.000Z", isQuota: (e) => e instanceof Quota };

test("a wipe refused for the quota still closes the wipe binding, and says the data was kept", async () => {
  let redeployed = false;
  const r = await cleanupCf({ ...base, wipe: async () => { throw new Quota("Exceeded allowed rows written in Durable Objects free tier"); }, redeploy: async () => { redeployed = true; }, wipeStatus: async () => 404 });
  assert.equal(redeployed, true);
  assert.equal(r.data, "kept: the wipe failed (quota: Exceeded allowed rows written in Durable Objects free tier)");
  assert.equal(r.kept, "alethio-dev (no wipe binding)");
  assert.deepEqual(r.failures, []);
});

test("a failed redeploy leaves the binding open, and the KEPT words say until when and why", async () => {
  const r = await cleanupCf({ ...base, wipe: async () => 44, redeploy: async () => { throw new Error("wrangler deploy: 10000"); }, wipeStatus: async () => 404 });
  assert.equal(r.data, "deleted");
  assert.equal(r.kept, "alethio-dev (wipe binding ALETHIO_WIPE_UNTIL=2026-11-07T04:03:00.000Z still open: the redeploy without it failed: wrangler deploy: 10000)");
  assert.equal(r.failures.length, 1);
});

const noWait = async () => {};

test("a wipe endpoint still answering a minute after the redeploy is not reported as closed", async () => {
  const r = await cleanupCf({ ...base, wipe: async () => 44, redeploy: async () => {}, wipeStatus: async () => 200, sleep: noWait });
  assert.match(r.kept, /still open: \/admin\/wipe answered 200 60 s after the redeploy/);
  assert.equal(r.closed_after_ms, null);
});

test("the version before the redeploy answering for a few seconds is closed once it answers 404", async () => {
  const replies = [200, 200, 404];
  const r = await cleanupCf({ ...base, wipe: async () => 44, redeploy: async () => {}, wipeStatus: async () => replies.shift(), sleep: noWait });
  assert.equal(r.disabled, 404);
  assert.equal(r.closed_after_ms, 4000);
  assert.equal(r.kept, "alethio-dev (no wipe binding)");
});
