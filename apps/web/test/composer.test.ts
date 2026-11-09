import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { opening, SESSION, status } from "../../../packages/protocol/ts/test/events.ts";
import { me, SESSION_ULID, summary, type KindName } from "./fixtures.ts";
import { bundle, launch, open, wireOf, type Api, type Bundle } from "./pwa.ts";

let browser: Browser;
let b: Bundle;
before(async () => {
  [browser, b] = await Promise.all([launch(), bundle()]);
});
after(() => browser.close());

const ENDS = "2026-11-05T11:00:00Z";
const conversation = (turn: number, state = "idle", max_turns = 32) => summary({ state, pending_approvals: 0, conversation: { turn, max_turns, ends_at: ENDS } });
const idleEvents = () => wireOf([...opening(), status(6, "idle")]);
const MESSAGES = `POST /api/sessions/${SESSION_ULID}/messages`;

async function at(api: Omit<Api, "me">, k: KindName = "desktop_phone_only") {
  const s = await open(browser, b, { me: me(k), events: idleEvents(), ...api }, `/s/${SESSION_ULID}`);
  await s.page.getByTestId("conversation-limits").waitFor();
  return s;
}

test("an idle conversation takes a follow-up from any device that can act", async () => {
  const s = await at({ sessions: [conversation(1)], reply: { [MESSAGES]: { status: 200, body: { seq: 7 } } } });
  assert.match((await s.page.getByTestId("conversation-limits").textContent())!, /^Turn 1 of 32, ends at /);
  assert.equal((await s.page.getByTestId("stop").textContent())!.trim(), "End session", "Stop says it ends the conversation");
  await s.page.getByTestId("follow-up").fill("now add a test");
  await s.page.getByTestId("follow-up-send").click();
  await s.page.waitForFunction(() => (document.querySelector("[data-testid=follow-up]") as HTMLTextAreaElement).value === "");
  const sent = s.seen.filter((r) => r.method === "POST");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.path, `/api/sessions/${SESSION_ULID}/messages`);
  assert.equal((sent[0]!.body as { text: string }).text, "now add a test");
  assert.match((sent[0]!.body as { client_request_id: string }).client_request_id, /^crq_[0-9a-f]{32}$/);
  await s.close();
});

test("the control plane's refusals show inline", async () => {
  const refusals: [string, unknown, number][] = [
    ["busy", { error: "busy", why: "turn" }, 409],
    ["busy", { error: "busy", why: "descendants" }, 409],
    ["turn_limit", { error: "turn_limit", max_turns: 32 }, 409],
    ["too_large", { error: "too_large" }, 413],
    ["not_conversation", { error: "not_conversation" }, 409],
  ];
  const shown: string[] = [];
  for (const [code, body, statusCode] of refusals) {
    const s = await at({ sessions: [conversation(1)], reply: { [MESSAGES]: { status: statusCode, body } } });
    await s.page.getByTestId("follow-up").fill("x");
    await s.page.getByTestId("follow-up-send").click();
    const err = s.page.getByTestId("follow-up-error");
    await err.waitFor();
    assert.equal(await err.getAttribute("data-error"), code);
    shown.push((await err.textContent())!);
    await s.close();
  }
  assert.equal(new Set(shown).size, shown.length, "each refusal says something of its own");
});

test("the composer waits while the agent works, while descendants live, and at the turn limit", async () => {
  const cases: [string, Omit<Api, "me">][] = [
    ["running", { sessions: [conversation(1, "running")], events: wireOf([...opening()]) }],
    ["descendants", { sessions: [conversation(1), summary({ session: "session:01JC0000000000000000000009", state: "running", tree: { root: SESSION, parent: SESSION, name: "alpha", depth: 1, origin: "spawn" } })] }],
    ["turn limit", { sessions: [conversation(32)] }],
  ];
  for (const [why, api] of cases) {
    const s = await at(api);
    assert.equal(await s.page.getByTestId("follow-up").isDisabled(), true, why);
    assert.equal(await s.page.getByTestId("follow-up-send").isDisabled(), true, why);
    await s.close();
  }
});

test("no composer without act, or on a session that is not a conversation", async () => {
  const viewer = await at({ sessions: [conversation(1)] }, "viewer");
  assert.equal(await viewer.page.getByTestId("follow-up").count(), 0);
  await viewer.close();
  const plain = await open(browser, b, { me: me("device"), sessions: [summary({ state: "idle", pending_approvals: 0 })], events: idleEvents() }, `/s/${SESSION_ULID}`);
  await plain.page.getByTestId("stop").waitFor();
  assert.equal(await plain.page.getByTestId("follow-up").count(), 0);
  assert.equal(await plain.page.getByTestId("conversation-limits").count(), 0);
  assert.equal((await plain.page.getByTestId("stop").textContent())!.trim(), "Stop");
  await plain.close();
});

test("an ended conversation names the limit that ended it", async () => {
  const done = wireOf([...opening(), status(6, "done", { stop_reason: "end_turn" })]);
  const s = await at({ sessions: [conversation(32, "done")], events: done });
  assert.equal(await s.page.getByTestId("conversation-limits").getAttribute("data-limit"), "turn");
  assert.equal(await s.page.getByTestId("follow-up").count(), 0);
  await s.close();
});

test("New task starts a conversation unless follow-ups are unchecked", async () => {
  const nodes = JSON.parse(readFileSync(new URL("../../../packages/protocol/fixtures/valid/api.node_view_list/two.json", import.meta.url), "utf8"));
  const sent: unknown[] = [];
  for (const keep of [true, false]) {
    const s = await open(browser, b, { me: me("desktop_phone_only"), nodes, reply: { "POST /api/sessions": { status: 404, body: { error: "not_found" } } } }, "/new");
    await s.page.getByTestId("prompt").fill("write the notes");
    if (!keep) await s.page.getByTestId("new-task-follow-ups").uncheck();
    await s.page.locator("[data-testid=start]:not([disabled])").click();
    await s.page.getByRole("alert").waitFor();
    sent.push((s.seen.find((r) => r.method === "POST" && r.path === "/api/sessions")!.body as { conversation: boolean }).conversation);
    await s.close();
  }
  assert.deepEqual(sent, [true, false]);
});
