import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { budgetVerdict, byWindow, curlConfig, dailyRowCap, measure, rowsWritten, workersPlan } from "./e2e/cf-rows.mjs";

test("a run over the budget fails on the measured rows, whatever the log-based estimate said", () => {
  assert.equal(budgetVerdict({ rows: 26_654, settled: true }, 25_000), "fail");
  assert.equal(budgetVerdict({ rows: 26_654, settled: false }, 25_000), "fail");
  assert.equal(budgetVerdict({ rows: 26_654, settled: true }, 33_000), "ok");
});

test("a count still unsettled when the wait ends fails, even under the budget", () => {
  assert.equal(budgetVerdict({ rows: 900, settled: false }, 33_000), "fail");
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
  assert.deepEqual(m.changes.map(([, rows, last]) => [rows, last]), [[100, "2026-11-07T02:00:00Z"], [300, "2026-11-07T02:01:00Z"]], "each new total once");
});

test("measure gives up unsettled at its bound", async () => {
  let n = 0;
  const m = await measure({ since: "2026-11-07T01:48:11Z", until: "2026-11-07T02:02:23Z", everyMs: 1, settleMs: 30, query: async () => ({ rows: ++n, last: "2026-11-07T02:02:00Z" }) });
  assert.equal(m.settled, false);
  assert.ok(m.rows > 1);
});

const subs = (...plans) => async () => ({ success: true, result: plans.map(([id, state]) => ({ rate_plan: { id }, state })) });

test("the daily row cap applies on Workers Free only", async () => {
  const paid = await workersPlan({}, subs(["images_v2_stream_basic", "Paid"], ["workers_paid", "Paid"]));
  assert.deepEqual([paid.plan, dailyRowCap(paid.plan)], ["paid", null]);
  const free = await workersPlan({}, subs(["images_v2_stream_basic", "Paid"]));
  assert.deepEqual([free.plan, dailyRowCap(free.plan)], ["free", 100_000]);
  assert.equal((await workersPlan({}, subs(["workers_paid", "Cancelled"]))).plan, "free", "a cancelled subscription is free");
});

test("ALETHIO_CF_PLAN decides, and an unreadable plan keeps the free-tier guard", async () => {
  assert.equal((await workersPlan({ ALETHIO_CF_PLAN: "free" }, subs(["workers_paid", "Paid"]))).plan, "free");
  assert.equal((await workersPlan({ ALETHIO_CF_PLAN: "paid" }, async () => assert.fail("not asked"))).plan, "paid");
  const denied = await workersPlan({}, async () => ({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }));
  assert.equal(denied.plan, "free");
  assert.match(denied.source, /unreadable/);
  assert.equal((await workersPlan({}, async () => { throw new Error("curl: timeout"); })).plan, "free");
});

test("rows per scenario: each minute goes to the window holding its middle", () => {
  const windows = [
    { name: "m", since: "2026-11-07T02:00:10Z", until: "2026-11-07T02:02:40Z" },
    { name: "x", since: "2026-11-07T02:02:40Z", until: "2026-11-07T02:04:05Z" },
    { name: "x#2", since: "2026-11-07T02:05:00Z", until: "2026-11-07T02:06:00Z" },
  ];
  const minutes = { "2026-11-07T01:58:00Z": 7, "2026-11-07T02:00:00Z": 10, "2026-11-07T02:02:00Z": 20, "2026-11-07T02:03:00Z": 30, "2026-11-07T02:04:00Z": 1, "2026-11-07T02:05:00Z": 40, "2026-11-07T02:07:00Z": 5 };
  assert.deepEqual(byWindow(minutes, windows), { setup: 7, m: 30, x: 30, other: 1, "x#2": 40, z: 5 });
  assert.deepEqual(byWindow({ "2026-11-07T02:00:00Z": 3 }, []), { setup: 3 }, "a run that stopped in setup");
});

test("each rows query differs from the last, so analytics cannot answer it with an earlier result", async () => {
  const sent = [];
  const post = async (body) => {
    sent.push(body.query);
    const alias = body.query.match(/(rows\d+): durableObjectsPeriodicGroups/)[1];
    return { data: { viewer: { accounts: [{ [alias]: [{ dimensions: { datetimeMinute: "2026-11-07T07:47:00Z" }, sum: { rowsWritten: 3 } }, { dimensions: { datetimeMinute: "2026-11-07T07:46:00Z" }, sum: { rowsWritten: 4 } }] }] } } };
  };
  const args = { since: "2026-11-07T07:22:32Z", until: "2026-11-07T07:47:34Z", namespaces: ["ns"], post, accountTag: "acct" };
  const a = await rowsWritten(args);
  const b = await rowsWritten(args);
  assert.notEqual(sent[0], sent[1]);
  assert.notEqual(sent[0].match(/limit: (\d+)/)[1], sent[1].match(/limit: (\d+)/)[1], "the limit differs too, in case the cache keys on the SQL");
  assert.deepEqual([a.rows, a.last, b.rows], [7, "2026-11-07T07:47:00Z", 7]);
});

test("curl reads the token and the body from the stdin config, never argv; the proxy's placeholder sends no header", async () => {
  const seen = [];
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push([req.headers.authorization, body]);
      res.end("{}");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}/graphql`;
  const run = (cfg) => new Promise((resolve, reject) => {
    const c = spawn("curl", ["-sS", "-X", "POST", url, "-H", "content-type: application/json", "-K", "-"], { stdio: ["pipe", "ignore", "inherit"] });
    c.on("error", reject);
    c.on("close", resolve);
    c.stdin.end(cfg);
  });
  const body = { query: 'a "quoted" \\ value', variables: { a: "acc" } };
  try {
    await run(curlConfig(body, "test-token-abc"));
    await run(curlConfig(body, "proxy-injected"));
    await run(curlConfig(null, undefined));
    assert.deepEqual(seen, [["Bearer test-token-abc", JSON.stringify(body)], [undefined, JSON.stringify(body)], [undefined, ""]]);
  } finally {
    srv.close();
  }
});
