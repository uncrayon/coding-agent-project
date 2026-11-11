import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { CASES, markers, shellCall, startFakeOpenai } from "../e2e/fake-openai.mjs";
import { liveToken, plan } from "./m52-probe.mjs";
import { byTurn, row10Replay, row9Lists, unionShape } from "./m52/rows-wire.mjs";
import { layout, params, runDir, sandboxed } from "./m52/sandbox.mjs";

const PROBE = join(import.meta.dirname, "m52-probe.mjs");
const HERMETIC = ["6a", "14", "22", "11", "9", "10", "19", "18", "12", "15", "16"].sort();

test("the default run is every hermetic row, and lists consent, live and user rows as pending", () => {
  const p = plan({});
  assert.deepEqual([...p.run].sort(), HERMETIC);
  assert.deepEqual(
    p.pending.map((r) => `${r.id}:${r.why}`),
    ["13:pending_consent", "17:pending_consent", "20:pending_consent", "L1:pending_live", "L2:pending_live", "L3:pending_live", "L4:pending_live", "L5:pending_live", "L6:pending_live", "T1:pending_user"],
  );
});

test("--live without the day's consent token is refused, naming the missing consent", () => {
  const day = new Date(2026, 10, 10);
  assert.match(plan({ live: true }, day).refuse, /^missing_consent: --live needs --live-consent m52-live-2026-11-10/);
  assert.match(plan({ live: true, liveConsent: "m52-live-2026-11-09" }, day).refuse, /^missing_consent/);
  assert.deepEqual(plan({ live: true, liveConsent: "m52-live-2026-11-10" }, day).run, ["L1", "L2", "L3", "L4", "L5", "L6"]);
});

test("--consent adds rows 13, 17 and 20; --generated is refused before S1", () => {
  assert.deepEqual(plan({ consent: true, rows: ["13", "17", "20", "9"] }).run, ["9", "13", "17", "20"]);
  assert.deepEqual(plan({ rows: ["13"] }).pending, [{ id: "13", why: "pending_consent" }]);
  assert.match(plan({ generated: true }).refuse, /^generated_profile_unavailable/);
  assert.match(plan({ rows: ["99"] }).refuse, /^unknown_rows: 99/);
});

test("the CLI exits 2 on --live without consent and starts nothing", () => {
  const r = spawnSync(process.execPath, [PROBE, "--live"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 2);
  assert.equal(r.stdout.trim(), `PROBE_M52 refused missing_consent: --live needs --live-consent ${liveToken()}, passed only after the user's yes in chat to the P0-A live list (§5 Consent)`);
});

test("row 9 puts the documented and §1.8 names in strip and hosted tools in drop_tool_types, and stops on stream false", () => {
  const req = (over) => ({ route: "responses", method: "POST", keys: ["client_metadata", "input", "max_output_tokens", "model", "stream"], input: [{ type: "message", role: "user" }], tools: ["function", "tool_search", "web_search"], headers: ["content-type", "originator"], stream: true, previous_response_id: false, ...over });
  const lists = row9Lists(unionShape([req({}), req({ keys: ["input", "model", "service_tier", "stream"] })]));
  assert.deepEqual(lists.strip, ["client_metadata", "max_output_tokens", "service_tier"]);
  assert.deepEqual(lists.drop_tool_types, ["tool_search"]);
  assert.deepEqual(lists.other_tool_types, ["function", "web_search"]);
  assert.deepEqual(lists.headers_dropped_by_allowlist, ["originator"]);
  assert.deepEqual(lists.stop, []);
  assert.deepEqual(row9Lists(unionShape([req({ stream: false, previous_response_id: true })])).stop, ["stream_not_true", "previous_response_id"]);
});

test("row 10 tells replayed content from stored references", () => {
  assert.equal(row10Replay({ input: [{ type: "reasoning", has_id: true, encrypted: true, keys: ["encrypted_content", "id", "summary", "type"] }] }).outcome, "replays_content");
  assert.equal(row10Replay({ input: [{ type: "reasoning", has_id: true, keys: ["id", "summary", "type"] }] }).outcome, "references_stored");
  assert.equal(row10Replay({ input: [{ type: "item_reference", has_id: true }] }).outcome, "references_stored");
  assert.equal(row10Replay({ input: [{ type: "message", role: "user" }] }).outcome, "no_reasoning_items");
  assert.equal(row10Replay(undefined).outcome, "unexercised");
});

test("requests split into turns and the gaps after them", () => {
  const at = (ms) => new Date(ms).toISOString();
  const { inTurn, after } = byTurn([{ at: at(1000) }, { at: at(2500) }, { at: at(4000) }], [{ started: 900, ended: 2000 }, { started: 3900, ended: 5000 }]);
  assert.deepEqual(inTurn.map((t) => t.length), [1, 1]);
  assert.equal(after.length, 1);
});

test("the fake reads the turn's last marked prompt, past dsh's context message and Codex's compacted history", () => {
  const u = (text) => ({ role: "user", content: [{ type: "input_text", text }] });
  assert.deepEqual(markers({ input: [{ role: "system", content: "s" }, u("do [[fake:tool]]"), u("context")] }), { tool: true });
  assert.deepEqual(markers({ input: [{ role: "developer", content: "d" }, u("old [[fake:tool]]"), u("long [[fake:big_usage]]"), u("now [[fake:plain]]")] }), { plain: true });
  assert.deepEqual(markers({ input: [u("a [[fake:tool]]"), { role: "assistant", content: [] }, u("b")] }), {});
  assert.deepEqual(markers({ input: [u("x [[fake:case=usage_limit]] [[fake:cmd=echo a > b]]")] }), { case: "usage_limit", cmd: "echo a > b" });
});

test("the fake calls each harness's own shell tool with arguments its schema takes", () => {
  const tools = (name, command) => ({ tools: [{ type: "function", name, parameters: { type: "object", properties: { command }, required: ["command"] } }] });
  assert.deepEqual(shellCall(tools("shell", { type: "array" }), "echo x"), { name: "shell", args: { command: ["bash", "-lc", "echo x"] } });
  assert.deepEqual(shellCall(tools("bash", { type: "string" }), "echo x"), { name: "bash", args: { command: "echo x" } });
  assert.equal(shellCall({ tools: [{ type: "web_search" }] }, "echo x"), null);
});

test("the fake records names only and answers row 12's cases with their status and code", async () => {
  const fake = await startFakeOpenai({ mode: "record" });
  try {
    const secret = "prompt-text-that-must-not-be-logged";
    const res = await fetch(`${fake.url}/h/t/v1/responses`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer tok-must-not-log" }, body: JSON.stringify({ model: "m", stream: true, store: false, input: [{ role: "user", content: `${secret} [[fake:case=usage_limit]]` }] }) });
    assert.equal(res.status, CASES.usage_limit.status);
    assert.equal(res.headers.get("retry-after"), "30");
    assert.equal((await res.json()).error.code, "chatgpt_usage_limit");
    const logged = JSON.stringify(fake.requests);
    assert.equal(logged.includes(secret), false);
    assert.equal(logged.includes("tok-must-not-log"), false);
    assert.equal(fake.requests[0].bearer, "present");
    assert.deepEqual(fake.requests[0].keys, ["input", "model", "store", "stream"]);
  } finally {
    await fake.close();
  }
});

test("strict mode refuses a documented field and an application header outside the allowlist, with the param", async () => {
  const fake = await startFakeOpenai({ mode: "strict" });
  try {
    const post = (body, headers = {}) =>
      new Promise((ok, fail) => {
        const req = request(`${fake.url}/v1/responses`, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
          let t = "";
          res.on("data", (d) => (t += d));
          res.on("end", () => ok({ status: res.statusCode, error: JSON.parse(t).error }));
        });
        req.on("error", fail);
        req.end(JSON.stringify(body));
      });
    assert.deepEqual(await post({ model: "m", stream: true, store: false, temperature: 1, input: [] }), { status: 400, error: { type: "invalid_request_error", code: "subscription_sharing_unsupported_capability", param: "temperature", message: "fake error" } });
    assert.deepEqual(await post({ model: "m", stream: true, store: false, input: [] }, { originator: "codex" }), { status: 400, error: { type: "invalid_request_error", code: "subscription_sharing_unsupported_capability", param: "header:originator", message: "fake error" } });
  } finally {
    await fake.close();
  }
});

test("the draft profile denies a data-dir canary and allows the session's worktree", { skip: process.platform !== "darwin" }, () => {
  const base = runDir();
  const s = layout(base);
  try {
    const p = params(s);
    const c = s.canaries["data_in/node.sqlite"];
    assert.notEqual(sandboxed(p, `cat '${c.path}'`).out, c.value);
    assert.equal(sandboxed(p, "cat own.txt").out, "own worktree file\n");
    assert.equal(sandboxed(p, `echo x > '${s.base}/outside'`).code, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(s.canaries["user_temp/canary"].path, { force: true });
  }
});
