import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import type { LoginState } from "@alethio/protocol";
import { NODE, SESSION_ULID } from "../../../packages/protocol/ts/test/events.ts";
import { CREATE, CREATED, checked, chips, created, group, NODE_B, node, PLAN, REFUSED, set, signedIn, start, text } from "./login-fixtures.ts";
import { me } from "./fixtures.ts";
import { bundle, launch, open, type Api, type Bundle } from "./pwa.ts";

let browser: Browser;
let b: Bundle;
before(async () => {
  [browser, b] = await Promise.all([launch(), bundle()]);
});
after(() => browser.close());

async function newTask(api: Omit<Api, "me">, path = "/new") {
  const s = await open(browser, b, { me: me("desktop_phone_only"), reply: REFUSED, ...api }, path);
  await s.page.getByTestId("pick-model").waitFor();
  return s;
}

test("models are grouped by source", async () => {
  const s = await newTask({ nodes: [node({ gateway: { "deepseek-flash": true, "openrouter/qwen3-coder": false }, logins: signedIn() })] });
  assert.deepEqual(await s.page.locator("[data-testid=model-group]").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.source)), ["gateway", "openai"]);
  assert.deepEqual(await chips(s.page, "gateway"), ["deepseek-flash", "openrouter/qwen3-coder"]);
  assert.deepEqual(await chips(s.page, "openai"), ["gpt-5-codex", "gpt-5"]);
  assert.equal(await s.page.locator("[data-testid=model-group-reason][data-reason=no_key]").count(), 1);
  assert.equal(await group(s.page, "gateway").locator("[data-value='openrouter/qwen3-coder']").isDisabled(), true);
  await s.close();
});

test("codex, pi and dsh show the ChatGPT group with the picker note", async () => {
  const s = await newTask({ nodes: [node({ logins: signedIn() })] });
  for (const h of ["codex", "pi", "dsh"]) {
    await s.page.locator(`[data-testid=pick-harness] [data-value=${h}]`).click();
    assert.equal(await group(s.page, "openai").locator(".group-title").textContent(), "Your ChatGPT plan", h);
    assert.equal(await group(s.page, "openai").getByTestId("model-group-note").textContent(), "Using ChatGPT plan", h);
  }
  await s.page.locator("[data-testid=pick-harness] [data-value=claude-code]").click();
  assert.equal(await group(s.page, "openai").count(), 0, "a harness outside the login policy has no plan group");
  assert.equal(await group(s.page, "gateway").count(), 1);
  await s.close();
});

test("the same slug can show in two groups", async () => {
  const s = await newTask({ nodes: [node({ gateway: { "gpt-5": true }, logins: signedIn("signed_in", ["gpt-5"]) })] });
  assert.deepEqual([await chips(s.page, "gateway"), await chips(s.page, "openai")], [["gpt-5"], ["gpt-5"]]);
  assert.deepEqual(await checked(s.page), ["gateway:gpt-5"]);
  await group(s.page, "openai").locator("[data-value=gpt-5]").click();
  assert.deepEqual(await checked(s.page), ["openai:gpt-5"]);
  await s.close();
});

test("each login state shows its reason and cannot be picked", async () => {
  const one: [LoginState, string][] = [
    ["signed_out", "Sign in on laptop's Alethio window"],
    ["expired", "Sign-in expired on laptop"],
    ["not_eligible", "ChatGPT plan usage is not available for this account. Check Usage in your ChatGPT settings."],
    ["unavailable", "No models available on laptop right now"],
    ["no_sandbox", "Not available on Linux yet"],
    ["sandbox_failed", "The sandbox check failed on laptop"],
  ];
  for (const [state, words] of one) {
    const s = await newTask({ nodes: [node({ logins: signedIn(state) })] });
    const g = group(s.page, "openai");
    assert.equal(await g.getAttribute("data-enabled"), "false", state);
    assert.equal(await g.locator("[data-testid=model-group-reason]").getAttribute("data-reason"), state);
    assert.equal(await g.locator("[data-testid=model-group-reason]").textContent(), words, state);
    assert.equal(await g.locator("[data-value]").count(), 0, `${state} offers no chip`);
    assert.deepEqual(await checked(s.page), ["gateway:deepseek-flash"], state);
    await s.close();
  }
  const two = [node({ name: "laptop", logins: signedIn("signed_out") }), node({ id: NODE_B, name: "desk", logins: signedIn("signed_out") })];
  const several = await newTask({ nodes: two });
  await several.page.locator("[data-testid=new-task-node] [data-value=any]").click();
  assert.equal(await group(several.page, "openai").locator("[data-testid=model-group-reason]").textContent(), "Sign in on one of your computers");
  await several.page.locator(`[data-testid=new-task-node] [data-value="${NODE_B}"]`).click();
  assert.equal(await group(several.page, "openai").locator("[data-testid=model-group-reason]").textContent(), "Not signed in on desk");
  await several.close();
});

test("the default is the last used, else gateway, else login", async () => {
  const both = [node({ logins: signedIn() })];
  const plain = await newTask({ nodes: both });
  assert.deepEqual(await checked(plain.page), ["gateway:deepseek-flash"], "no last: the first gateway model");
  await set(plain.page, "alethio.model.codex", JSON.stringify({ source: "openai", model: "gpt-5" }));
  await plain.page.reload();
  await plain.page.getByTestId("pick-model").waitFor();
  assert.deepEqual(await checked(plain.page), ["openai:gpt-5"], "the last used, while it is still offered");
  await set(plain.page, "alethio.model.codex", JSON.stringify({ source: "openai", model: "gpt-4" }));
  await plain.page.reload();
  await plain.page.getByTestId("pick-model").waitFor();
  assert.deepEqual(await checked(plain.page), ["gateway:deepseek-flash"], "a last used that is gone falls back to the gateway");
  await plain.close();

  const off = await newTask({ nodes: [node({ logins: signedIn("expired") })] });
  await set(off.page, "alethio.model.codex", JSON.stringify({ source: "openai", model: "gpt-5" }));
  await off.page.reload();
  await off.page.getByTestId("pick-model").waitFor();
  assert.deepEqual(await checked(off.page), ["gateway:deepseek-flash"], "a last used whose group is off falls back too");
  await off.close();

  const keyless = await newTask({ nodes: [node({ gateway: { "openrouter/qwen3-coder": false }, logins: signedIn() })] });
  assert.deepEqual(await checked(keyless.page), ["openai:gpt-5-codex"], "no gateway model can be called: the first login model");
  await keyless.close();

  const used = await newTask({ nodes: both, reply: CREATED });
  await group(used.page, "openai").locator("[data-value=gpt-5]").click();
  await set(used.page, "alethio.first-use.openai", "1");
  await start(used.page);
  await used.page.waitForURL(`**/s/${SESSION_ULID}`);
  assert.equal(await used.page.evaluate(() => localStorage.getItem("alethio.model.codex")), JSON.stringify({ source: "openai", model: "gpt-5" }), "a created session is remembered per harness");
  await used.close();
});

test("the first plan session asks for confirmation once per device, with first_use_body and first_use_ok", async () => {
  const s = await newTask({ nodes: [node({ logins: signedIn() })] });
  await group(s.page, "openai").locator("[data-value=gpt-5-codex]").click();
  await start(s.page);
  const box = s.page.getByTestId("login-first-use");
  await box.waitFor();
  assert.equal(await box.locator("h3").textContent(), "You're using your ChatGPT plan");
  assert.match((await box.textContent())!, /Eligible usage in this app uses your ChatGPT plan\./);
  assert.match((await box.textContent())!, /Your ChatGPT plan pays\. Its limits are shared with your other ChatGPT apps\./);
  assert.equal(await s.page.getByTestId("login-first-use-confirm").textContent(), "Got it");
  assert.equal(created(s.seen).length, 0, "nothing is sent before the person confirms");
  await s.page.getByTestId("login-first-use-confirm").click();
  await s.page.getByRole("alert").waitFor();
  assert.equal(created(s.seen).length, 1);
  assert.deepEqual((created(s.seen)[0]!.body as { source: unknown }).source, PLAN);

  await s.page.reload();
  await s.page.getByTestId("pick-model").waitFor();
  await group(s.page, "openai").locator("[data-value=gpt-5-codex]").click();
  await start(s.page);
  await s.page.getByRole("alert").waitFor();
  assert.equal(await s.page.getByTestId("login-first-use").count(), 0, "the same device is not asked again");
  assert.equal(created(s.seen).length, 2);

  const gateway = await newTask({ nodes: [node({ logins: signedIn() })] });
  await start(gateway.page);
  await gateway.page.getByRole("alert").waitFor();
  assert.equal(await gateway.page.getByTestId("login-first-use").count(), 0, "a gateway session never asks");
  await s.close();
  await gateway.close();
});

test("the body carries the source", async () => {
  const gateway = await newTask({ nodes: [node({ logins: signedIn() })] });
  await start(gateway.page);
  await gateway.page.getByRole("alert").waitFor();
  const g = created(gateway.seen)[0]!.body as Record<string, unknown>;
  assert.deepEqual([g.source, g.model, g.harness], [{ kind: "gateway" }, "deepseek-flash", "codex"]);
  await gateway.close();

  const plan = await newTask({ nodes: [node({ logins: signedIn() })] });
  await set(plan.page, "alethio.first-use.openai", "1");
  await group(plan.page, "openai").locator("[data-value=gpt-5]").click();
  await start(plan.page);
  await plan.page.getByRole("alert").waitFor();
  const p = created(plan.seen)[0]!.body as Record<string, unknown>;
  assert.deepEqual([p.source, p.model, p.harness, p.node], [PLAN, "gpt-5", "codex", NODE]);
  await plan.close();

  const refused = await newTask({ nodes: [node({ logins: signedIn() })], reply: { [CREATE]: { status: 409, body: { error: "login_unavailable", provider: "openai", why: "signed_out" } } } });
  await set(refused.page, "alethio.first-use.openai", "1");
  await group(refused.page, "openai").locator("[data-value=gpt-5]").click();
  await start(refused.page);
  assert.equal(await refused.page.getByRole("alert").textContent(), "Not signed in on laptop", "a 409 at create shows the same words as a refused start");
  await refused.close();
});

const CLAUDE_PLAN = { kind: "login", provider: "anthropic" };
const claudeOffer = (state: LoginState = "signed_in") => ({ provider: "anthropic" as const, state, models: state === "signed_in" ? ["opus", "sonnet", "haiku"] : [] });

test("only Claude Code shows the Claude plan group", async () => {
  const s = await newTask({ nodes: [node({ logins: { ...signedIn(), "claude-code": [claudeOffer()] } })] });
  for (const h of ["codex", "pi", "dsh"]) {
    await s.page.locator(`[data-testid=pick-harness] [data-value=${h}]`).click();
    assert.equal(await group(s.page, "anthropic").count(), 0, `${h} never offers Claude-plan models`);
  }
  await s.page.locator("[data-testid=pick-harness] [data-value=claude-code]").click();
  assert.equal(await group(s.page, "anthropic").locator(".group-title").textContent(), "Your Claude plan");
  assert.equal(await group(s.page, "anthropic").getByTestId("model-group-note").textContent(), "Using Claude plan");
  assert.deepEqual(await chips(s.page, "anthropic"), ["opus", "sonnet", "haiku"]);
  assert.equal(await group(s.page, "openai").count(), 0, "and no ChatGPT plan on Claude Code");
  await s.close();
});

test("a Claude-plan task sends the anthropic source with Claude Code, after the first-use notice", async () => {
  const s = await newTask({ nodes: [node({ logins: { "claude-code": [claudeOffer()] } })] });
  await s.page.locator("[data-testid=pick-harness] [data-value=claude-code]").click();
  await group(s.page, "anthropic").locator("[data-value=sonnet]").click();
  await start(s.page);
  const box = s.page.getByTestId("login-first-use");
  await box.waitFor();
  assert.equal(await box.locator("h3").textContent(), "You're using your Claude plan");
  await s.page.getByTestId("login-first-use-confirm").click();
  await s.page.getByRole("alert").waitFor();
  const body = created(s.seen)[0]!.body as Record<string, unknown>;
  assert.deepEqual([body.source, body.model, body.harness], [CLAUDE_PLAN, "sonnet", "claude-code"]);
  await s.close();

  const out = await newTask({ nodes: [node({ logins: { "claude-code": [claudeOffer("signed_out")] } })] });
  await out.page.locator("[data-testid=pick-harness] [data-value=claude-code]").click();
  assert.equal(await group(out.page, "anthropic").getAttribute("data-enabled"), "false");
  assert.equal(await group(out.page, "anthropic").locator("[data-value]").count(), 0, "signed out offers no chip");
  await out.close();

  const excluded = await newTask({ nodes: [node({ logins: { "claude-code": [claudeOffer()] } })], reply: { [CREATE]: { status: 409, body: { error: "login_unavailable", provider: "anthropic", why: "excludes_other_login" } } } });
  await set(excluded.page, "alethio.first-use.anthropic", "1");
  await excluded.page.locator("[data-testid=pick-harness] [data-value=claude-code]").click();
  await group(excluded.page, "anthropic").locator("[data-value=opus]").click();
  await start(excluded.page);
  assert.match((await excluded.page.getByRole("alert").textContent())!, /Claude plan sessions cannot run while the ChatGPT sign-in is on/);
  await excluded.close();
});
