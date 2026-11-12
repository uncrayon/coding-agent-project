import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser, WebSocketRoute } from "playwright";
import { approvalRequest, chunk, opening, REQ1, SESSION_ULID, status, tool } from "../../../packages/protocol/ts/test/events.ts";
import { me, summary } from "./fixtures.ts";
import { bundle, launch, open, wireOf, type Api, type Bundle } from "./pwa.ts";

let browser: Browser;
let built: Bundle;
before(async () => { [browser, built] = await Promise.all([launch(), bundle()]); });
after(() => browser?.close());

async function conversation(text: string, reducedMotion = false) {
  const events = wireOf([...opening(), ...(text ? [chunk(6, "answer", text)] : [])]);
  const screen = await open(browser, built, { me: me("device"), sessions: [summary({ state: "running", pending_approvals: 0 })], events, reply: { [`POST /api/sessions/${SESSION_ULID}/approvals`]: { status: 200, body: { seq: 9 } } } }, `/s/${SESSION_ULID}`, { width: 1440, height: 900 });
  let stream: WebSocketRoute | undefined;
  await screen.page.emulateMedia({ reducedMotion: reducedMotion ? "reduce" : "no-preference" });
  await screen.page.routeWebSocket(/\/api\/sessions\/[^/]+\/stream/, (socket) => {
    stream = socket;
    socket.send(JSON.stringify({ t: "events", events }));
  });
  await screen.page.reload();
  await screen.page.getByTestId("session").filter({ has: screen.page.locator(".timeline-prompt") }).waitFor();
  if (text) await screen.page.locator(".answer").waitFor();
  assert.ok(stream);
  const send = (next: ReturnType<typeof wireOf>) => { assert.ok(stream); stream.send(JSON.stringify({ t: "events", events: next })); };
  return { ...screen, send };
}

test("streamed answer additions are paced while tool approvals appear immediately", async () => {
  const initial = "The original answer stays readable.\n\n";
  const addition = "A newly streamed paragraph with the next part of the explanation.\n\n".repeat(15);
  const s = await conversation(initial);
  try {
    s.send(wireOf([chunk(7, "answer", addition), tool(8, "toolu_continuity", "create", { title: "Run the regression test", kind: "execute", raw_input: { command: "pnpm test" } }), approvalRequest(9, REQ1, "toolu_continuity")]));
    await s.page.getByTestId("approval-card").waitFor();
    const text = (await s.page.locator(".answer").textContent()) ?? "";
    assert.ok(text.startsWith(initial.trim()), text);
    assert.ok(text.length < (initial + addition).replaceAll("\n", "").length, "a whole desktop event page must not appear in one paint");
    await s.page.waitForFunction((expected) => document.querySelector(".answer")?.textContent?.replaceAll("\n", "") === expected, (initial + addition).replaceAll("\n", ""));
    assert.equal(await s.page.getByTestId("approval-option").filter({ hasText: "Allow" }).isEnabled(), true);
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});

test("following output moves continuously and scrolling up preserves the reading position", async () => {
  const initial = Array.from({ length: 35 }, (_, i) => `History paragraph ${i} stays readable.\n\n`).join("");
  const addition = "New content follows the previous answer without replacing it.\n\n".repeat(20);
  const s = await conversation(initial);
  try {
    const scroll = s.page.locator(".session-scroll");
    await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await s.page.waitForTimeout(100);
    const start = await scroll.evaluate((el) => el.scrollTop);
    const positions = s.page.evaluate(() => new Promise<number[]>((resolve) => {
      const el = document.querySelector(".session-scroll");
      if (!el) throw new Error("missing conversation scroller");
      const seen: number[] = [];
      const frame = () => { seen.push(el.scrollTop); if (seen.length < 32) requestAnimationFrame(frame); else resolve(seen); };
      requestAnimationFrame(frame);
    }));
    s.send(wireOf([chunk(7, "answer", addition)]));
    const samples = await positions;
    assert.ok(new Set(samples.filter((value) => value > start)).size > 3, `output must follow through intermediate positions: ${JSON.stringify(samples)}`);
    await s.page.waitForFunction(() => { const el = document.querySelector(".session-scroll"); return el && el.scrollHeight - el.clientHeight - el.scrollTop < 2; });
    await scroll.hover();
    await s.page.mouse.wheel(0, -90);
    await s.page.waitForTimeout(100);
    const reading = await scroll.evaluate((el) => el.scrollTop);
    s.send(wireOf([chunk(8, "answer", "Another paragraph arrives while reading.\n\n".repeat(10))]));
    await s.page.waitForTimeout(1000);
    assert.ok(Math.abs((await scroll.evaluate((el) => el.scrollTop)) - reading) < 2, "new output must not pull a reader back to the bottom");
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});

test("reduced motion shows complete updates without a reveal animation", async () => {
  const s = await conversation("Already loaded history.\n\n", true);
  try {
    s.send(wireOf([chunk(7, "answer", "The complete new answer is immediately available.")]));
    await s.page.getByText("The complete new answer is immediately available.", { exact: true }).waitFor();
    assert.equal(await s.page.locator(".answer").textContent(), "Already loaded history.The complete new answer is immediately available.");
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});


test("a no-argument coordination approval explains the action and preserves the decision", async () => {
  const s = await conversation("Checking the current task.\n\n");
  try {
    s.send(wireOf([tool(7, "toolu_board", "create", { title: "mcp__alethio__board__list", kind: "other", raw_input: {} }), approvalRequest(8, REQ1, "toolu_board")]));
    const card = s.page.getByTestId("approval-card");
    await card.waitFor();
    assert.match((await card.textContent()) ?? "", /List task board/);
    assert.match((await card.textContent()) ?? "", /Read this task's shared board\. This does not change project files\./);
    assert.match((await card.textContent()) ?? "", /No arguments required\./);
    assert.equal(await card.locator(".approval-command").count(), 0);
    await card.getByTestId("approval-option").filter({ hasText: /^Allow$/ }).click();
    assert.deepEqual(s.seen.filter((request) => request.method === "POST").map((request) => request.body), [{ request_id: REQ1, option_id: "allow" }]);
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});


test("the first new answer is paced, while reloaded history appears complete", async () => {
  const text = "A first streamed answer begins here. ".repeat(40);
  const s = await conversation("");
  try {
    s.send(wireOf([chunk(6, "answer", text)]));
    await s.page.locator(".answer").waitFor();
    assert.ok(((await s.page.locator(".answer").textContent()) ?? "").length < text.length, "the first answer must be paced too");
    await s.page.waitForFunction((expected) => document.querySelector(".answer")?.textContent === expected, text);
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
  const history = await conversation(text);
  try {
    assert.equal(await history.page.locator(".answer").textContent(), text);
  } finally { await history.close(); }
});

for (const path of [`/s/${SESSION_ULID}/approval/pending`, `/high/s/${SESSION_ULID}`]) {
  test(`no-argument reads remain understandable and require a decision on ${path}`, async () => {
    const s = await open(browser, built, { me: me("device"), sessions: [summary()], events: wireOf([...opening(), tool(6, "toolu_status", "create", { title: "mcp__alethio__agents__status", kind: "other", raw_input: {} }), approvalRequest(7, REQ1, "toolu_status")]) }, path);
    try {
      const card = s.page.getByTestId(path.startsWith("/high") ? "high-decision" : "approval-card");
      await card.waitFor();
      assert.match((await card.textContent()) ?? "", /Check helper status/);
      assert.match((await card.textContent()) ?? "", /No arguments required\./);
      assert.equal(await card.locator("pre").count(), 0);
      assert.equal(await card.getByRole("button", { name: "Allow", exact: true }).isEnabled(), true);
      assert.equal(s.seen.filter((request) => request.method === "POST").length, 0);
      assert.deepEqual(s.errors, []);
    } finally { await s.close(); }
  });
}

test("switching sessions displays complete history without reusing the previous answer", async () => {
  const nextId = "01JC0000000000000000000099";
  const first = "Shared answer prefix. ";
  const second = first + "The second session's historical answer. ".repeat(30);
  const api: Api = { me: me("device"), sessions: [summary({ title: "Session A", state: "idle", pending_approvals: 0 }), summary({ session: `session:${nextId}`, title: "Session B", state: "idle", pending_approvals: 0 })], events: wireOf([...opening(), chunk(6, "answer", first), status(7, "idle")]) };
  const s = await open(browser, built, api, `/s/${SESSION_ULID}`, { width: 1440, height: 900 });
  try {
    await s.page.locator(".answer").waitFor();
    assert.equal(await s.page.locator(".answer").textContent(), first);
    api.events = wireOf([...opening(), chunk(6, "answer", second), status(7, "idle")]).map((event) => ({ ...event, session: `session:${nextId}` }));
    await s.page.getByRole("link", { name: /Session B/ }).first().click();
    await s.page.locator(`[data-testid="session"][data-session-ulid="${nextId}"] .answer`).waitFor();
    assert.equal(await s.page.locator(".answer").textContent(), second);
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});
