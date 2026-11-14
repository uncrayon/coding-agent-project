import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TURNS, answerOf, callStats, classifyRemotes, judgeTurn, literalHits, missingKeys, planRows, providerHosts, signedIn, table } from "./live-keyed.mjs";

const PROFILE = {
  providers: [
    { id: "deepseek", base: { anthropic_messages: "https://api.deepseek.com/anthropic", openai_responses: "https://api.deepseek.com" } },
    { id: "openrouter", base: { anthropic_messages: "https://openrouter.ai/api", openai_responses: "https://openrouter.ai/api/v1" } },
    { id: "openai-chatgpt", base: { openai_responses: "https://api.openai.com/v1" } },
  ],
};

test("missingKeys names the absent or empty key variables", () => {
  assert.deepEqual(missingKeys({ DEEPSEEK_API_KEY: "x", OPENROUTER_API_KEY: "" }), ["OPENROUTER_API_KEY"]);
  assert.deepEqual(missingKeys({ DEEPSEEK_API_KEY: "x", OPENROUTER_API_KEY: "y" }), []);
});

test("the script refuses with exit 2 and names only the missing variable", () => {
  const env = { PATH: process.env.PATH, DEEPSEEK_API_KEY: "sentinel-live-keyed-value" };
  const r = spawnSync(process.execPath, [join(import.meta.dirname, "live-keyed.mjs"), "--app", "/nonexistent"], { env, encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.equal(r.stderr.trim(), "REFUSED missing_keys OPENROUTER_API_KEY");
  assert.ok(!(r.stdout + r.stderr).includes("sentinel-live-keyed-value"));
});

test("planRows skips a harness that is not ready, claude-code by its own reason", () => {
  const rows = planRows({ codex: { state: "ready" }, pi: { state: "failed" }, dsh: { state: "ready" }, "claude-code": { state: "not_installed" } });
  assert.deepEqual(
    rows.map((r) => [r.harness, r.model, r.verdict, r.step]),
    [
      ["codex", "deepseek-flash", null, null],
      ["codex", "openrouter/deepseek-v4.1-flash", null, null],
      ["pi", "deepseek-flash", "SKIP", "pi_failed"],
      ["pi", "openrouter/deepseek-v4.1-flash", "SKIP", "pi_failed"],
      ["dsh", "deepseek-flash", null, null],
      ["dsh", "openrouter/deepseek-v4.1-flash", null, null],
      ["claude-code", "deepseek-flash", "SKIP", "claude_code_not_installed"],
      ["claude-code", "openrouter/deepseek-v4.1-flash", "SKIP", "claude_code_not_installed"],
    ],
  );
});

test("answerOf prefers the result text and falls back to answer chunks", () => {
  const chunks = [
    { type: "message_chunk", payload: { channel: "thought", text: "hmm " } },
    { type: "message_chunk", payload: { channel: "answer", text: "PO" } },
    { type: "message_chunk", payload: { channel: "answer", text: "NG" } },
  ];
  assert.equal(answerOf(chunks), "PONG");
  assert.equal(answerOf([...chunks, { type: "result", payload: { text: "final" } }]), "final");
});

test("judgeTurn passes PONG and fails each way a turn can go wrong", () => {
  const [pong, hello] = TURNS;
  const result = (text) => ({ type: "result", payload: { text } });
  assert.equal(judgeTurn(pong, { state: "idle", events: [result("PONG")], file: null }), null);
  assert.deepEqual(judgeTurn(pong, { state: "idle", events: [result("pong")], file: null }), { step: "turn1_pong", error: 'answer has no PONG: "pong"' });
  assert.deepEqual(judgeTurn(pong, { state: null, events: [], file: null }), { step: "turn1_pong:timeout", error: "no end of turn within 240 s" });
  assert.deepEqual(judgeTurn(pong, { state: "idle", events: [{ type: "error", payload: { where: "harness", message: "upstream 401\nmore" } }, result("PONG")], file: null }), { step: "turn1_pong:error_event", error: "harness: upstream 401" });
  assert.deepEqual(judgeTurn(pong, { state: "failed", events: [{ type: "status", payload: { state: "failed", detail: "adapter exited" } }], file: null }), { step: "turn1_pong:failed", error: "adapter exited" });
  assert.equal(judgeTurn(hello, { state: "done", events: [result("DONE")], file: "hi\n" }), null);
  assert.deepEqual(judgeTurn(hello, { state: "idle", events: [result("DONE")], file: null }), { step: "turn2_hello", error: "no hello.txt in the session's worktree" });
  assert.deepEqual(judgeTurn(hello, { state: "idle", events: [result("DONE")], file: "hello" }), { step: "turn2_hello", error: 'hello.txt holds "hello"' });
});

test("callStats sums cost, counts outcomes and flags a provider outside the allowed hosts", () => {
  const hosts = providerHosts(PROFILE);
  assert.deepEqual(hosts, { deepseek: ["api.deepseek.com"], openrouter: ["openrouter.ai"], "openai-chatgpt": ["api.openai.com"] });
  const s = callStats(
    [
      { provider: "deepseek", outcome: "ok", cost: { nanousd: 1500 } },
      { provider: "deepseek", outcome: "upstream_error", cost: null },
      { provider: "openrouter", outcome: "ok", cost: null, usage_raw: { objects: [{ usage: { cost: 0.00075 } }, { usage: {} }] } },
    ],
    hosts,
  );
  assert.equal(s.calls, 3);
  assert.equal(s.nanousd, 1500);
  assert.deepEqual(s.byProvider.deepseek, { calls: 2, nanousd: 1500, unpriced: 1, reported_usd: 0, outcomes: { ok: 1, upstream_error: 1 } });
  assert.deepEqual(s.byProvider.openrouter, { calls: 1, nanousd: 0, unpriced: 1, reported_usd: 0.00075, outcomes: { ok: 1 } });
  assert.deepEqual(s.offHosts, []);
  assert.deepEqual(callStats([{ provider: "openai-chatgpt", outcome: "ok", cost: null }], hosts).offHosts, ["api.openai.com"]);
});

test("classifyRemotes buckets connections by resolved address, allowed first", () => {
  const out = classifyRemotes(
    [
      { remote: "104.18.2.1:443", command: "alethio-node" },
      { remote: "104.18.2.1:443", command: "alethio-node" },
      { remote: "[2606:4700::1]:443", command: "codex" },
      { remote: "8.8.8.8:53", command: "node" },
    ],
    { allowed: new Set(["104.18.2.1"]), openai: new Set(["104.18.2.1", "2606:4700::1"]) },
  );
  assert.deepEqual(out, {
    allowed: [{ remote: "104.18.2.1:443", command: "alethio-node" }],
    openai: [{ remote: "[2606:4700::1]:443", command: "codex" }],
    other: [{ remote: "8.8.8.8:53", command: "node" }],
  });
});

test("signedIn keeps only the rows that hold a login", () => {
  const status = { logins: [{ provider: "openai", state: "signed_out" }, { provider: "x", state: "unavailable" }] };
  assert.deepEqual(signedIn(status), [{ provider: "x", state: "unavailable" }]);
  assert.deepEqual(signedIn({ logins: [{ provider: "openai", state: "signed_out" }] }), []);
});

test("table prints one row per result and the failing step only for a failure", () => {
  const t = table([
    { harness: "codex", model: "deepseek-flash", verdict: "PASS", step: null, error: null },
    { harness: "pi", model: "deepseek-flash", verdict: "FAIL", step: "turn2_hello", error: "a|b" },
  ]);
  assert.equal(t, ["| harness | model | result | failing step | first line of the error |", "|---|---|---|---|---|", "| codex | deepseek-flash | PASS |  |  |", "| pi | deepseek-flash | FAIL | turn2_hello | a\\|b |"].join("\n"));
});

test("literalHits finds a literal's bytes by file and names only the key", () => {
  const dir = mkdtempSync(join(tmpdir(), "lk-test-"));
  try {
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "a/log.txt"), "before sk-or-v1-planted after");
    writeFileSync(join(dir, "clean.txt"), "nothing here");
    const r = literalHits([dir], { deepseek: "sk-ds-absent", openrouter: "sk-or-v1-planted" });
    assert.equal(r.files, 2);
    assert.deepEqual(r.hits, { deepseek: [], openrouter: [join(dir, "a/log.txt")] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
