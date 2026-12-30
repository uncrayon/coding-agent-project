// The setup window's "Your logins" block (docs/M5.2-PLAN.md §4) against a mocked IPC.
import assert from "node:assert/strict";
import { PNG } from "pngjs";

export const VIEWS = ["signed_out", "signing_in", "signed_in", "expired", "not_eligible", "unavailable", "locked", "key_gone", "refresh_stopped", "backoff", "revoke_failed", "sandbox_failed", "no_sandbox"];
export const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const login = (o = {}) => ({ provider: "openai", state: "signed_out", sign_in: { t: "idle" }, used_by: ["codex", "pi", "dsh"], unsandboxed_live: 0, sign_out_offered: false, ...o });
const id = (x) => `[data-testid="${x}"]`;
const row = (page) => page.locator(id("login-openai"));
const calls = (page) => page.evaluate(() => window.__calls);
const callsOf = async (page, cmd) => (await calls(page)).filter((c) => c.cmd === cmd);

/** Puts `logins` in the next desktop_status, polls once, and records the row's view. */
async function show(ctx, page, logins, replies = {}) {
  await page.evaluate(([l, r]) => {
    window.__mock.status.logins = l;
    Object.assign(window.__mock.replies, r);
  }, [logins, replies]);
  await page.evaluate(() => poll());
  if (logins.length) {
    await row(page).waitFor();
    const view = await row(page).getAttribute("data-view");
    ctx.facts.states.add(view);
    return view;
  }
}

const text = (page, testid) => page.locator(id(testid)).innerText();

test("login views reach desktop_status", async (ctx) => {
  const page = await ctx.page();
  await page.evaluate(() => poll());
  assert.equal(await page.locator("#logins-section").isHidden(), true, "no logins, no block");
  assert.equal(await show(ctx, page, [login({ state: "signed_in", sign_out_offered: true })]), "signed_in");
  assert.equal(await page.locator("#logins-section").isVisible(), true);
  assert.equal(await row(page).getAttribute("data-state"), "signed_in");
  assert.equal(await page.locator("#h-logins").textContent(), "Subscriptions");
  assert.equal(await row(page).locator("h3").innerText(), "ChatGPT subscription");
  assert.equal(await row(page).locator("p").first().innerText(), "Signed in. Used by Codex, Pi and DeepSeek Harness.");
  await ctx.shot(page, "signed_in");
});

test("signed out shows the intro, the sandbox note and a sign-in button that is disabled until consent", async (ctx) => {
  const page = await ctx.page();
  assert.equal(await show(ctx, page, [login()]), "signed_out");
  const L = ctx.labels.openai;
  assert.equal(await row(page).locator("p").first().innerText(), L.intro.replace("{used_by}", "Codex, Pi and DeepSeek Harness"));
  const note = await text(page, "login-openai-sandbox-note");
  assert.ok(note.startsWith("While you are signed in, every session on this computer runs in a sandbox. Agents cannot read your SSH keys, npm token or gh login, so git push over SSH and private package installs fail inside a session."), note);
  assert.ok(note.endsWith("If agents ran here before without it, restart this computer first."), note);
  assert.equal(await page.locator(id("login-openai-consent")).locator("xpath=..").innerText(), L.consent);
  const button = page.locator(id("login-openai-sign-in"));
  assert.equal(await button.innerText(), L.button);
  assert.equal(await button.isDisabled(), true, "disabled before the box is ticked");
  await page.locator(id("login-openai-consent")).check();
  assert.equal(await button.isDisabled(), false);
  await page.locator(id("login-openai-consent")).uncheck();
  assert.equal(await button.isDisabled(), true, "disabled again when the box is cleared");
  ctx.facts.button_disabled_until_consent = true;
  ctx.facts.sandbox_note = true;
  await ctx.shot(page, "signed_out");
});

test("sign-in opens the URL from the node's JSON lines in the browser", async (ctx) => {
  const page = await ctx.page();
  const origin = new URL(page.url()).origin;
  const url = "https://auth.openai.com/oauth/authorize?state=s3cr3t";
  await page.evaluate(() => (window.__mock.holds.chatgpt_sign_in = true));
  await show(ctx, page, [login()]);
  await page.locator(id("login-openai-consent")).check();
  await page.locator(id("login-openai-sign-in")).click();
  assert.deepEqual((await callsOf(page, "chatgpt_sign_in")).map((c) => c.args), [{ req: { consent_background_use: true } }]);
  assert.equal(await show(ctx, page, [login({ sign_in: { t: "browser", url } })]), "signing_in");
  assert.equal(await text(page, "login-openai-waiting"), "Finish signing in in your browser.");
  assert.match(await row(page).innerText(), /New sessions on this computer already run in the sandbox\./);
  await ctx.shot(page, "signing_in");
  await page.locator(id("login-openai-reopen")).click();
  assert.deepEqual((await callsOf(page, "open_link")).map((c) => c.args), [{ req: { link: "sign_in" } }], "the window names the link; the shell holds the address");
  assert.equal((await page.content()).includes("s3cr3t"), false, "the sign-in address is not in the page");
  assert.equal(new URL(page.url()).origin, origin);
  await page.evaluate(() => window.__release("chatgpt_sign_in", { t: "done" }));
  assert.equal(await show(ctx, page, [login({ state: "signed_in", sign_out_offered: true })]), "signed_in");
});

test("cancel runs logins chatgpt cancel", async (ctx) => {
  const page = await ctx.page();
  await show(ctx, page, [login({ sign_in: { t: "browser", url: "https://auth.openai.com/x" } })]);
  await page.locator(id("login-openai-cancel")).click();
  assert.deepEqual((await callsOf(page, "chatgpt_cancel")).map((c) => c.args), [{}]);
});

test("sign-out runs logins chatgpt sign-out after the confirmation", async (ctx) => {
  const page = await ctx.page();
  await show(ctx, page, [login({ state: "signed_in", sign_out_offered: true })], { chatgpt_sign_out: { kind: "ok", revoke_failed: true } });
  await page.locator(id("login-openai-sign-out")).click();
  assert.equal((await callsOf(page, "chatgpt_sign_out")).length, 0, "nothing runs before the confirmation");
  assert.equal(await page.locator(id("login-openai-sign-out-confirm")).isVisible(), true);
  await page.locator(id("login-openai-sign-out-cancel")).click();
  assert.equal(await page.locator(id("login-openai-sign-out-confirm")).count(), 0);
  await page.locator(id("login-openai-sign-out")).click();
  await page.locator(id("login-openai-sign-out-confirm")).click();
  assert.deepEqual((await callsOf(page, "chatgpt_sign_out")).map((c) => c.args), [{ req: { forget_registration: false, without_revoking: false } }]);
  await show(ctx, page, [login()]);
  assert.equal(await text(page, "login-openai-failure"), ctx.labels.openai.revoke_failed, "a sign-out whose revocation failed says so");
});

test("not_eligible offers sign-out, and other_account offers sign-out and forget", async (ctx) => {
  const page = await ctx.page();
  assert.equal(await show(ctx, page, [login({ state: "not_eligible", sign_out_offered: true })]), "not_eligible");
  assert.equal(await row(page).locator("p").first().innerText(), ctx.labels.openai.not_eligible);
  assert.equal(await page.locator(id("login-openai-manage")).innerText(), ctx.labels.openai.manage);
  assert.equal(await page.locator(id("login-openai-sign-out")).isVisible(), true);

  await show(ctx, page, [login({ sign_out_offered: true })], { chatgpt_sign_in: { t: "failed", why: "other_account", revoke_failed: false }, chatgpt_sign_out: { kind: "ok", revoke_failed: false } });
  await page.locator(id("login-openai-consent")).check();
  await page.locator(id("login-openai-sign-in")).click();
  await page.locator(id("login-openai-failure")).waitFor();
  assert.equal(await text(page, "login-openai-failure"), ctx.labels.openai.other_account);
  assert.equal(await page.locator(id("login-openai-sign-out")).isVisible(), true);
  await page.locator(id("login-openai-forget")).click();
  await page.locator(id("login-openai-sign-out-confirm")).click();
  assert.deepEqual((await callsOf(page, "chatgpt_sign_out")).map((c) => c.args), [{ req: { forget_registration: true, without_revoking: false } }]);
});

test("every state with sign_out_offered offers sign-out, expired and sandbox_failed included", async (ctx) => {
  const page = await ctx.page();
  const cases = [
    ["signed_in", {}],
    ["expired", {}],
    ["not_eligible", {}],
    ["unavailable", {}],
    ["unavailable", { detail: "locked" }],
    ["unavailable", { detail: "key_gone" }],
    ["unavailable", { detail: "refresh_stopped" }],
    ["unavailable", { detail: "backoff" }],
    ["sandbox_failed", {}],
    ["signed_out", { detail: "revoke_failed" }],
  ];
  for (const [state, extra] of cases) {
    await show(ctx, page, [login({ state, sign_out_offered: true, ...extra })]);
    assert.equal(await page.locator(id("login-openai-sign-out")).count(), 1, `${state} ${JSON.stringify(extra)} offers sign-out`);
    await show(ctx, page, [login({ state, sign_out_offered: false, ...extra })]);
    assert.equal(await page.locator(id("login-openai-sign-out")).count(), 0, `${state} ${JSON.stringify(extra)} without sign_out_offered does not`);
  }
  await show(ctx, page, [login({ state: "expired", sign_out_offered: true })]);
  await page.locator(id("login-openai-sign-out")).click();
  assert.match(await text(page, "login-openai-sign-out-panel"), /turns the sandbox off/);
  assert.equal(await page.locator(id("login-openai-sign-in")).count(), 1, "expired also offers a new sign-in");
});

test("backoff shows its words and Check", async (ctx) => {
  const page = await ctx.page();
  assert.equal(await show(ctx, page, [login({ state: "unavailable", detail: "backoff" })]), "backoff");
  assert.equal(await text(page, "login-openai-detail"), ctx.labels.openai.backoff);
  await page.locator(id("login-openai-check")).click();
  assert.deepEqual((await callsOf(page, "logins_check")).map((c) => c.args), [{}]);
});

test("locked shows its words, and sign out anyway calls chatgpt_sign_out with without_revoking", async (ctx) => {
  const page = await ctx.page();
  assert.equal(await show(ctx, page, [login({ state: "unavailable", detail: "locked", sign_out_offered: true })], { chatgpt_sign_out: { kind: "ok", revoke_failed: false } }), "locked");
  assert.equal(await text(page, "login-openai-detail"), ctx.labels.openai.locked);
  assert.equal(await page.locator(id("login-openai-check")).isVisible(), true);
  await page.locator(id("login-openai-sign-out")).click();
  assert.match(await text(page, "login-openai-sign-out-panel"), /Unlock your login keychain first/);
  await ctx.shot(page, "locked");
  await page.locator(id("login-openai-sign-out-anyway")).click();
  assert.deepEqual((await callsOf(page, "chatgpt_sign_out")).map((c) => c.args), [{ req: { forget_registration: false, without_revoking: true } }]);
});

test("a sign-out the node refuses as locked offers Sign out anyway", async (ctx) => {
  const page = await ctx.page();
  await show(ctx, page, [login({ state: "signed_in", sign_out_offered: true })], { chatgpt_sign_out: { kind: "refused", why: "locked" } });
  await page.locator(id("login-openai-sign-out")).click();
  assert.equal(await page.locator(id("login-openai-sign-out-anyway")).count(), 0, "not offered before the node says the key is locked");
  await page.locator(id("login-openai-sign-out-confirm")).click();
  await page.locator(id("login-openai-sign-out-anyway")).waitFor();
  assert.match(await text(page, "login-openai-sign-out-panel"), /Unlock the keychain and sign out again/);
});

test("revoke_failed after a boot shows its words", async (ctx) => {
  const page = await ctx.page();
  assert.equal(await show(ctx, page, [login({ detail: "revoke_failed" })]), "revoke_failed");
  assert.equal(await row(page).getAttribute("data-state"), "signed_out");
  assert.equal(await text(page, "login-openai-revoke-failed"), ctx.labels.openai.revoke_failed);
  assert.equal(await page.locator(id("login-openai-sign-in")).count(), 1, "the sign-in is still there below it");
});

test("key_gone and refresh_stopped show their words", async (ctx) => {
  const page = await ctx.page();
  for (const detail of ["key_gone", "refresh_stopped"]) {
    assert.equal(await show(ctx, page, [login({ state: "unavailable", detail, sign_out_offered: true })]), detail);
    assert.equal(await text(page, "login-openai-detail"), ctx.labels.openai[detail]);
  }
});

test("every unavailable row offers Check", async (ctx) => {
  const page = await ctx.page();
  for (const detail of [undefined, "locked", "key_gone", "refresh_stopped", "backoff"]) {
    await show(ctx, page, [login({ state: "unavailable", detail })]);
    assert.equal(await page.locator(id("login-openai-check")).count(), 1, `unavailable ${detail ?? "plain"}`);
  }
  assert.equal(await text(page, "login-openai-detail"), ctx.labels.openai.backoff);
  await show(ctx, page, [login({ state: "unavailable" })]);
  assert.equal(await row(page).locator("p").first().innerText(), ctx.labels.openai.unavailable);
  assert.equal(await page.locator(id("login-openai-manage")).count(), 1);
});

test("a PortBusy sign-in shows port_busy", async (ctx) => {
  const page = await ctx.page();
  await show(ctx, page, [login()], { chatgpt_sign_in: { t: "failed", why: "port_busy", revoke_failed: false } });
  await page.locator(id("login-openai-consent")).check();
  await page.locator(id("login-openai-sign-in")).click();
  await page.locator(id("login-openai-failure")).waitFor();
  assert.equal(await text(page, "login-openai-failure"), ctx.labels.openai.port_busy);
  assert.equal(await page.locator(id("login-openai-sign-in")).isDisabled(), false, "a retry keeps the consent just given");
});

test("a sign-in that needs a new registration says so, and a revoke that failed says so too", async (ctx) => {
  const page = await ctx.page();
  await show(ctx, page, [login({ state: "expired" })], { chatgpt_sign_in: { t: "failed", why: "exchange:invalid_client", revoke_failed: true } });
  await page.locator(id("login-openai-consent")).check();
  await page.locator(id("login-openai-sign-in")).click();
  await page.locator(id("login-openai-failure")).waitFor();
  assert.equal(await text(page, "login-openai-failure"), ctx.labels.openai.reregister);
  assert.equal(await text(page, "login-openai-revoke-failed"), ctx.labels.openai.revoke_failed);
});

test("manage opens manage_url through the opener and the window never leaves its local origin", async (ctx) => {
  const page = await ctx.page();
  const before = page.url();
  await show(ctx, page, [login({ state: "signed_in", sign_out_offered: true })]);
  const manage = page.locator(id("login-openai-manage"));
  await manage.click();
  assert.deepEqual((await callsOf(page, "open_link")).map((c) => c.args), [{ req: { link: "manage" } }]);
  assert.equal(page.url(), before);
  assert.equal(await page.locator("a").count(), 0, "no anchor can navigate the window");
  assert.equal((await page.content()).includes(ctx.labels.openai.manage_url), false, "the address is the shell's, not the page's");
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[href],[src],[action]")].map((e) => e.getAttribute("href") ?? e.getAttribute("src") ?? e.getAttribute("action"))), ["appearance.js", "setup.css", "setup.js", "cloudflare.js"]);
});

test("sandbox_failed offers Check", async (ctx) => {
  const page = await ctx.page();
  assert.equal(await show(ctx, page, [login({ state: "sandbox_failed", sign_out_offered: true })]), "sandbox_failed");
  assert.match(await row(page).innerText(), /The sandbox check failed on this computer, so logins are off and every session here is refused until a Check passes or you sign out\./);
  await page.locator(id("login-openai-check")).click();
  assert.equal((await callsOf(page, "logins_check")).length, 1);
  await ctx.shot(page, "sandbox_failed");
});

test("no_sandbox says it is not available on Linux yet", async (ctx) => {
  const page = await ctx.page();
  assert.equal(await show(ctx, page, [login({ state: "no_sandbox" })]), "no_sandbox");
  assert.equal(await row(page).locator("p").innerText(), "Not available on Linux yet.");
  assert.equal(await page.locator(id("login-openai-sign-in")).count(), 0);
});

test("unsandboxed sessions disable the sign-in and offer Stop them", async (ctx) => {
  const page = await ctx.page();
  await show(ctx, page, [login({ unsandboxed_live: 2 })], { stop_unsandboxed: { __throw: "not yet: the node cannot stop these sessions from here until M5.2 L1b lands" } });
  assert.equal(await text(page, "login-unsandboxed-live"), "2 sessions on this computer started before any login was on and run without the sandbox. Finish or stop them, then try again.");
  await page.locator(id("login-openai-consent")).check();
  assert.equal(await page.locator(id("login-openai-sign-in")).isDisabled(), true, "ticking the box does not enable it");
  await page.locator(id("login-unsandboxed-stop")).click();
  assert.equal((await callsOf(page, "stop_unsandboxed")).length, 0, "Stop them asks first");
  await ctx.shot(page, "unsandboxed");
  await page.locator(id("login-unsandboxed-stop-confirm")).click();
  assert.equal((await callsOf(page, "stop_unsandboxed")).length, 1);
  await page.locator(`${id("login-error")}:not(:empty)`).waitFor();
  assert.match(await text(page, "login-error"), /not yet/);
  await show(ctx, page, [login({ unsandboxed_live: 0 })]);
  assert.equal(await page.locator(id("login-openai-sign-in")).isDisabled(), false, "the box stays ticked and the button comes back when none are left");
  ctx.facts.unsandboxed_stop = true;
});

test("Settings shows one category and preserves the API key draft and focus across polls", async (ctx) => {
  const page = await ctx.page();
  await page.locator('[data-provider="deepseek"]').getByRole("button", { name: "Add key", exact: true }).click();
  await page.locator(id("key-input")).fill("draft-not-a-real-key");
  await page.evaluate(() => poll());
  assert.equal(await page.locator(id("key-input")).inputValue(), "draft-not-a-real-key");
  assert.equal(await page.evaluate(() => document.activeElement.id), "key");
  assert.equal(await page.locator("#connections-page").isVisible(), true);
  assert.equal(await page.locator("#computer-page").isVisible(), false);
  await page.getByRole("button", { name: "This computer", exact: true }).click();
  await page.locator("#computer-page").waitFor();
  assert.equal(await page.locator("#computer-page").isVisible(), true);
  assert.equal(await page.locator("#connections-page").isVisible(), false);
  assert.equal(await page.locator("#title").innerText(), "This computer");
  await page.getByRole("button", { name: "Connections", exact: true }).click();
  await page.locator("#connections-page").waitFor();
  assert.equal(await page.locator(id("key-input")).inputValue(), "draft-not-a-real-key");
  await ctx.shot(page, "settings-connections");
});

test("Settings opens fixed app sections and Back to tasks without another window", async (ctx) => {
  const page = await ctx.page();
  for (const [name, section] of [["Machines", "machines"], ["Permissions", "permissions"], ["Appearance", "general"]]) {
    await page.getByRole("button", { name, exact: true }).click();
    assert.deepEqual((await callsOf(page, "open_app_settings")).at(-1).args, { section });
  }
  await page.locator(id("open-main")).click();
  assert.equal((await callsOf(page, "open_main")).length, 1);
  assert.equal((await callsOf(page, "finish_onboarding")).length, 0);
});

test("leaving with an unsaved API key offers keep or explicit discard", async (ctx) => {
  const page = await ctx.page();
  await page.locator('[data-provider="deepseek"]').getByRole("button", { name: "Add key", exact: true }).click();
  await page.locator(id("key-input")).fill("draft-not-a-real-key");
  await page.locator(id("open-main")).click();
  assert.equal((await callsOf(page, "open_main")).length, 0);
  await page.locator(id("settings-keep-editing")).click();
  assert.equal(await page.locator(id("key-input")).inputValue(), "draft-not-a-real-key");
  assert.equal(await page.evaluate(() => document.activeElement.id), "key");
  await page.locator(id("open-main")).click();
  await page.locator(id("settings-discard-key")).click();
  assert.equal(await page.locator(id("key-input")).inputValue(), "");
  assert.equal((await callsOf(page, "open_main")).length, 1);
});

test("subscription readiness completes first run once without phone pairing or an API key", async (ctx) => {
  const page = await ctx.page("#onboarding");
  await show(ctx, page, [login({ state: "signed_in", sign_out_offered: true })]);
  assert.equal(await page.locator("#settings-navigation").isVisible(), false);
  assert.equal(await page.locator(id("lan-toggle")).isVisible(), false);
  assert.equal(await page.locator("#keys-section").isVisible(), false);
  assert.equal((await callsOf(page, "finish_onboarding")).length, 0);
  await page.evaluate(() => { window.__mock.status.onboarding = { complete: false, ready: true }; });
  await page.evaluate(() => poll());
  await page.evaluate(() => poll());
  assert.equal((await callsOf(page, "finish_onboarding")).length, 1);
  assert.equal((await callsOf(page, "pair_phone")).length, 0);
  assert.equal((await callsOf(page, "set_provider_key")).length, 0);
  assert.equal(await text(page, "onboarding-state"), "Ready. Opening your tasks…");
  await ctx.shot(page, "first-run-ready");
});

test("a ready first-run guide waits for an API key draft to be cleared", async (ctx) => {
  const page = await ctx.page("#onboarding");
  await show(ctx, page, [login({ state: "signed_in", sign_out_offered: true })]);
  await page.getByRole("button", { name: "Use an API key instead ›", exact: true }).click();
  await page.locator(id("key-input")).fill("draft-not-a-real-key");
  await page.evaluate(() => { window.__mock.status.onboarding.ready = true; });
  await page.evaluate(() => poll());
  assert.equal((await callsOf(page, "finish_onboarding")).length, 0);
  await page.locator("#key-cancel").click();
  await page.evaluate(() => poll());
  assert.equal((await callsOf(page, "finish_onboarding")).length, 1);
});

test("first run does not navigate away during an active consent or sign-in", async (ctx) => {
  const page = await ctx.page("#onboarding");
  await show(ctx, page, [login()]);
  await page.locator(id("login-openai-consent")).check();
  await page.evaluate(() => { window.__mock.status.onboarding.ready = true; });
  await page.evaluate(() => poll());
  assert.equal((await callsOf(page, "finish_onboarding")).length, 0);
  await page.evaluate(() => { window.__mock.holds.chatgpt_sign_in = true; });
  await page.locator(id("login-openai-sign-in")).click();
  await page.evaluate(() => poll());
  assert.equal((await callsOf(page, "finish_onboarding")).length, 0);
  await page.evaluate(() => window.__release("chatgpt_sign_in", { t: "done" }));
  await page.locator(id("onboarding-state")).filter({ hasText: "Opening your tasks" }).waitFor();
  assert.equal((await callsOf(page, "finish_onboarding")).length, 1);
});

test("everyday Settings stays open when a subscription is ready", async (ctx) => {
  const page = await ctx.page();
  await show(ctx, page, [login({ state: "signed_in", sign_out_offered: true })]);
  await page.evaluate(() => { window.__mock.status.onboarding.ready = true; });
  await page.evaluate(() => poll());
  assert.equal((await callsOf(page, "finish_onboarding")).length, 0);
  assert.equal(await page.locator("#title").innerText(), "Connections");
});

test("first-run opening failure is visible and retries only when requested", async (ctx) => {
  const page = await ctx.page("#onboarding");
  await page.evaluate(() => {
    window.__mock.replies.finish_onboarding = { __throw: "Computer is still connecting." };
    window.__mock.status.onboarding.ready = true;
  });
  await page.evaluate(() => poll());
  await page.locator("#onboarding-retry").waitFor();
  assert.equal(await text(page, "onboarding-state"), "Computer is still connecting.");
  await page.evaluate(() => poll());
  assert.equal((await callsOf(page, "finish_onboarding")).length, 1);
  await page.evaluate(() => { window.__mock.replies.finish_onboarding = null; });
  await page.locator("#onboarding-retry").click();
  assert.equal((await callsOf(page, "finish_onboarding")).length, 2);
});

test("chosen view-only access opens the task list without requesting a model connection", async (ctx) => {
  const page = await ctx.page("#onboarding");
  await page.evaluate(() => {
    window.__mock.status.credential = { t: "view", reason: { t: "chosen" } };
    window.__mock.status.onboarding.ready = true;
  });
  await page.evaluate(() => poll());
  assert.equal(await page.locator("#guide-title").innerText(), "View your tasks.");
  assert.equal((await callsOf(page, "finish_onboarding")).length, 1);
  assert.equal((await callsOf(page, "set_provider_key")).length, 0);
});

test("Settings categories and back control remain reachable in a 640 by 480 window", async (ctx) => {
  const page = await ctx.page();
  await page.setViewportSize({ width: 640, height: 480 });
  for (const name of ["Connections", "This computer", "Phone & access"]) {
    await page.getByRole("button", { name, exact: true }).click();
    await page.waitForFunction((heading) => document.getElementById("title").textContent === heading, name);
    assert.equal(await page.locator("#title").innerText(), name);
  }
  const back = await page.locator(id("open-main")).boundingBox();
  assert.ok(back && back.y >= 0 && back.y + back.height <= 480, JSON.stringify(back));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await ctx.shot(page, "settings-small");
});

test("saving an API key sends only the named native request and clears the field", async (ctx) => {
  const page = await ctx.page();
  await page.evaluate(() => { window.__mock.replies.set_provider_key = { t: "saved", provider: "deepseek" }; });
  await page.locator('[data-provider="deepseek"]').getByRole("button", { name: "Add key", exact: true }).click();
  await page.locator(id("key-input")).fill("not-a-real-provider-key");
  await page.locator(id("key-save")).click();
  await page.locator("#key-result").filter({ hasText: "Key saved for deepseek." }).waitFor();
  assert.deepEqual((await callsOf(page, "set_provider_key")).map((c) => c.args), [{ req: { provider: "deepseek", key: "not-a-real-provider-key" } }]);
  assert.equal(await page.locator(id("key-input")).inputValue(), "");
  assert.equal((await page.locator("body").innerText()).includes("not-a-real-provider-key"), false);
  assert.equal(await page.locator("#key-result").innerText(), "Key saved for deepseek.");
});

test("saved provider cards expose health and write-only replacement with confirmed deletion", async (ctx) => {
  const page = await ctx.page();
  await page.evaluate(() => { window.__mock.status.keys = [{ provider: "deepseek", set: true, health: "billing" }, { provider: "openrouter", set: false, health: "unchecked" }]; });
  await page.evaluate(() => poll());
  const deepseek = page.locator('[data-testid="provider-card"][data-provider="deepseek"]');
  const openrouter = page.locator('[data-testid="provider-card"][data-provider="openrouter"]');
  assert.equal(await deepseek.getByText("Billing needs attention", { exact: true }).count(), 1);
  assert.equal(await openrouter.getByText("No key saved", { exact: true }).count(), 1);
  assert.equal(await page.locator(id("key-input")).isVisible(), false);
  await deepseek.getByRole("button", { name: "Update key", exact: true }).click();
  assert.equal(await page.locator(id("key-input")).inputValue(), "");
  assert.equal(await page.locator(id("key-input")).getAttribute("type"), "password");
  assert.equal(await page.getByRole("button", { name: /reveal|copy key|show key/i }).count(), 0);
  await page.locator("#key-cancel").click();
  await deepseek.getByRole("button", { name: "Delete key", exact: true }).click();
  assert.equal((await callsOf(page, "delete_provider_key")).length, 0);
  await deepseek.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal((await callsOf(page, "delete_provider_key")).length, 0);
  await deepseek.getByRole("button", { name: "Delete key", exact: true }).click();
  await page.evaluate(() => { window.__mock.replies.delete_provider_key = { t: "deleted", provider: "deepseek" }; window.__mock.status.keys[0] = { provider: "deepseek", set: false, health: "unchecked" }; });
  await deepseek.getByTestId("key-delete-confirm").click();
  await page.getByText("DeepSeek key deleted.", { exact: true }).waitFor();
  assert.deepEqual((await callsOf(page, "delete_provider_key")).map((call) => call.args), [{ req: { provider: "deepseek" } }]);
  await deepseek.getByRole("button", { name: "Add key", exact: true }).waitFor();
  await ctx.shot(page, "provider-keys");
});

test("provider deletion failure keeps controls available and does not invent missing state", async (ctx) => {
  const page = await ctx.page();
  await page.evaluate(() => { window.__mock.status.keys = [{ provider: "deepseek", set: true, health: "ready" }]; window.__mock.replies.delete_provider_key = { t: "rejected", reason: "Could not delete provider key." }; });
  await page.evaluate(() => poll());
  await page.getByRole("button", { name: "Delete key", exact: true }).click();
  await page.getByTestId("key-delete-confirm").click();
  await page.getByText("Could not delete provider key.", { exact: true }).waitFor();
  assert.equal(await page.getByText("Key active", { exact: true }).count(), 1);
  assert.equal(await page.getByTestId("key-delete-confirm").isEnabled(), true);
});

test("first-run credential recovery stays visible and preserves the entered code during polling", async (ctx) => {
  const page = await ctx.page("#onboarding");
  await page.evaluate(() => {
    window.__mock.status.credential = { t: "needs_code", reason: "Connect this computer with a code." };
    window.__mock.status.onboarding.ready = false;
  });
  await page.evaluate(() => poll());
  await page.locator(id("claim-code-input")).fill("1234 567");
  await page.evaluate(() => poll());
  assert.equal(await page.locator("#credential-section").isVisible(), true);
  assert.equal(await page.locator(id("claim-code-input")).inputValue(), "1234 567");
  assert.equal(await page.evaluate(() => document.activeElement.id), "claim-code");
  assert.equal((await callsOf(page, "finish_onboarding")).length, 0);
});

test("pending sign-out blocks Back and app Settings navigation and preserves a failure", async (ctx) => {
  const page = await ctx.page();
  await show(ctx, page, [login({ state: "signed_in", sign_out_offered: true })]);
  await page.evaluate(() => { window.__mock.holds.chatgpt_sign_out = true; });
  await page.locator(id("login-openai-sign-out")).click();
  await page.locator(id("login-openai-sign-out-confirm")).click();
  await page.locator(id("open-main")).click();
  await page.getByRole("button", { name: "Appearance", exact: true }).click();
  assert.equal((await callsOf(page, "open_main")).length, 0);
  assert.equal((await callsOf(page, "open_app_settings")).length, 0);
  await page.evaluate(() => window.__reject("chatgpt_sign_out", "Sign-out could not reach this computer."));
  await page.locator(id("login-error")).filter({ hasText: "Sign-out could not reach this computer." }).waitFor();
  assert.equal(await page.locator("#connections-page").isVisible(), true);
  await page.locator(id("open-main")).click();
  assert.equal((await callsOf(page, "open_main")).length, 1);
});

test("first run cannot auto-finish during sign-out or hide its error", async (ctx) => {
  const page = await ctx.page("#onboarding");
  await show(ctx, page, [login({ state: "signed_in", sign_out_offered: true })]);
  await page.evaluate(() => { window.__mock.holds.chatgpt_sign_out = true; });
  await page.locator(id("login-openai-sign-out")).click();
  await page.locator(id("login-openai-sign-out-confirm")).click();
  await page.evaluate(() => { window.__mock.status.onboarding.ready = true; });
  await page.evaluate(() => poll());
  assert.equal((await callsOf(page, "finish_onboarding")).length, 0);
  await page.evaluate(() => window.__reject("chatgpt_sign_out", "Sign-out failed; try again."));
  await page.locator(id("login-error")).filter({ hasText: "Sign-out failed; try again." }).waitFor();
  await page.evaluate(() => poll());
  assert.equal((await callsOf(page, "finish_onboarding")).length, 0);
  await page.locator("#onboarding-retry").click();
  assert.equal((await callsOf(page, "finish_onboarding")).length, 1);
});

test("the first-run frame is neutral until native connection status is available", async (ctx) => {
  const page = await ctx.page("#onboarding", true);
  assert.equal(await page.locator("#settings-navigation").isVisible(), false);
  assert.equal(await page.locator("#keys-section").isVisible(), false);
  assert.equal(await page.locator("#credential-section").isVisible(), false);
  assert.equal(await page.locator("#onboarding-state").isVisible(), false);
  assert.equal(await page.locator("#onboarding-state").textContent(), "Checking connections on this computer…");
  await page.evaluate((offer) => {
    window.__mock.status.logins = [offer];
    window.__mock.holds.desktop_status = false;
    window.__release("desktop_status", JSON.parse(JSON.stringify(window.__mock.status)));
  }, login({ state: "signed_in", sign_out_offered: true }));
  await row(page).waitFor();
  assert.equal(await page.locator("#keys-section").isVisible(), false);
  assert.equal((await callsOf(page, "finish_onboarding")).length, 0);
});

test("an existing first-run retry cannot clear a pending sign-out action", async (ctx) => {
  const page = await ctx.page("#onboarding");
  await show(ctx, page, [login({ state: "signed_in", sign_out_offered: true })]);
  await page.evaluate(() => {
    window.__mock.replies.finish_onboarding = { __throw: "Computer is still connecting." };
    window.__mock.status.onboarding.ready = true;
  });
  await page.evaluate(() => poll());
  await page.locator("#onboarding-retry").waitFor();
  assert.equal((await callsOf(page, "finish_onboarding")).length, 1);
  await page.evaluate(() => { window.__mock.holds.chatgpt_sign_out = true; });
  await page.locator(id("login-openai-sign-out")).click();
  await page.locator(id("login-openai-sign-out-confirm")).click();
  await page.locator("#onboarding-retry").evaluate((button) => button.dispatchEvent(new Event("click", { bubbles: true })));
  assert.equal((await callsOf(page, "finish_onboarding")).length, 1);
  assert.equal(await page.locator("#onboarding-retry").isDisabled(), true);
  await page.evaluate(() => window.__reject("chatgpt_sign_out", "Sign-out is still unavailable."));
  await page.locator(id("login-error")).filter({ hasText: "Sign-out is still unavailable." }).waitFor();
  assert.equal(await page.locator("#onboarding-retry").isEnabled(), true);
  assert.equal((await callsOf(page, "finish_onboarding")).length, 1);
  await page.evaluate(() => { window.__mock.replies.finish_onboarding = null; });
  await page.locator("#onboarding-retry").click();
  assert.equal((await callsOf(page, "finish_onboarding")).length, 2);
});

test("saved light appearance is applied before desktop status resolves", async (ctx) => {
  const page = await ctx.page("?theme=light#connections", true);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(241, 245, 246)");
  await page.evaluate(() => { window.__mock.status.appearance.style = "light"; window.__release("desktop_status", window.__mock.status); });
  await page.locator("#header-status").filter({ hasText: "This computer is connected" }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
});

test("system appearance follows OS changes while native status is still pending", async (ctx) => {
  const page = await ctx.page("?theme=system#connections", true);
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  assert.equal((await calls(page)).length, 0);
});

test("bundled Settings applies the complete canonical appearance before revealing", async (ctx) => {
  const page = await ctx.page("?theme=light#connections", true);
  assert.equal(await page.evaluate(() => document.documentElement.hidden), false);
  assert.equal(await page.locator("body").isVisible(), false);
  await page.evaluate(() => {
    window.__mock.status.appearance = { style: "quiet", textSize: "largest", spacing: "compact" };
    window.__release("desktop_status", window.__mock.status);
  });
  await page.evaluate(() => AppAppearance.ready);
  assert.deepEqual(await page.evaluate(() => ({ hidden: document.documentElement.hidden, preset: document.documentElement.dataset.preset, textSize: document.documentElement.dataset.textSize, spacing: document.documentElement.dataset.spacing })), { hidden: false, preset: "quiet", textSize: "largest", spacing: "compact" });
  assert.equal(await page.locator("#appearance-status").isHidden(), true);
  assert.equal(await page.locator("body").isVisible(), true);
});

test("bundled Settings reveals a basic theme after timeout and recovers from the next canonical status", async (ctx) => {
  const page = await ctx.page("?theme=dark#connections", true);
  await page.evaluate(() => AppAppearance.ready);
  assert.equal(await page.locator("body").isVisible(), true);
  assert.match(await page.locator("#appearance-status").textContent(), /Showing the basic theme/);
  await page.evaluate(() => {
    window.__mock.status.appearance = { style: "quiet", textSize: "largest", spacing: "compact" };
    window.__mock.holds.desktop_status = false;
    window.__release("desktop_status", window.__mock.status);
  });
  await page.evaluate(() => poll());
  assert.deepEqual(await page.evaluate(() => AppAppearance.current()), { style: "quiet", textSize: "largest", spacing: "compact" });
  assert.equal(await page.locator("#appearance-status").isHidden(), true);
  assert.equal(await page.locator("#settings-navigation").isVisible(), true);
});


test("pending native Settings paints its dark canvas while keeping content unavailable", async (ctx) => {
  const page = await ctx.page("?theme=dark#connections", true);
  const pixel = PNG.sync.read(await page.screenshot({ clip: { x: 10, y: 10, width: 1, height: 1 } }));
  assert.deepEqual([...pixel.data], [9, 16, 16, 255], "pending Settings must paint the dark canvas, never white");
  assert.equal(await page.locator("body").isVisible(), false);
  assert.equal(await page.getByRole("button", { name: "Appearance", exact: true }).count(), 0);
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
  await page.evaluate(() => window.__release("desktop_status", window.__mock.status));
  await page.evaluate(() => AppAppearance.ready);
  assert.equal(await page.locator("body").isVisible(), true);
  assert.equal(await page.getByRole("button", { name: "Appearance", exact: true }).count(), 1);
});

test("a disabled switch looks unavailable next to an enabled one", async (ctx) => {
  const page = await ctx.page();
  await page.getByRole("button", { name: "Phone & access", exact: true }).click();
  const viewOnly = page.locator("label.switch", { hasText: "View only on this computer" });
  await viewOnly.waitFor();
  const look = (label) => label.evaluate((l) => ({ disabled: l.querySelector("input").disabled, color: getComputedStyle(l).color }));
  const [off, on] = [await look(viewOnly), await look(page.locator("label.switch", { hasText: "Listen on the local network" }))];
  assert.deepEqual([off.disabled, on.disabled], [true, false]);
  assert.notEqual(off.color, on.color, "the disabled switch's label is muted");
});

// The Claude login (docs/CLAUDE-PLAN-LOGIN.md §7.3): Claude Code's own sign-in, in every Rótulo preset.
const claude = (o = {}) => ({ provider: "anthropic", state: "signed_out", sign_in: { t: "idle" }, used_by: ["claude-code"], unsandboxed_live: 0, sign_out_offered: false, ...o });
const claudeRow = (page) => page.locator(id("login-anthropic"));

async function showClaude(page, logins, replies = {}) {
  await page.evaluate(([l, r]) => {
    window.__mock.status.logins = l;
    Object.assign(window.__mock.replies, r);
  }, [logins, replies]);
  await page.evaluate(() => poll());
  await claudeRow(page).waitFor();
  return claudeRow(page).getAttribute("data-view");
}

test("the Claude row signs in through Terminal, checks, and signs out with a confirm", async (ctx) => {
  const page = await ctx.page();
  const L = ctx.labels.anthropic;
  assert.equal(await showClaude(page, [login(), claude()], { claude_sign_in: { t: "done" }, set_login: { kind: "ok", revoke_failed: false } }), "signed_out");
  assert.equal(await claudeRow(page).locator("h3").innerText(), L.title);
  assert.equal(await text(page, "login-anthropic-say"), L.intro);
  assert.equal(await page.locator(id("login-anthropic-consent")).count(), 0, "no consent box: the app holds nothing");
  assert.equal(await page.locator(id("login-anthropic-sign-in")).innerText(), L.button);
  await page.locator(id("login-anthropic-sign-in")).click();
  await page.locator(id("login-anthropic-terminal")).waitFor();
  assert.equal(await text(page, "login-anthropic-terminal"), L.sign_in_note);
  assert.deepEqual((await callsOf(page, "claude_sign_in")).map((c) => c.args), [{}]);
  assert.equal((await callsOf(page, "chatgpt_sign_in")).length, 0);
  assert.equal((await callsOf(page, "open_link")).length, 0, "the window opens no address for it");
  await page.locator(id("login-anthropic-check")).click();
  await page.waitForFunction(() => window.__calls.some((c) => c.cmd === "set_login"));
  assert.deepEqual((await callsOf(page, "set_login")).at(-1).args, { req: { provider: "anthropic", action: { kind: "check" } } });

  assert.equal(await showClaude(page, [login(), claude({ state: "signed_in", sign_out_offered: true })]), "signed_in");
  assert.equal(await claudeRow(page).locator("p").first().innerText(), L.signed_in.replace("{used_by}", "Claude Code"));
  assert.equal(await page.locator(id("login-anthropic-excluded")).count(), 0);
  await page.locator(id("login-anthropic-manage")).click();
  await page.waitForFunction(() => window.__calls.some((c) => c.cmd === "open_link"));
  assert.deepEqual((await callsOf(page, "open_link")).at(-1).args, { req: { link: "manage_claude" } });
  await page.locator(id("login-anthropic-sign-out")).click();
  assert.equal(await page.locator(id("login-anthropic-sign-out-panel")).locator("p").innerText(), L.sign_out_note);
  await page.locator(id("login-anthropic-sign-out-confirm")).click();
  await page.waitForFunction(() => window.__calls.filter((c) => c.cmd === "set_login").length === 2);
  assert.deepEqual((await callsOf(page, "set_login")).at(-1).args, { req: { provider: "anthropic", action: { kind: "sign_out" } } });
  assert.equal((await callsOf(page, "chatgpt_sign_out")).length, 0, "the ChatGPT sign-in is untouched");
});

test("the Claude row names each state, and the ChatGPT exclusion", async (ctx) => {
  const page = await ctx.page();
  const L = ctx.labels.anthropic;
  for (const [state, words] of [["not_eligible", L.not_eligible], ["expired", L.expired]]) {
    assert.equal(await showClaude(page, [claude({ state })]), state);
    assert.equal(await text(page, "login-anthropic-say"), words, state);
    assert.equal(await page.locator(id("login-anthropic-sign-in")).isVisible(), true, state);
  }
  assert.equal(await showClaude(page, [claude({ state: "unavailable" })]), "unavailable");
  assert.equal(await claudeRow(page).locator("p").first().innerText(), L.unavailable);
  assert.equal(await showClaude(page, [claude({ state: "unavailable", used_by: [] })]), "no_claude");
  assert.equal(await claudeRow(page).locator("p").first().innerText(), L.no_claude);
  assert.equal(await showClaude(page, [claude({ state: "no_sandbox" })]), "no_sandbox");
  assert.equal(await showClaude(page, [login({ state: "signed_in", sign_out_offered: true }), claude({ state: "signed_in", sign_out_offered: true })]), "signed_in");
  assert.equal(await text(page, "login-anthropic-excluded"), L.excludes_other_login, "a ChatGPT grant keeps Claude-plan sessions from running");
  assert.equal(await showClaude(page, [claude()], { claude_sign_in: { t: "refused", why: "no_sandbox" } }), "signed_out");
  await page.locator(id("login-anthropic-sign-in")).click();
  await page.locator(id("login-anthropic-failure")).waitFor();
  assert.equal(await page.locator(id("login-anthropic-failure")).getAttribute("data-why"), "no_sandbox");
});

for (const preset of ["original", "quiet", "low-light"]) {
  test(`the Claude row reads in the ${preset} preset`, async (ctx) => {
    const page = await ctx.page("", true);
    await page.evaluate((p) => {
      window.__mock.status.appearance = { style: p, textSize: "normal", spacing: "comfortable" };
      window.__mock.holds.desktop_status = false;
      window.__release("desktop_status", window.__mock.status);
    }, preset);
    await page.waitForFunction((p) => document.documentElement.dataset.preset === p, preset);
    for (const [state, o] of [["signed_out", {}], ["signed_in", { sign_out_offered: true }]]) {
      assert.equal(await showClaude(page, [login({ state: "signed_out" }), claude({ state, ...o })]), state);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.preset), preset);
      const look = await claudeRow(page).evaluate((row) => {
        const rgb = (c) => (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
        const lum = ([r, g, b]) => [r, g, b].map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
        let bg = null;
        for (let el = row; el && !bg; el = el.parentElement) {
          const c = getComputedStyle(el).backgroundColor;
          if (c && !c.includes("rgba(0, 0, 0, 0)") && c !== "transparent") bg = c;
        }
        const ratio = (fg) => {
          const [a, b] = [lum(rgb(fg)), lum(rgb(bg ?? "rgb(255,255,255)"))].sort((x, y) => y - x);
          return (a + 0.05) / (b + 0.05);
        };
        const p = row.querySelector("p");
        const h3 = row.querySelector("h3");
        const buttons = [...row.querySelectorAll("button")].map((b) => ({ text: b.innerText, w: b.getBoundingClientRect().width, h: b.getBoundingClientRect().height }));
        return { text: ratio(getComputedStyle(p).color), title: ratio(getComputedStyle(h3).color), buttons };
      });
      assert.ok(look.text >= 4.5, `${preset} ${state}: body text contrast ${look.text.toFixed(2)}`);
      assert.ok(look.title >= 4.5, `${preset} ${state}: title contrast ${look.title.toFixed(2)}`);
      assert.ok(look.buttons.length >= 1 && look.buttons.every((b) => b.w > 0 && b.h >= 24), `${preset} ${state}: ${JSON.stringify(look.buttons)}`);
      await ctx.shot(page, `claude-${preset}-${state}`);
    }
  });
}

// ---------- Cloud compute (docs/CLOUDFLARE-COMPUTE.md) ----------

const A = "0123456789abcdef0123456789abcdef";
const cfBase = { state: "off", account: null, relay: null, machines: [], limits: { max_machines: 1, idle_stop_min: 10, monthly_hours: 20, instance: "basic" }, usage: { month: "2026-11", minutes: 0 }, live: null, template_url: "https://dash.cloudflare.com/?to=/:account/api-tokens", tokens_page: "https://dash.cloudflare.com/?to=/:account/api-tokens", setup_available: true };
const cfConnected = { ...cfBase, state: "connected", account: { id: A, name: "Ada's account", connected_at: "2026-11-28T00:00:00Z" } };
const cfDeployed = { ...cfConnected, relay: { worker: "alethio-compute", url: "https://alethio-compute.ada.workers.dev", image: "x" }, machines: [{ n: 1, node: "node:01JCF00000000000000000000A", name: "Cloudflare 1", on: false, off_reason: null, token_sha256: "" }], usage: { month: "2026-11", minutes: 90 } };

/** The Cloudflare command's mock: `status` answers `cf`, every other action `answers[action]`. */
async function cfShow(page, cf, answers = {}) {
  await page.evaluate(([c, a]) => {
    window.__cf = c;
    window.__mock.replies.cloudflare = (args) => (args.req.action === "status" ? window.__cf : a[args.req.action] ?? { ok: true });
  }, [cf, answers]);
  await page.evaluate(() => cfPoll());
  await page.locator(id("cloudflare-section")).waitFor();
}
const cfCalls = async (page) => (await callsOf(page, "cloudflare")).map((c) => c.args.req).filter((r) => r.action !== "status");

test("cloud compute is hidden until the shell answers, and off offers only Connect", async (ctx) => {
  const page = await ctx.page();
  await page.evaluate(() => cfPoll());
  assert.equal(await page.locator(id("cloudflare-section")).isHidden(), true, "no answer, no card");
  await cfShow(page, cfBase);
  assert.equal(await page.locator(id("cf-connect-form")).isVisible(), true);
  assert.equal(await page.locator(id("cf-setup")).count(), 0);
  await page.locator(id("cf-template")).click();
  assert.deepEqual(await cfCalls(page), [{ action: "open_link", link: "template" }], "the window names the link, never a URL");
});

test("connect sends the account and token once, clears the field, and names a refusal", async (ctx) => {
  const page = await ctx.page();
  await cfShow(page, cfBase, { connect: { refused: { why: "missing_permission", missing: "Workers Containers Write" } } });
  await page.locator(id("cf-account")).fill(A);
  await page.locator(id("cf-token")).fill("cf-secret-token");
  await page.locator(id("cf-connect")).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="cloudflare-error"]').textContent.length > 0);
  assert.match(await text(page, "cloudflare-error"), /lacks Workers Containers Write/);
  assert.equal(await page.locator(id("cf-token")).inputValue(), "", "the token never stays in the page");
  assert.deepEqual((await cfCalls(page)).at(-1), { action: "connect", account: A, token: "cf-secret-token" });
  assert.equal(await page.evaluate(() => document.body.innerText.includes("cf-secret-token")), false);
});

test("connected without a machine: the cost note, and setup needs a key to send", async (ctx) => {
  const page = await ctx.page();
  await page.evaluate(() => (window.__mock.status.keys = [{ provider: "deepseek", set: true, health: "ready" }, { provider: "openrouter", set: false }]));
  await page.evaluate(() => poll());
  await cfShow(page, cfConnected, { setup: { worker: "alethio-compute", url: "https://alethio-compute.ada.workers.dev", machines: [] } });
  assert.match(await text(page, "cf-account-line"), /Ada's account/);
  assert.match(await text(page, "cf-cost-note"), /Workers Paid.*10 idle minutes.*20 hours/s);
  assert.equal(await page.locator(id("cf-send-openrouter")).count(), 0, "only keys that are saved can be sent");
  await page.locator(id("cf-setup")).click();
  assert.match(await text(page, "cloudflare-error"), /at least one key/);
  assert.deepEqual(await cfCalls(page), []);
  await page.locator(id("cf-send-deepseek")).check();
  await page.locator(id("cf-setup")).click();
  await page.waitForFunction(() => document.querySelector("#cloudflare-notice").textContent.includes("ready"));
  assert.deepEqual(await cfCalls(page), [{ action: "setup", machines: 1, providers: ["deepseek"] }]);
});

test("a deployed machine: the switch, its states, the hours, teardown and disconnect confirm first", async (ctx) => {
  const page = await ctx.page();
  await cfShow(page, cfDeployed);
  assert.equal(await page.locator(id("cf-machine-1")).getAttribute("data-state"), "off");
  assert.match(await page.locator(id("cf-limits")).innerText(), /1\.5 of 20 hours/);
  await page.locator(id("cf-machine-1-toggle")).click();
  await page.waitForFunction(() => window.__calls.some((c) => c.cmd === "cloudflare" && c.args.req.action === "machine"));
  assert.deepEqual((await cfCalls(page)).at(-1), { action: "machine", n: 1, on: true });
  await cfShow(page, { ...cfDeployed, machines: [{ ...cfDeployed.machines[0], on: true }], live: { bridge: "connected", at: "x", running: [1] } });
  assert.equal(await page.locator(id("cf-machine-1")).getAttribute("data-state"), "on");
  await cfShow(page, { ...cfDeployed, machines: [{ ...cfDeployed.machines[0], off_reason: "monthly_budget" }] });
  assert.match(await page.locator(id("cf-machine-1")).innerText(), /this month's hours are used/);
  const before = (await cfCalls(page)).length;
  await page.locator(id("cf-teardown")).click();
  assert.equal((await cfCalls(page)).length, before, "teardown asks first");
  assert.match(await page.locator(id("cf-confirm-teardown")).innerText(), /alethio-compute/);
  await page.locator(id("cf-teardown-confirm")).click();
  assert.deepEqual((await cfCalls(page)).at(-1), { action: "teardown" });
  await page.locator(id("cf-disconnect")).click();
  assert.match(await page.locator(id("cf-confirm-disconnect")).innerText(), /stays in your account/);
  await page.locator(id("cf-disconnect-cancel")).click();
  assert.equal(await page.locator(id("cf-confirm-disconnect")).count(), 0);
});

test("a machine removed from Alethio says so, and teardown and setup name what stays in Machines", async (ctx) => {
  const page = await ctx.page();
  await cfShow(page, { ...cfDeployed, machines: [{ ...cfDeployed.machines[0], off_reason: "removed" }] }, { teardown: { not_removed: ["Cloudflare 1"] } });
  assert.match(await page.locator(id("cf-machine-1")).innerText(), /Off: removed from your machines; run Remove and set up again to use it/);
  await page.locator(id("cf-teardown")).click();
  await page.locator(id("cf-teardown-confirm")).click();
  await page.waitForFunction(() => document.querySelector("#cloudflare-notice").textContent.length > 0);
  assert.equal(await page.locator("#cloudflare-notice").innerText(), "Removed from your Cloudflare account. Could not remove Cloudflare 1 from your machines; remove it in Machines.");
  await page.evaluate(() => {
    window.__mock.status.keys = [{ provider: "deepseek", set: true, health: "ready" }];
  });
  await page.evaluate(() => poll());
  await cfShow(page, cfConnected);
  await page.evaluate(() => {
    window.__mock.replies.cloudflare = (args) => (args.req.action === "status" ? window.__cf : Promise.reject(new Error("wrangler deploy failed")));
  });
  await page.locator(id("cf-send-deepseek")).check();
  await page.locator(id("cf-setup")).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="cloudflare-error"]').textContent.includes("failed"));
  // The node knows whether a machine was enrolled before the failure and says so itself.
  assert.equal(await text(page, "cloudflare-error"), "wrangler deploy failed");
});

for (const style of ["original", "quiet", "low-light"])
  test(`the cloud compute card in the ${style} preset: visible text, no overflow at 640 px`, async (ctx) => {
    const page = await ctx.page("#connections", true);
    await page.evaluate((s) => {
      window.__mock.status.appearance = { style: s, textSize: "normal", spacing: "comfortable" };
      window.__mock.status.keys = [{ provider: "deepseek", set: true, health: "ready" }];
      window.__mock.holds.desktop_status = false;
      window.__release("desktop_status", window.__mock.status);
    }, style);
    await page.evaluate(() => AppAppearance.ready);
    await page.evaluate(() => poll());
    assert.equal(await page.evaluate(() => document.documentElement.dataset.preset), style);
    for (const [label, cf] of [["off", cfBase], ["connected", cfConnected], ["deployed", { ...cfDeployed, machines: [{ ...cfDeployed.machines[0], on: true }], live: { bridge: "connected", at: "x", running: [1] } }]]) {
      await cfShow(page, cf);
      const card = page.locator(id("cloudflare-section"));
      await card.scrollIntoViewIfNeeded();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${label}: no horizontal scroll`);
      const colors = await card.evaluate((el) => {
        const c = getComputedStyle(el);
        const p = getComputedStyle(el.querySelector("p"));
        return { bg: c.backgroundColor, fg: p.color };
      });
      assert.notEqual(colors.bg, colors.fg, `${label}: text differs from its card`);
      await ctx.shot(card, `cloudflare-${style}-${label}`);
    }
  });
