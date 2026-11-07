import assert from "node:assert/strict";
import { test } from "node:test";
import { budgetVerdict, measure } from "./e2e/cf-rows.mjs";

test("a run over the budget fails on the measured rows, whatever the log-based estimate said", () => {
  assert.equal(budgetVerdict({ rows: 26_654, settled: true }, 25_000), "fail");
  assert.equal(budgetVerdict({ rows: 26_654, settled: false }, 25_000), "fail");
  assert.equal(budgetVerdict({ rows: 26_654, settled: true }, 33_000), "ok");
});

test("an unsettled count under the budget is not a pass", () => {
  assert.equal(budgetVerdict({ rows: 900, settled: false }, 33_000), "inconclusive");
});

test("measure polls until the wipe's minute is reported and the total holds", async () => {
  const replies = [
    { rows: 100, last: "2026-11-07T02:00:00Z" },
    { rows: 300, last: "2026-11-07T02:01:00Z" },
    { rows: 300, last: "2026-11-07T02:01:00Z" },
  ];
  let calls = 0;
  const m = await measure({ since: "2026-11-07T01:48:11Z", until: "2026-11-07T02:02:23Z", lastWrite: "2026-11-07T02:01:30Z", everyMs: 1, settleMs: 5_000, query: async () => replies[Math.min(calls++, replies.length - 1)] });
  assert.deepEqual([m.rows, m.settled, calls], [300, true, 3]);
});

test("measure gives up unsettled at its bound", async () => {
  let n = 0;
  const m = await measure({ since: "2026-11-07T01:48:11Z", until: "2026-11-07T02:02:23Z", everyMs: 1, settleMs: 30, query: async () => ({ rows: ++n, last: "2026-11-07T02:02:00Z" }) });
  assert.equal(m.settled, false);
  assert.ok(m.rows > 1);
});
