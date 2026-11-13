import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { parseApi } from "@alethio/protocol";
import { DEFAULT_LIMITS, INBOUND_LIMITS, limitsProblem } from "../../control-plane/src/limits.ts";
import { capDollars, DEFAULT_TASK_CAP, MIN_TASK_CAP, parseHelperAllowance, parseTaskCap, taskLimits } from "../src/task-budget.ts";
import { savedProjectChoice } from "../src/projects.ts";
import { RECIPES } from "../src/recipes.ts";
import { ev, opening, SESSION, status } from "../../../packages/protocol/ts/test/events.ts";
import { me, SESSION_ULID, summary } from "./fixtures.ts";
import { CREATED, node, signedIn } from "./login-fixtures.ts";
import { bundle, launch, open, wireOf, type Bundle } from "./pwa.ts";

let browser: Browser;
let built: Bundle;
before(async () => { [browser, built] = await Promise.all([launch(), bundle()]); });
after(() => browser?.close());

test("the visible low-level default is sent as an explicit server-valid task limit", async () => {
  const screen = await open(browser, built, { me: me("desktop"), nodes: [node()], reply: CREATED }, "/new");
  try {
    await screen.page.getByTestId("prompt").fill("Read the project status.");
    await screen.page.getByTestId("start").click();
    await screen.page.waitForURL(`**/s/${SESSION_ULID}`);
    const sent = screen.seen.find((request) => request.path === "/api/sessions" && request.method === "POST");
    assert.ok(sent);
    const parsed = parseApi("create_session_request", JSON.stringify(sent.body));
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.message);
    assert.equal(parsed.value.limits?.budget.nanousd, 100_000_000);
    assert.deepEqual(parsed.value.limits, { ...DEFAULT_LIMITS, max_turns: 32 });
  } finally { await screen.close(); }
});

test("a user can change the API cap before running in either experience", async () => {
  for (const path of ["/new", "/high"]) {
    const screen = await open(browser, built, { me: me("desktop"), nodes: [node()], reply: CREATED }, path);
    try {
      const cap = screen.page.getByRole("spinbutton", { name: "API spend limit in USD" });
      await cap.waitFor({ state: "visible" });
      await cap.fill("0.75");
      await screen.page.getByText("You set this cap", { exact: true }).waitFor();
      await screen.page.getByTestId("prompt").fill("Read the project status.");
      await screen.page.getByTestId("start").click();
      await screen.page.waitForURL(`**/s/${SESSION_ULID}`);
      const sent = screen.seen.find((request) => request.path === "/api/sessions" && request.method === "POST");
      assert.ok(sent);
      const parsed = parseApi("create_session_request", JSON.stringify(sent.body));
      assert.ok(parsed.ok, parsed.ok ? "" : parsed.message);
      assert.equal(parsed.value.limits?.budget.nanousd, 750_000_000);
      assert.ok(parsed.value.limits);
      assert.equal(limitsProblem(parsed.value.limits), null);
      assert.deepEqual(screen.errors, []);
    } finally { await screen.close(); }
  }
});

test("unlimited spend is explicit, preserves the prior cap, and submits null in either experience", async () => {
  for (const path of ["/new", "/high"]) {
    const screen = await open(browser, built, { me: me("desktop"), nodes: [node()], reply: CREATED }, path);
    try {
      await screen.page.getByTestId("prompt").fill("Read the project status.");
      const unlimited = screen.page.getByRole("checkbox", { name: "Unlimited spend", exact: true });
      const cap = screen.page.getByRole("spinbutton", { name: "API spend limit in USD" });
      assert.equal(await unlimited.isChecked(), false);
      await cap.fill("0.01");
      assert.equal(await screen.page.getByTestId("start").isDisabled(), true);
      await unlimited.check();
      assert.equal(await cap.isDisabled(), true);
      assert.equal(await screen.page.getByTestId("start").isEnabled(), true);
      await screen.page.getByText("No API spending cap. You pay for all API usage. Token and time limits still apply.", { exact: true }).waitFor();
      assert.equal(await screen.page.getByRole("alert").count(), 0);
      await unlimited.uncheck();
      assert.equal(await cap.inputValue(), "0.01");
      assert.equal(await screen.page.getByTestId("start").isDisabled(), true);
      await cap.fill("0.75");
      await unlimited.check();
      await unlimited.uncheck();
      assert.equal(await cap.inputValue(), "0.75");
      await unlimited.check();
      await screen.page.getByTestId("start").click();
      await screen.page.waitForURL(`**/s/${SESSION_ULID}`);
      const sent = screen.seen.find((request) => request.path === "/api/sessions" && request.method === "POST");
      assert.ok(sent);
      const parsed = parseApi("create_session_request", JSON.stringify(sent.body));
      assert.ok(parsed.ok, parsed.ok ? "" : parsed.message);
      assert.ok(parsed.value.limits);
      assert.equal(parsed.value.limits.budget.nanousd, null);
      assert.equal(parsed.value.limits.budget.tokens, path === "/high" ? 2_000_000 : 4_000_000);
      assert.equal(parsed.value.limits.budget.wall_ms, path === "/high" ? 1_800_000 : 3_600_000);
      assert.deepEqual(screen.errors, []);
    } finally { await screen.close(); }
  }
});

test("invalid caps cannot create a session", async () => {
  const screen = await open(browser, built, { me: me("desktop"), nodes: [node()], reply: CREATED }, "/new");
  try {
    await screen.page.getByTestId("prompt").fill("Read the project status.");
    const cap = screen.page.getByRole("spinbutton", { name: "API spend limit in USD" });
    for (const value of ["", "0", "-1", "2.01", "0.001", "0.01", "0.04"]) {
      await cap.fill(value);
      assert.equal(await screen.page.getByTestId("start").isDisabled(), true);
    }
    await screen.page.getByText("Choose a task cap from $0.05 to $2.00, in cents. Lower caps can block the first API request.", { exact: true }).waitFor();
    await cap.fill("0.05");
    assert.equal(await screen.page.getByTestId("start").isEnabled(), true);
    assert.equal(screen.seen.filter((request) => request.path === "/api/sessions" && request.method === "POST").length, 0);
  } finally { await screen.close(); }
});

test("spending controls follow the resolved model source for each subscription-capable harness", async () => {
  for (const path of ["/new", "/high"]) for (const harness of ["codex", "pi", "dsh"]) {
    const screen = await open(browser, built, { me: me("desktop"), nodes: [node({ harnesses: [harness], logins: signedIn() })], reply: CREATED }, path);
    try {
      if (path === "/high") await screen.page.getByRole("button", { name: /Show details/ }).click();
      await screen.page.getByTestId("prompt").fill("Read the project status.");
      const cap = screen.page.getByRole("spinbutton", { name: "API spend limit in USD" });
      const unlimited = screen.page.getByRole("checkbox", { name: "Unlimited spend", exact: true });
      const planModel = screen.page.locator('[data-testid="model-group"][data-source="openai"] [data-value]').first();
      const apiModel = screen.page.locator('[data-testid="model-group"][data-source="gateway"] [data-value]').first();
      await cap.fill("0.75");
      await unlimited.check();
      await planModel.click();
      await screen.page.getByRole("region", { name: "Plan usage", exact: true }).waitFor();
      assert.equal(await cap.count(), 0);
      assert.equal(await unlimited.count(), 0);
      await apiModel.click();
      assert.equal(await unlimited.isChecked(), true);
      assert.equal(await cap.inputValue(), "0.75");
      await unlimited.uncheck();
      await cap.fill("0.01");
      assert.equal(await screen.page.getByTestId("start").isDisabled(), true);
      await planModel.click();
      assert.equal(await screen.page.getByRole("alert").count(), 0);
      assert.equal(await screen.page.getByTestId("start").isEnabled(), true);
      await apiModel.click();
      assert.equal(await cap.inputValue(), "0.01");
      assert.equal(await screen.page.getByTestId("start").isDisabled(), true);
      await planModel.click();
      await screen.page.getByTestId("start").click();
      await screen.page.getByRole("button", { name: "Got it", exact: true }).click();
      await screen.page.waitForURL(`**/s/${SESSION_ULID}`);
      const sent = screen.seen.find((request) => request.path === "/api/sessions" && request.method === "POST");
      assert.ok(sent);
      const parsed = parseApi("create_session_request", JSON.stringify(sent.body));
      assert.ok(parsed.ok, parsed.ok ? "" : parsed.message);
      assert.deepEqual(parsed.value.source, { kind: "login", provider: "openai" });
      assert.equal(parsed.value.harness, harness);
      assert.equal(parsed.value.limits?.budget.nanousd, null);
      assert.deepEqual(screen.errors, []);
    } finally { await screen.close(); }
  }
});

test("budget parsing and complete limits stay within the control-plane policy", () => {
  assert.deepEqual(parseHelperAllowance({ kind: "disabled" }), { kind: "valid", nanousd: null });
  assert.equal(parseHelperAllowance({ kind: "enabled", allowance: "", helper: "" }).kind, "invalid");
  assert.equal(parseHelperAllowance({ kind: "enabled", allowance: "0.50", helper: "1.00" }).kind, "invalid");
  assert.deepEqual(parseHelperAllowance({ kind: "enabled", allowance: "2.00", helper: "1.00" }), { kind: "valid", nanousd: 2_000_000_000 });
  assert.deepEqual(parseTaskCap("0.10"), { kind: "valid", nanousd: 100_000_000 });
  assert.deepEqual(parseTaskCap("0.05"), { kind: "valid", nanousd: 50_000_000 });
  for (const invalid of ["", "NaN", "Infinity", "0", "-2", "0.001", "0.01", "0.04", "2.000000001"]) assert.equal(parseTaskCap(invalid).kind, "invalid");
  assert.equal(MIN_TASK_CAP, INBOUND_LIMITS.budget.nanousd);
  assert.equal(DEFAULT_TASK_CAP, DEFAULT_LIMITS.budget.nanousd);
  assert.equal(capDollars(100_000_000), "0.10");
  assert.equal(capDollars(1), "0.000000001");
  for (const followUps of [false, true]) {
    const limits = taskLimits(DEFAULT_TASK_CAP, followUps);
    assert.deepEqual(limits, { ...DEFAULT_LIMITS, max_turns: followUps ? 32 : 8 });
    assert.equal(limitsProblem(limits), null);
  }
  for (const recipe of RECIPES) assert.equal(limitsProblem(taskLimits(recipe.budgetNanousd, true, recipe)), null);
});

test("a subscription task authorizes paid helpers only through explicit finite inputs", async () => {
  const machine = node({ logins: signedIn() });
  machine.capabilities.features = [...(machine.capabilities.features ?? []), "mixed_funding_v1"];
  const screen = await open(browser, built, { me: me("desktop"), nodes: [machine], reply: CREATED }, "/new");
  try {
    await screen.page.locator('[data-testid="model-group"][data-source="openai"] [data-value]').first().click();
    await screen.page.getByTestId("prompt").fill("Use a Claude Code DeepSeek helper to check status.");
    const allow = screen.page.getByRole("checkbox", { name: "Allow paid API helpers", exact: true });
    assert.equal(await allow.isChecked(), false);
    assert.equal(await screen.page.getByRole("spinbutton").count(), 0);
    await allow.check();
    const total = screen.page.getByRole("spinbutton", { name: "Total API helper allowance in USD", exact: true });
    const helper = screen.page.getByRole("spinbutton", { name: "Per-helper API limit in USD", exact: true });
    assert.equal(await total.inputValue(), "1.00");
    assert.equal(await helper.inputValue(), "0.25");
    await total.fill("0.50");
    await helper.fill("1.00");
    assert.equal(await screen.page.getByTestId("start").isDisabled(), true);
    await total.fill("2.00");
    assert.equal(await screen.page.getByTestId("start").isEnabled(), true);
    await screen.page.getByTestId("start").click();
    await screen.page.getByRole("button", { name: "Got it", exact: true }).click();
    await screen.page.waitForURL(`**/s/${SESSION_ULID}`);
    const sent = screen.seen.find((request) => request.path === "/api/sessions" && request.method === "POST");
    assert.ok(sent);
    const parsed = parseApi("create_session_request", JSON.stringify(sent.body));
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.message);
    assert.deepEqual(parsed.value.source, { kind: "login", provider: "openai" });
    assert.deepEqual(parsed.value.api_helpers, { kind: "enabled", max_helper_nanousd: 1_000_000_000 });
    assert.equal(parsed.value.limits?.budget.nanousd, 2_000_000_000);
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("practice is never substituted for a missing or stale project selection", () => {
  const project = { id: "selected-one", name: "selected-one", label: "Project one", source: "/projects/one", base: "a".repeat(40), status: "## main" };
  for (const id of [null, "", "missing-project"]) assert.deepEqual(savedProjectChoice([project], id), { kind: "unselected" });
  assert.deepEqual(savedProjectChoice([project], "practice"), { kind: "practice" });
  assert.deepEqual(savedProjectChoice([project], project.id), { kind: "project", project });
});

test("a refused API request explains the dollar cap even with no recorded spend", async () => {
  const screen = await open(browser, built, { me: me("desktop"), sessions: [summary({ state: "cancelled", pending_approvals: 0 })], events: wireOf([...opening(), ev(6, "swarm", { kind: "limit", limit: "nanousd", scope: SESSION, spent: 0, cap: 10_000_000, action: "killed" }), status(7, "cancelled")]) }, `/s/${SESSION_ULID}`);
  try {
    await screen.page.getByText("API spending cap stopped this task. $0.0000 used of $0.01. The remaining budget could not cover another request.", { exact: true }).waitFor();
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("a helper budget refusal does not describe the subscription parent as stopped", async () => {
  const screen = await open(browser, built, { me: me("desktop"), sessions: [summary({ state: "idle", conversation: { turn: 1, max_turns: 32, ends_at: "2099-01-01T00:00:00Z" }, pending_approvals: 0, source: { kind: "login", provider: "openai" } })], events: wireOf([...opening(), ev(6, "swarm", { kind: "limit", limit: "nanousd", scope: "session:01JC0000000000000000000009", spent: 0, cap: 250_000_000, action: "killed" }), status(7, "idle")]) }, `/s/${SESSION_ULID}`);
  try {
    await screen.page.getByText("API spending cap stopped a helper. $0.0000 used of $0.25. The remaining budget could not cover another request.", { exact: true }).waitFor();
    assert.equal(await screen.page.getByText(/API spending cap stopped this task/).count(), 0);
    assert.equal(await screen.page.getByRole("textbox", { name: "Follow-up message", exact: true }).isEnabled(), true);
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("the session inspector distinguishes an unlimited dollar cap from limits still loading", async () => {
  const screen = await open(browser, built, { me: me("desktop"), sessions: [summary({ state: "running", pending_approvals: 0, tree: { root: SESSION, parent: null, name: "main", depth: 0, origin: "human" } })], events: wireOf(opening()), reply: {
    [`GET /api/trees/${SESSION_ULID}`]: { status: 200, body: { root: SESSION, floor: "escalation", limits: taskLimits(null, true), spent: { tokens: 12000, nanousd: 250_000_000, wall_ms: 60_000 }, agents: [], waits: [] } },
  } }, `/s/${SESSION_ULID}`, { width: 1440, height: 900 });
  try {
    const budget = screen.page.getByTestId("session-budget");
    await budget.getByText("Unlimited API spend", { exact: true }).waitFor();
    assert.match((await budget.textContent()) ?? "", /\$0\.2500\s+spent/);
    assert.match((await budget.textContent()) ?? "", /Token and time limits still apply/);
    assert.equal(await budget.getByRole("progressbar").count(), 0);
    assert.equal(await budget.getByText("Task limits are loading…", { exact: true }).count(), 0);
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }

  const loading = await open(browser, built, { me: me("desktop"), sessions: [summary({ state: "running", pending_approvals: 0 })], events: wireOf(opening()) }, `/s/${SESSION_ULID}`, { width: 1440, height: 900 });
  try {
    const budget = loading.page.getByTestId("session-budget");
    await budget.getByText("Task limits are loading…", { exact: true }).waitFor();
    assert.equal(await budget.getByText("Unlimited API spend", { exact: true }).count(), 0);
  } finally { await loading.close(); }
});

test("subscription session usage hides API caps and separately identifies legacy helper charges", async () => {
  for (const spent of [0, 250_000_000]) {
    const screen = await open(browser, built, { me: me("desktop"), sessions: [summary({ state: "running", pending_approvals: 0, source: { kind: "login", provider: "openai" } })], events: wireOf(opening()), reply: {
      [`GET /api/trees/${SESSION_ULID}`]: { status: 200, body: { root: SESSION, floor: "escalation", limits: taskLimits(DEFAULT_TASK_CAP, true), spent: { tokens: 12000, nanousd: spent, wall_ms: 60_000 }, agents: [], waits: [] } },
    } }, `/s/${SESSION_ULID}`, { width: 1440, height: 900 });
    try {
      const budget = screen.page.getByTestId("session-budget");
      await budget.getByRole("heading", { name: "PLAN USAGE" }).waitFor();
      assert.equal(await budget.getByRole("progressbar").count(), 0);
      assert.equal(await budget.getByText("Unlimited API spend", { exact: true }).count(), 0);
      assert.match((await budget.textContent()) ?? "", /12\.0k\s+tokens processed/);
      assert.equal(await budget.getByText("API helper spend: $0.2500", { exact: true }).count(), spent ? 1 : 0);
      if (!spent) assert.equal(((await budget.textContent()) ?? "").includes("$"), false);
      assert.deepEqual(screen.errors, []);
    } finally { await screen.close(); }
  }
});
