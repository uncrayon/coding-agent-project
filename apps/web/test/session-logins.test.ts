import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import type { LoginOffer } from "@alethio/protocol";
import { modelCall, ev, opening, SESSION_ULID, status } from "../../../packages/protocol/ts/test/events.ts";
import { LOGIN, node, PLAN, signedIn, text } from "./login-fixtures.ts";
import { me, summary } from "./fixtures.ts";
import { bundle, launch, open, wireOf, type Api, type Bundle, type Seen } from "./pwa.ts";

let browser: Browser;
let b: Bundle;
before(async () => {
  [browser, b] = await Promise.all([launch(), bundle()]);
});
after(() => browser.close());

const planSession = (o: Record<string, unknown> = {}) => summary({ state: "failed", pending_approvals: 0, source: PLAN, ...o });

async function session(api: Omit<Api, "me">) {
  const s = await open(browser, b, { me: me("desktop_phone_only"), nodes: [node()], ...api }, `/s/${SESSION_ULID}`);
  await s.page.getByTestId("session-head").waitFor();
  return s;
}

test("a plan session header shows picker_note with the manage link", async () => {
  const calls = wireOf([...opening(), modelCall(6, { nanousd: null, input: 10 }), modelCall(7, { nanousd: null, input: 10 })]);
  const s = await session({ sessions: [planSession({ state: "running" })], events: calls });
  await s.page.getByTestId("session-plan-calls").filter({ hasText: "2 plan calls" }).waitFor();
  const head = s.page.getByTestId("session-head");
  assert.equal(await head.getByTestId("session-source").textContent(), "Using ChatGPT plan");
  const link = head.getByTestId("manage-link");
  assert.equal(await link.textContent(), "Manage usage");
  assert.equal(await link.getAttribute("href"), "https://chatgpt.com/settings/usage");
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
  assert.match(await text(s.page, "plan-line"), /^Your ChatGPT plan pays\. Its limits are shared with your other ChatGPT apps\. 2 plan calls$/);
  assert.equal(await s.page.getByTestId("spend").count(), 0, "a plan call has no price to show");
  await s.close();

  const keyed = await session({ sessions: [summary({ state: "running", pending_approvals: 0 })], events: calls });
  assert.equal(await keyed.page.getByTestId("session-source").textContent(), "Provider keys");
  assert.equal(await keyed.page.getByTestId("plan-line").count(), 0);
  await keyed.close();
});

async function failureOf(extra: object, calls = 0, api: Omit<Api, "me"> = {}) {
  const events = wireOf([...opening(), ...Array.from({ length: calls }, (_, i) => modelCall(6 + i, { nanousd: null, input: 1 })), status(6 + calls, "failed", extra)]);
  const s = await session({ sessions: [planSession()], events, ...api });
  const el = s.page.getByTestId("login-failure");
  await el.waitFor();
  return { s, el, words: (await el.textContent())!.replace(/\s+/g, " ").trim(), code: await el.getAttribute("data-code") };
}

test("each LoginFailure shows its words", async () => {
  const cases: [object, number, string, string][] = [
    [{ login: { kind: "expired" } }, 0, "expired", "Your ChatGPT sign-in expired. Sign in again."],
    [{ login: { kind: "signed_out" } }, 0, "signed_out", "Signed out on laptop"],
    [{ login: { kind: "off" } }, 0, "off", "Turned off on laptop"],
    [{ login: { kind: "sandbox_failed" } }, 0, "sandbox_failed", "The sandbox check failed on laptop"],
    [{ login: { kind: "not_eligible" } }, 0, "not_eligible", "ChatGPT plan usage is not available for this account. Check Usage in your ChatGPT settings."],
    [{ login: { kind: "unavailable" } }, 0, "unavailable", "ChatGPT is not answering right now. Plan sessions will try again."],
    [{ login: { kind: "call_cap", scope: "turn", until: null } }, 3, "turn_cap", "This turn used its 3 plan calls."],
    [{ login: { kind: "call_cap", scope: "hour", until: null } }, 0, "hourly_cap", "This computer used its plan calls this hour."],
    [{ login: { kind: "unsupported_request", param: "reasoning_effort" } }, 0, "refused", "The ChatGPT plan refused this request (reasoning_effort)."],
    [{ login: { kind: "unsupported_request", param: "body_too_large" } }, 0, "too_long", "This conversation is too long for your ChatGPT plan. Start a new session, or compact this one first."],
    [{ login: { kind: "unsupported_request", param: "too_long" } }, 0, "refused", "The ChatGPT plan refused this request (too_long)."],
    [{ login: { kind: "unsupported_request", param: "upstream_400" } }, 0, "refused", "The ChatGPT plan refused this request (upstream_400)."],
    [{ detail: "login_unavailable busy" }, 0, "refused_busy", "Too many plan sessions on laptop right now"],
    [{ detail: "login_unavailable signed_out" }, 0, "refused_signed_out", "Not signed in on laptop"],
    [{ detail: "login_unavailable expired" }, 0, "refused_expired", "Sign-in expired on laptop"],
    [{ detail: "login_unavailable no_sandbox" }, 0, "refused_no_sandbox", "Not available on Linux yet"],
  ];
  for (const [extra, calls, code, words] of cases) {
    const f = await failureOf(extra, calls);
    assert.deepEqual([f.code, f.words], [code, words]);
    await f.s.close();
  }
  const until = await failureOf({ login: { kind: "call_cap", scope: "hour", until: "2026-11-05T12:30:00Z" } });
  assert.match(until.words, /^This computer used its plan calls this hour; try again at .+\.$/);
  await until.s.close();
});

test("a usage limit shows a time only when until is set", async () => {
  const none = await failureOf({ login: { kind: "rate_limited", until: null } });
  assert.equal(none.code, "usage_limit_no_time");
  assert.equal(none.words, "Manage usage Usage limit reached.");
  assert.equal(await none.el.getByTestId("manage-link").getAttribute("href"), "https://chatgpt.com/settings/usage");
  await none.s.close();
  const timed = await failureOf({ login: { kind: "rate_limited", until: "2026-11-05T12:30:00Z" } });
  assert.equal(timed.code, "usage_limit");
  assert.match(timed.words, /^Manage usage Usage limit reached\. Try again at .+\.$/);
  assert.equal((await timed.el.locator("a").evaluateAll((a) => a.map((x) => x.textContent)))[0], "Manage usage", "the manage link comes first");
  await timed.s.close();
});

test("a plan failure shows the upstream request id when it has one", async () => {
  const withId = ev(6, "model_call", { ...modelCall(6, { nanousd: null, input: 1, outcome: "upstream_error" }).payload, status: 503, error: "chatgpt_unavailable", upstream_request_id: "req_7f3a91" }, { actor: "node" });
  const events = wireOf([...opening(), withId, status(7, "failed", { login: { kind: "unavailable" } })]);
  const s = await session({ sessions: [planSession()], events });
  assert.equal(await text(s.page, "login-request-id"), "Request req_7f3a91");
  assert.match(await text(s.page, "login-failure"), /^ChatGPT is not answering right now\. Plan sessions will try again\. Request req_7f3a91$/);
  await s.close();
  const without = await failureOf({ login: { kind: "unavailable" } }, 1);
  assert.equal(await without.el.getByTestId("login-request-id").count(), 0);
  await without.s.close();
});


async function machines(offers: Record<string, LoginOffer[]>, reply: Api["reply"] = {}, kind: Parameters<typeof me>[0] = "desktop_phone_only") {
  const s = await open(browser, b, { me: me(kind), nodes: [node({ logins: offers })], reply }, "/machines");
  await s.page.getByTestId("machine-login").first().waitFor();
  return s;
}

const posted = (seen: Seen[]) => seen.filter((r) => r.method === "POST" && r.path === LOGIN);

test("sign-out goes through SetLogin", async () => {
  const s = await machines(signedIn(), { [`POST ${LOGIN}`]: { status: 200, body: { kind: "ok", revoke_failed: false } } });
  const row = s.page.getByTestId("machine-login");
  assert.equal(await row.getAttribute("data-state"), "signed_in");
  assert.equal(await row.getAttribute("data-harnesses"), "codex,pi,dsh", "one row lists every harness the login serves");
  await s.page.getByTestId("machine-login-sign-out").click();
  const result = s.page.getByTestId("machine-login-result");
  await result.waitFor();
  assert.deepEqual(posted(s.seen).map((r) => r.body), [{ provider: "openai", action: { kind: "sign_out" } }]);
  assert.equal(await result.textContent(), "Signed out on laptop.");
  await s.close();
});

test("a revoke_failed sign-out shows its words", async () => {
  const s = await machines(signedIn(), { [`POST ${LOGIN}`]: { status: 200, body: { kind: "ok", revoke_failed: true } } });
  await s.page.getByTestId("machine-login-sign-out").click();
  const result = s.page.getByTestId("machine-login-result");
  await result.waitFor();
  assert.equal(await result.getAttribute("data-code"), "revoke_failed");
  assert.match((await result.textContent())!, /^Signed out here\. To disconnect Alethio fully, open ChatGPT settings, Usage\. Manage usage$/);
  await s.close();
});

test("a locked sign-out names the machine and points to its window", async () => {
  const s = await machines(signedIn(), { [`POST ${LOGIN}`]: { status: 409, body: { error: "login_unavailable", provider: "openai", why: "locked" } } });
  await s.page.getByTestId("machine-login-sign-out").click();
  const result = s.page.getByTestId("machine-login-result");
  await result.waitFor();
  assert.equal(await result.getAttribute("data-code"), "locked");
  assert.equal(await result.textContent(), `laptop: Alethio cannot read its key in your login keychain. Unlock the keychain, then Check again. "Sign out anyway" is in that computer's Alethio window.`);
  await s.close();
});

test("Check sends SetLogin check", async () => {
  const s = await machines(signedIn("unavailable"), { [`POST ${LOGIN}`]: { status: 200, body: { kind: "ok", revoke_failed: false } } });
  assert.equal(await s.page.getByTestId("machine-login").getAttribute("data-state"), "unavailable");
  await s.page.getByTestId("machine-login-check").click();
  await s.page.getByTestId("machine-login-result").waitFor();
  assert.deepEqual(posted(s.seen).map((r) => r.body), [{ provider: "openai", action: { kind: "check" } }]);
  assert.equal(await s.page.getByTestId("machine-login-result").textContent(), "Checked laptop.");
  await s.close();

  const ready = await machines(signedIn());
  assert.equal(await ready.page.getByTestId("machine-login-check").count(), 0, "a signed-in login has nothing to check");
  await ready.close();
  const viewer = await machines(signedIn("unavailable"), {}, "viewer");
  assert.equal(await viewer.page.getByTestId("machine-login-check").count() + (await viewer.page.getByTestId("machine-login-sign-out").count()), 0, "a viewer cannot act");
  await viewer.close();
});

test("node_offline says the request did not reach the computer", async () => {
  const s = await machines(signedIn("unavailable"), { [`POST ${LOGIN}`]: { status: 503, body: { error: "node_offline" } } });
  await s.page.getByTestId("machine-login-check").click();
  const result = s.page.getByTestId("machine-login-result");
  await result.waitFor();
  assert.equal(await result.getAttribute("data-code"), "node_offline");
  assert.equal(await result.textContent(), "The request did not reach laptop. Try again.");
  await s.close();
});

test("node_timeout says it may still finish", async () => {
  const s = await machines(signedIn("unavailable"), { [`POST ${LOGIN}`]: { status: 504, body: { error: "node_timeout" } } });
  await s.page.getByTestId("machine-login-sign-out").click();
  const result = s.page.getByTestId("machine-login-result");
  await result.waitFor();
  assert.equal(await result.getAttribute("data-code"), "node_timeout");
  assert.equal(await result.textContent(), "laptop did not answer in time; it may still finish. Check shows the result.");
  await s.close();
});

test("a machine whose login is signed out says where to sign in", async () => {
  const s = await machines(signedIn("signed_out"));
  assert.equal(await s.page.getByTestId("machine-login").locator("p").first().textContent(), "Sign in from laptop's Alethio window");
  assert.equal(await s.page.getByTestId("machine-login-sign-out").count(), 0, "there is nothing to sign out of");
  await s.close();
});

