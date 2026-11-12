import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { parseApi } from "@alethio/protocol";
import { checkpoint, chunk, ev, modelCall, opening, status } from "../../../packages/protocol/ts/test/events.ts";
import { RECIPES } from "../src/recipes.ts";
import { taskLimits } from "../src/task-budget.ts";
import { me, SESSION_ULID, summary } from "./fixtures.ts";
import { CREATED, node } from "./login-fixtures.ts";
import { bundle, launch, open, wireOf, type Api, type Bundle } from "./pwa.ts";

let browser: Browser;
let built: Bundle;
before(async () => { [browser, built] = await Promise.all([launch(), bundle()]); });
after(() => browser?.close());

test("high-level tasks distinguish unlimited API spend from limits still loading", async () => {
  const root = `session:${SESSION_ULID}`;
  for (const usesPlan of [false, true]) {
    const screen = await open(browser, built, { me: me("desktop"), sessions: [summary({ state: "running", pending_approvals: 0, source: usesPlan ? { kind: "login", provider: "openai" } : { kind: "gateway" } })], events: wireOf(opening()), reply: {
      [`GET /api/trees/${SESSION_ULID}`]: { status: 200, body: { root, floor: "escalation", limits: taskLimits(null, true), spent: { tokens: 12000, nanousd: 250_000_000, wall_ms: 60_000 }, agents: [], waits: [] } },
    } }, `/high/s/${SESSION_ULID}`);
    try {
      if (usesPlan) {
        await screen.page.getByText("API helper spend: $0.2500", { exact: true }).waitFor();
        assert.equal(await screen.page.getByText("Unlimited API spend", { exact: true }).count(), 0);
      } else await screen.page.getByText("Unlimited API spend", { exact: true }).waitFor();
      assert.equal(await screen.page.getByRole("progressbar", { name: "Task budget used" }).count(), 0);
      assert.equal(await screen.page.locator(".high-cost strong").textContent(), usesPlan ? "Plan usage" : "$0.2500");
      assert.deepEqual(screen.errors, []);
    } finally { await screen.close(); }
  }
  const loading = await open(browser, built, { me: me("desktop"), sessions: [summary({ state: "running", pending_approvals: 0 })], events: wireOf(opening()) }, `/high/s/${SESSION_ULID}`);
  try {
    await loading.page.getByText("Task limits are loading…", { exact: true }).waitFor();
    assert.equal(await loading.page.getByText("Unlimited API spend", { exact: true }).count(), 0);
  } finally { await loading.close(); }
});

test("starting another attempt leaves its Stop control enabled", async () => {
  const next = "01JC0000000000000000000099";
  const api: Api = {
    me: me("desktop"), nodes: [node()],
    sessions: [summary({ state: "idle", pending_approvals: 0 }), summary({ session: `session:${next}`, state: "running", pending_approvals: 0 })],
    events: wireOf([...opening(), checkpoint(6), status(7, "idle")]),
    reply: { "POST /api/sessions": { status: 201, body: { session: `session:${next}` } }, [`POST /api/sessions/${next}/cancel`]: { status: 200, body: {} } },
  };
  const screen = await open(browser, built, api, `/high/s/${SESSION_ULID}`);
  try {
    await screen.page.getByTestId("high-another-attempt").waitFor();
    api.events = wireOf([...opening(), status(6, "running")]);
    await screen.page.getByTestId("high-another-attempt").click();
    await screen.page.waitForURL(`**/high/s/${next}`);
    await screen.page.getByTestId("high-stop").waitFor();
    assert.equal(await screen.page.getByTestId("high-stop").isEnabled(), true);
    await Promise.all([
      screen.page.waitForRequest((request) => request.url().endsWith(`/api/sessions/${next}/cancel`)),
      screen.page.getByTestId("high-stop").click(),
    ]);
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("a selected recipe sends its actual budget and guidance with the user's outcome", async () => {
  const recipe = RECIPES.find((r) => r.id === "fix-test");
  assert.ok(recipe);
  const screen = await open(browser, built, { me: me("desktop"), nodes: [node()], reply: CREATED }, "/high");
  try {
    await screen.page.locator('[data-testid="high-recipe"][data-recipe="fix-test"]').click();
    await screen.page.getByTestId("prompt").fill("Fix the retry race without changing the public API.");
    await screen.page.getByTestId("start").click();
    await screen.page.waitForURL(`**/high/s/${SESSION_ULID}`);
    const request = screen.seen.find((r) => r.method === "POST" && r.path === "/api/sessions");
    assert.ok(request);
    const parsed = parseApi("create_session_request", JSON.stringify(request.body));
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.message);
    assert.equal(parsed.value.limits?.budget.nanousd, recipe.budgetNanousd);
    assert.ok(recipe.budgetNanousd <= 2_000_000_000);
    assert.match(parsed.value.prompt, /^Fix the retry race without changing the public API\./);
    assert.ok(parsed.value.prompt.includes(recipe.instructions));
    assert.ok(parsed.value.prompt.includes("\n\nRecipe guidance\n"));
    assert.deepEqual(parsed.value.source, { kind: "gateway" });
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("the high-level result uses recorded content without inventing versions or checks", async () => {
  const events = wireOf([...opening(), modelCall(6, { nanousd: 100_000_000, input: 100, output: 20 }), chunk(7, "answer", "**The retry is fixed.**"), ev(8, "result", { turn: 1, text: "**The retry is fixed.**", stop_reason: "end_turn", checks: [] }, { actor: "node" }), status(9, "idle")]);
  const screen = await open(browser, built, { me: me("desktop"), sessions: [summary({ state: "idle", pending_approvals: 0, source: { kind: "gateway" } })], events }, `/high/s/${SESSION_ULID}`);
  try {
    await screen.page.getByTestId("high-outcome").waitFor();
    assert.equal(await screen.page.getByTestId("high-outcome").locator("strong").first().textContent(), "The retry is fixed.");
    assert.equal(await screen.page.getByText("The retry is fixed.", { exact: true }).count(), 1);
    assert.equal(await screen.page.getByText("Versions appear when the workspace records a checkpoint.", { exact: true }).count(), 1);
    assert.equal(await screen.page.getByTestId("high-check").count(), 0);
    assert.equal(await screen.page.getByTestId("high-accept").count(), 0);
    assert.equal(await screen.page.getByTestId("high-another-attempt").isDisabled(), true);
    assert.equal(await screen.page.locator(".high-cost strong").textContent(), "$0.1000");
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("a connected-plan result does not present provider dollar spending as plan cost", async () => {
  const events = wireOf([...opening(), ev(6, "result", { turn: 1, text: "Finished the requested review.", stop_reason: "end_turn", checks: [] }, { actor: "node" }), status(7, "idle")]);
  const screen = await open(browser, built, { me: me("device"), sessions: [summary({ state: "idle", pending_approvals: 0, source: { kind: "login", provider: "openai" } })], events }, `/high/s/${SESSION_ULID}`);
  try {
    await screen.page.getByTestId("high-outcome").waitFor();
    await screen.page.getByText("Your provider manages your plan’s usage limits. Token and time limits still apply.", { exact: true }).waitFor();
    assert.equal(await screen.page.locator(".high-cost strong").textContent(), "Plan usage");
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("a view-only device can read high-level tasks but cannot start a recipe", async () => {
  const screen = await open(browser, built, { me: me("viewer"), nodes: [node()] }, "/high");
  try {
    await screen.page.getByTestId("sessions").waitFor();
    assert.equal(await screen.page.getByTestId("start").count(), 0);
    assert.equal(await screen.page.getByTestId("high-recipe").count(), 0);
    assert.equal(screen.seen.filter((request) => request.method === "POST").length, 0);
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});
