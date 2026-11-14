import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Browser, Page } from "playwright";
import { approvalRequest, checkpoint, chunk, ev, modelCall, NODE, opening, REQ1, SESSION, SESSION_ULID, status, tool } from "../../../packages/protocol/ts/test/events.ts";
import { me, summary } from "./fixtures.ts";
import { node, NODE_B, signedIn } from "./login-fixtures.ts";
import { bundle, launch, open, wireOf, type Api, type Bundle } from "./pwa.ts";

let browser: Browser;
let built: Bundle;
const require = createRequire(import.meta.url);
const shots = process.env.ALETHIO_DESIGN_SHOTS;
const LIMITS = { budget: { tokens: 2_000_000, nanousd: 2_000_000_000, wall_ms: 1_800_000 }, max_depth: 3, max_fanout: 8, max_agents: 16, max_pair_rounds: 3, max_turns: 32, send_back_rounds: 2, stuck_after_ms: 300_000, coordination_budget_pct: 10 };
const TASK_TITLE = "Fix race in payments retry";
const PROMPT = `${TASK_TITLE}\nFind why concurrent payment notifications retry twice. Keep public types unchanged and add a regression test.`;
const CHILD = "session:01JC0000000000000000000010";
const REVIEWER = "session:01JC0000000000000000000012";
const ROOT_PATH = `/api/trees/${SESSION_ULID}`;

before(async () => {
  [browser, built] = await Promise.all([launch(), bundle()]);
  if (shots) mkdirSync(shots, { recursive: true });
});
after(() => browser?.close());

function agents(complete: boolean) {
  return [
    { name: "main", session: SESSION, harness: "claude-code", model: "deepseek-flash", depth: 0, state: complete ? "done" : "running", task: complete ? "completed" : "working", turn: 1, spent: { tokens: 4200, nanousd: 610_000_000, wall_ms: 372_000 }, subtree_spent: { tokens: 12000, nanousd: 840_000_000, wall_ms: 372_000 }, budget: LIMITS.budget, result: complete ? { text: "The concurrent retry is fixed and the regression test passes.", verdict: "accept", rounds: 0 } : null, killing: false, parent: null, profile: null, workspace: null, pending_approvals: 0, last_progress_at: "2026-11-05T10:00:00Z", native_subagents: 0 },
    { name: "tests", session: CHILD, harness: "codex", model: "deepseek-flash", depth: 1, state: complete ? "done" : "running", task: complete ? "completed" : "working", turn: 1, spent: { tokens: 5200, nanousd: 140_000_000, wall_ms: 250_000 }, subtree_spent: { tokens: 5200, nanousd: 140_000_000, wall_ms: 250_000 }, budget: { tokens: 100000, nanousd: 1_000_000_000, wall_ms: 600_000 }, result: complete ? { text: "Added a regression test for concurrent notifications. All 48 payments tests pass.", verdict: "accept", rounds: 0 } : null, killing: false, parent: "main", profile: null, workspace: "fork", pending_approvals: 0, last_progress_at: "2026-11-05T10:00:00Z", native_subagents: 0 },
    { name: "review", session: REVIEWER, harness: "pi", model: "deepseek-flash", depth: 1, state: complete ? "done" : "running", task: complete ? "completed" : "working", turn: 1, spent: { tokens: 2600, nanousd: 90_000_000, wall_ms: 200_000 }, subtree_spent: { tokens: 2600, nanousd: 90_000_000, wall_ms: 200_000 }, budget: { tokens: 100000, nanousd: 500_000_000, wall_ms: 600_000 }, result: complete ? { text: "Checked the concurrency behavior and public API. No blocking findings.", verdict: "accept", rounds: 0 } : null, killing: false, parent: "main", profile: null, workspace: "share", pending_approvals: 0, last_progress_at: "2026-11-05T10:00:00Z", native_subagents: 0 },
  ];
}

function recordedEvents(complete: boolean) {
  const initial = opening().map((event) => event.type === "prompt" ? ev(event.seq, "prompt", { text: PROMPT }, { actor: "user" }) : event);
  const activity = [
    ...initial,
    modelCall(6, { nanousd: 840_000_000, input: 10200, output: 1800 }),
    chunk(7, "answer", "The timer is armed before the lock is taken in `scheduleRetry()`. I will move it after the lock and add a regression test.\n\n**The public API stays unchanged.**"),
    tool(8, "toolu_design", "create", { title: "Run the payments regression suite", kind: "execute", status: "pending", raw_input: { command: "pnpm vitest run packages/payments --reporter=dot", cwd: "/home/ubuntu/ws/ledger-api", reason: "Check that concurrent notifications cause exactly one retry." } }),
    checkpoint(9),
  ];
  return complete ? wireOf([...activity, ev(10, "result", { turn: 1, text: "## Fixed the duplicate retry\n\nA second notification now steps aside when a retry is already running. The change keeps the public API unchanged.\n\n- Added a concurrent-notification regression test.\n- Ran the payments test suite.\n- Reviewed the lock behavior.", stop_reason: "end_turn", checks: [{ criterion: "Payments tests", ok: true, detail: "48 of 48 passed, including the concurrent-notification test." }, { criterion: "Public API unchanged", ok: true, detail: "No public type or export was changed." }] }, { actor: "node" }), status(11, "idle")]) : wireOf([...activity, approvalRequest(10, REQ1, "toolu_design"), status(11, "running")]);
}

function fixture(complete = false): Api {
  const allAgents = agents(complete);
  const root = summary({ title: TASK_TITLE, state: complete ? "idle" : "awaiting_approval", pending_approvals: complete ? 0 : 1, source: { kind: "gateway" }, spend_nanousd: 610_000_000, tree: { root: SESSION, parent: null, name: "main", depth: 0, origin: "human" }, conversation: { turn: 1, max_turns: 32, ends_at: "2099-01-01T00:00:00Z" } });
  const children = allAgents.slice(1).map((agent) => summary({ session: agent.session, title: agent.name === "tests" ? "Write the regression test" : "Review the retry change", harness: agent.harness, model: agent.model, state: agent.state, pending_approvals: 0, node: agent.name === "tests" ? NODE_B : NODE, tree: { root: SESSION, parent: SESSION, name: agent.name, depth: 1, origin: "spawn" }, spend_nanousd: agent.spent.nanousd, source: { kind: "gateway" } }));
  const otherSessions = [
    summary({ session: "session:01JC0000000000000000000020", title: "Migrate CI to pnpm workspaces", state: "running", pending_approvals: 0, harness: "codex", node: NODE_B, source: { kind: "gateway" } }),
    summary({ session: "session:01JC0000000000000000000021", title: "Draft release notes for v0.9", state: "running", pending_approvals: 0, harness: "pi", source: { kind: "gateway" } }),
    summary({ session: "session:01JC0000000000000000000022", title: "Explain event replication", state: "done", pending_approvals: 0, harness: "pi", source: { kind: "gateway" } }),
    summary({ session: "session:01JC0000000000000000000023", title: "Upgrade Tauri", state: "failed", pending_approvals: 0, harness: "dsh", source: { kind: "gateway" } }),
  ];
  return {
    me: me("device"),
    nodes: [node({ name: "laptop", harnesses: ["claude-code", "codex", "pi", "dsh"], logins: signedIn() }), node({ id: NODE_B, name: "ec2-builder", harnesses: ["claude-code", "codex", "pi"] })],
    sessions: [root, ...children, ...otherSessions],
    events: recordedEvents(complete),
    reply: {
      [`GET ${ROOT_PATH}`]: { status: 200, body: { root: SESSION, floor: "escalation", limits: LIMITS, spent: { tokens: 12000, nanousd: 840_000_000, wall_ms: 372_000 }, agents: allAgents, waits: [] } },
      [`GET ${ROOT_PATH}/board`]: { status: 200, body: { version: 3, tasks: [
        { id: "diagnose", title: "Find why the retry runs twice", status: "done", claimed_by: "main", files: ["packages/payments/src/retry.ts"], note: "Both notifications armed a timer before acquiring the lock.", version: 1, label: null },
        { id: "fix", title: "Make the second retry step aside", status: complete ? "done" : "in_progress", claimed_by: "main", files: ["packages/payments/src/retry.ts"], note: complete ? "The lock is acquired before any timer is started." : "Updating the notification handler.", version: 1, label: null },
        { id: "test", title: "Prove the fix with a concurrent test", status: complete ? "done" : "blocked", claimed_by: "tests", files: ["packages/payments/src/retry.race.spec.ts"], note: complete ? "48 of 48 tests passed." : "Waiting for the payments test run to be approved.", version: 1, label: null },
        { id: "review", title: "Check the change for risks", status: complete ? "done" : "in_progress", claimed_by: "review", files: [], note: complete ? "No blocking findings." : "Reviewing the lock behavior and public API.", version: 1, label: null },
      ], decisions: [], contracts: [] } },
    },
  };
}

async function fontRoutes(page: Page) {
  await page.route("**/fonts/*.woff2", async (route) => {
    const name = new URL(route.request().url()).pathname.split("/").at(-1);
    assert.ok(name);
    const pkg = name.startsWith("instrument-sans") ? "@fontsource/instrument-sans" : "@fontsource/ibm-plex-mono";
    return route.fulfill({ contentType: "font/woff2", body: readFileSync(join(dirname(require.resolve(`${pkg}/package.json`)), "files", name)) });
  });
  await page.reload();
  await page.evaluate(() => document.fonts.ready);
}

async function noHorizontalOverflow(page: Page, label: string) {
  const size = await page.evaluate(() => ({ width: innerWidth, page: document.documentElement.scrollWidth }));
  assert.ok(size.page <= size.width + 1, `${label} overflows horizontally: ${size.page} > ${size.width}`);
}

test("all ten reference screens render real screen states at their reference sizes", async () => {
  const cases = [
    { id: "a-desktop-new-task", path: "/new", root: "new-task-sheet", complete: false, width: 1440, height: 900 },
    { id: "b-desktop-live-session", path: `/s/${SESSION_ULID}`, root: "session", complete: false, width: 1440, height: 900 },
    { id: "c-desktop-events", path: `/s/${SESSION_ULID}/events`, root: "events", complete: false, width: 1440, height: 900 },
    { id: "d-desktop-settings", path: "/settings", root: "settings", complete: false, width: 1440, height: 900 },
    { id: "e-phone-sessions", path: "/", root: "sessions", complete: false, width: 390, height: 844 },
    { id: "f-phone-approval", path: `/s/${SESSION_ULID}/approval/${REQ1}`, root: "approval", complete: false, width: 390, height: 844 },
    { id: "g-desktop-high-start", path: "/high", root: "high-start", complete: false, width: 1440, height: 900 },
    { id: "h-desktop-high-working", path: `/high/s/${SESSION_ULID}`, root: "high-session", complete: false, width: 1440, height: 900 },
    { id: "i-desktop-high-result", path: `/high/s/${SESSION_ULID}`, root: "high-session", complete: true, width: 1440, height: 900 },
    { id: "j-phone-high-working", path: `/high/s/${SESSION_ULID}`, root: "high-session", complete: false, width: 390, height: 844 },
  ];
  for (const screen of cases) {
    const view = await open(browser, built, fixture(screen.complete), screen.path, { width: screen.width, height: screen.height });
    try {
      await fontRoutes(view.page);
      await view.page.getByTestId(screen.root).waitFor();
      if (screen.root === "new-task-sheet" || screen.root === "high-start") await view.page.getByTestId("pick-model").waitFor({ state: "attached" });
      else if (screen.root === "settings") await view.page.getByTestId("harness-row").first().waitFor();
      else if (screen.root === "session") await view.page.getByTestId("approval-card").waitFor();
      else if (screen.root === "events") await view.page.getByTestId("event-row").last().waitFor();
      else if (screen.root === "approval") await view.page.getByTestId("approval-option").first().waitFor();
      else if (screen.root === "high-session") await view.page.getByTestId(screen.complete ? "high-outcome" : "high-plan-step").first().waitFor();
      else await view.page.getByTestId("pending-banner").waitFor();
      await noHorizontalOverflow(view.page, screen.id);
      assert.deepEqual(view.errors, [], screen.id);
      if (screen.width === 1440 && screen.root !== "settings") {
        const sidebar = await view.page.locator(".app-sidebar").boundingBox();
        assert.ok(sidebar);
        assert.equal(sidebar.width, 264, `${screen.id} keeps the reference sidebar width`);
      }
      if (screen.root === "events") {
        await view.page.getByTestId("events-search").fill("reporter=dot");
        assert.equal(await view.page.getByTestId("event-row").count(), 1);
        await view.page.getByTestId("event-row").locator("summary").click();
        assert.match((await view.page.locator(".event-envelope").textContent()) ?? "", /pnpm vitest run packages\/payments --reporter=dot/);
        await view.page.getByTestId("events-search").fill("");
      }
      if (screen.id === "g-desktop-high-start") await view.page.locator('[data-testid="high-recipe"][data-recipe="fix-test"]').click();
      if (screen.id === "j-phone-high-working") {
        const actions = await view.page.locator(".high-decision-actions").boundingBox();
        assert.ok(actions && actions.y >= 664 && actions.y + actions.height <= 845, "the phone decision buttons stay at the bottom of the viewport");
      }
      if (screen.complete) {
        assert.equal(await view.page.getByTestId("high-check").count(), 2);
        assert.equal(await view.page.locator(".high-versions li").count(), 1);
      }
      if (shots) await view.page.screenshot({ path: join(shots, `${screen.id}.png`), fullPage: false });
    } finally { await view.close(); }
  }
});

test("the short desktop keeps the task composer reachable and sidebar search filters real sessions", async () => {
  const screen = await open(browser, built, fixture(), "/new", { width: 900, height: 600 });
  try {
    await fontRoutes(screen.page);
    await screen.page.getByTestId("prompt").fill("Fix the concurrent retry.");
    await screen.page.getByTestId("start").scrollIntoViewIfNeeded();
    const button = await screen.page.getByTestId("start").boundingBox();
    assert.ok(button && button.y >= 0 && button.y + button.height <= 601, "the Run button remains reachable in a short window");
    await screen.page.getByTestId("prompt").scrollIntoViewIfNeeded();
    const prompt = await screen.page.getByTestId("prompt").boundingBox();
    assert.ok(prompt && prompt.y >= 0 && prompt.y + prompt.height <= 601, "the prompt remains reachable in a short window");
    const search = screen.page.getByRole("searchbox", { name: "Search sessions" });
    await search.fill("release notes");
    assert.equal(await screen.page.locator(".sidebar-session").count(), 1);
    assert.match((await screen.page.locator(".sidebar-session").textContent()) ?? "", /Draft release notes/);
    await search.fill("");
    assert.equal(await screen.page.locator(".group-label").count(), 3);
    await noHorizontalOverflow(screen.page, "900x600 New task");
    assert.deepEqual(screen.errors, []);
    if (shots) await screen.page.screenshot({ path: join(shots, "short-desktop-new-task.png") });
  } finally { await screen.close(); }
});
