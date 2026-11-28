import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loginPairAllowed, loginPolicy, parseApi, parseCpToNode, parseEvent, parseLoginPolicy, parseNodeToCp } from "../src/index.ts";

const fixture = (path: string) => readFileSync(new URL(`../../fixtures/${path}`, import.meta.url), "utf8");
const bundled = () => JSON.parse(readFileSync(new URL("../../data/login-policy.json", import.meta.url), "utf8"));

test("§1.1's wire forms parse as the plan says", () => {
  assert.deepEqual(parseApi("model_source", '{"kind":"gateway"}'), { ok: true, value: { kind: "gateway" } });
  assert.deepEqual(parseApi("model_source", '{"kind":"login","provider":"openai"}'), { ok: true, value: { kind: "login", provider: "openai" } });
  for (const text of ['{"kind":"login"}', '{"kind":"login","provider":"google"}', '"gateway"', '{"kind":"Gateway"}']) {
    assert.equal(parseApi("model_source", text).ok, false, text);
  }
});

test("an M5.1 placement need reads as gateway and an absent source on a request reads as null", () => {
  const placed = parseEvent(fixture("valid/event.placement/capability.json"));
  assert.ok(placed.ok && placed.value.type === "placement");
  assert.deepEqual(placed.value.payload.need.source, { kind: "gateway" });
  const created = parseApi("create_session_request", fixture("valid/api.create_session_request/canonical.json"));
  assert.ok(created.ok);
  assert.equal(created.value.source, null);
});

test("a hello with an M5.1 harness_login auth still parses, and its harness has no logins", () => {
  const r = parseNodeToCp(fixture("valid/node_to_cp.hello/m52-harness-login-auth.json"));
  assert.ok(r.ok && r.value.t === "hello");
  const harness = r.value.capabilities.harnesses[0];
  assert.equal(harness?.auth, "harness_login");
  assert.equal("logins" in (harness ?? {}), false);
});

test("a login offer needs a pair in the policy, models exactly when signed in, and a provider once", () => {
  const hello = JSON.parse(fixture("valid/node_to_cp.hello/m52-logins.json"));
  const offers = (id: string, logins: unknown[]) => {
    const copy = structuredClone(hello);
    copy.capabilities.harnesses = [{ ...copy.capabilities.harnesses[0], id, logins }];
    return parseNodeToCp(JSON.stringify(copy));
  };
  const signedIn = { provider: "openai", state: "signed_in", models: ["gpt-5.5"] };
  assert.ok(offers("pi", [signedIn]).ok);
  assert.equal(offers("claude-code", [signedIn]).ok, false);
  assert.equal(offers("pi", [{ ...signedIn, models: [] }]).ok, false);
  assert.equal(offers("pi", [{ ...signedIn, state: "expired" }]).ok, false);
  assert.equal(offers("pi", [signedIn, signedIn]).ok, false);
});

test("the login frames carry their exact JSON", () => {
  const call = "01JC2G7Q8M3X9K4T5V6W7Y8Z9K";
  assert.deepEqual(parseCpToNode(`{"t":"set_login","call":"${call}","provider":"openai","action":{"kind":"check"}}`), {
    ok: true,
    value: { t: "set_login", call, provider: "openai", action: { kind: "check" } },
  });
  assert.deepEqual(parseCpToNode('{"t":"logins_off","providers":[]}'), { ok: true, value: { t: "logins_off", providers: [] } });
  assert.deepEqual(parseNodeToCp(`{"t":"set_login_result","call":"${call}","outcome":{"kind":"ok"}}`), {
    ok: true,
    value: { t: "set_login_result", call, outcome: { kind: "ok", revoke_failed: false } },
  });
});

test("a login failure keeps its until only when OpenAI sent one", () => {
  const status = (login: unknown) => {
    const copy = JSON.parse(fixture("valid/event.status/m52-login-rate-limited.json"));
    copy.payload.login = login;
    return parseEvent(JSON.stringify(copy));
  };
  const until = (r: ReturnType<typeof status>) => (r.ok && r.value.type === "status" ? r.value.payload.login : "refused");
  assert.deepEqual(until(status({ kind: "rate_limited" })), { kind: "rate_limited", until: null });
  assert.deepEqual(until(status({ kind: "call_cap", scope: "hour", until: "2026-11-10T09:30:00Z" })), { kind: "call_cap", scope: "hour", until: "2026-11-10T09:30:00Z" });
  assert.equal(until(status({ kind: "unsupported_request" })), "refused");
  assert.equal(until(status({ kind: "call_cap" })), "refused");
});

test("the bundled login policy lets codex, pi and dsh use openai and nothing else", () => {
  for (const harness of ["codex", "pi", "dsh"]) assert.equal(loginPairAllowed("openai", harness), true, harness);
  for (const harness of ["claude-code", "opencode", ""]) assert.equal(loginPairAllowed("openai", harness), false, harness);
});

test("a provider or harness outside the closed sets is refused", () => {
  const edit = (f: (v: any) => void) => {
    const v = bundled();
    f(v);
    return () => parseLoginPolicy(v);
  };
  assert.throws(edit((v) => (v.providers.google = v.providers.openai)), /google/);
  assert.throws(edit((v) => (v.labels.google = v.labels.openai)), /google/);
  for (const harness of ["claude-code", "opencode", "Codex", ""]) {
    assert.throws(edit((v) => (v.providers.openai.harnesses = ["codex", harness])), /closed set/, harness);
  }
  assert.throws(edit((v) => (v.providers.openai.harnesses = ["pi", "pi"])), /twice/);
  assert.throws(edit((v) => (v.providers.openai.sign_in.broker = "anthropic")), /sign_in/);
  assert.throws(edit((v) => delete v.labels.openai), /no labels/);
  assert.throws(edit((v) => (v.labels.openai.breaks = ["a", 1])), /neither a string/);
  assert.doesNotThrow(edit((v) => (v.labels.openai.breaks = ["git over ssh"])));
  assert.equal(loginPairAllowed("openai", "codex", parseLoginPolicy({ ...bundled(), providers: { ...bundled().providers, openai: { ...bundled().providers.openai, harnesses: [] } } })), false);
});

test("the bundled login policy lets only claude-code use the Claude login", () => {
  assert.equal(loginPairAllowed("anthropic", "claude-code"), true);
  for (const harness of ["codex", "pi", "dsh", "opencode", "test-panic", ""]) assert.equal(loginPairAllowed("anthropic", harness), false, harness);
});

test("the Claude login cannot be given another harness or another sign-in, even by editing the table", () => {
  const edit = (f: (v: any) => void) => {
    const v = bundled();
    f(v);
    return () => parseLoginPolicy(v);
  };
  for (const harness of ["codex", "pi", "dsh", "opencode", "Claude-Code", ""]) {
    assert.throws(edit((v) => (v.providers.anthropic.harnesses = ["claude-code", harness])), /closed set/, harness);
  }
  assert.throws(edit((v) => (v.providers.anthropic.sign_in = { broker: "chatgpt" })), /sign_in/);
  assert.throws(edit((v) => (v.providers.openai.sign_in = { cli: "claude" })), /sign_in/);
  assert.throws(edit((v) => (v.providers.anthropic.sign_in = { cli: "claude", broker: "chatgpt" })), /sign_in/);
});

test("a Claude login offer parses only on claude-code", () => {
  const hello = JSON.parse(fixture("valid/node_to_cp.hello/m52-logins.json"));
  const offers = (id: string, logins: unknown[]) => {
    const copy = structuredClone(hello);
    copy.capabilities.harnesses = [{ ...copy.capabilities.harnesses[0], id, logins }];
    return parseNodeToCp(JSON.stringify(copy));
  };
  const claude = { provider: "anthropic", state: "signed_in", models: ["sonnet"] };
  assert.ok(offers("claude-code", [claude]).ok);
  for (const harness of ["codex", "pi", "dsh"]) assert.equal(offers(harness, [claude]).ok, false, harness);
  assert.deepEqual(parseApi("model_source", '{"kind":"login","provider":"anthropic"}'), { ok: true, value: { kind: "login", provider: "anthropic" } });
});
