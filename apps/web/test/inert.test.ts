import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Browser, Page } from "playwright";
import { ev, opening, REQ1, SESSION_ULID, status } from "../../../packages/protocol/ts/test/events.ts";
import { me, summary } from "./fixtures.ts";
import { bundle, launch, open, wireOf, type Bundle } from "./pwa.ts";

let browser: Browser;
let b: Bundle;
before(async () => {
  [browser, b] = await Promise.all([launch(), bundle()]);
});
after(() => browser.close());

const IMG = `<img src=x onerror="window.__pwned=1">`;
const SCRIPT = `<script>window.__pwned=1</script>`;
const LINKS = `<a href="javascript:window.__pwned=1">j</a> <a href="cp://localhost/api/me">c</a> javascript:window.__pwned=1`;
const HOSTILE = `${IMG}${SCRIPT}${LINKS}`;

const agentMessage = JSON.parse(readFileSync(join(import.meta.dirname, "../../../packages/protocol/fixtures/valid/event.agent_message/canonical.json"), "utf8")).payload;

function hostileEvents() {
  return wireOf([
    ev(1, "epoch", { epoch: 16, primary: "node:01JC0000000000000000000001" }),
    ev(2, "prompt", { text: `prompt ${HOSTILE}` }, { actor: "user" }),
    status(3, "starting"),
    status(4, "running"),
    ev(5, "message_chunk", { channel: "answer", text: `answer ${HOSTILE}`, parts: 1, meta: [null] }, { actor: "agent" }),
    ev(6, "message_chunk", { channel: "thought", text: `thought ${HOSTILE}`, parts: 1, meta: [null] }, { actor: "agent" }),
    ev(7, "tool_call", { tool_call_id: "toolu_1", op: "create", title: `title ${IMG}`, kind: "edit", status: "pending", raw_input: { file_path: `${IMG}.md`, content: `content ${HOSTILE}` }, raw: {} }, { actor: "agent" }),
    ev(8, "tool_call", { tool_call_id: "toolu_2", op: "create", title: "Run", kind: "execute", status: "completed", raw_input: { command: `echo ${SCRIPT}` }, raw: {} }, { actor: "agent" }),
    ev(9, "agent_message", { ...agentMessage, message: { ...agentMessage.message, parts: [{ kind: "text", text: `message ${HOSTILE}` }, { kind: "file_ref", path: `${IMG}/diff.patch` }] } }),
    ev(10, "error", { where: "hub", message: `error ${HOSTILE}`, raw: null }, { actor: "agent" }),
    ev(11, "result", { turn: 1, text: `result ${HOSTILE}`, stop_reason: "end_turn", checks: [{ criterion: `criterion ${IMG}`, ok: false, detail: `detail ${SCRIPT}` }] }, { actor: "agent" }),
    ev(12, "approval_request", { request_id: REQ1, tool_call_id: "toolu_1", options: [{ option_id: "allow", kind: "allow_once", name: `Allow ${IMG}` }], raw: {} }, { actor: "agent" }),
  ]);
}

/** What the page made of the hostile text: elements, links, the global the payloads set, and CSP reports. */
const inspect = (page: Page) =>
  page.evaluate(() => ({
    imgs: document.querySelectorAll("img").length,
    scripts: [...document.querySelectorAll("script")].map((s) => new URL(s.src || "inline:", location.href).pathname),
    hrefs: [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")!),
    pwned: (window as unknown as { __pwned?: unknown }).__pwned,
    csp: (window as unknown as { __csp: string[] }).__csp,
    text: document.body.textContent ?? "",
  }));

test("agent text renders inert", async () => {
  const s = await open(browser, b, { me: me("device"), sessions: [summary({ last_seq: 12 })], events: hostileEvents() }, `/s/${SESSION_ULID}`);
  await s.page.getByTestId("approval-card").waitFor();
  await s.page.locator("[data-testid=raw-event][data-seq='12']").waitFor({ state: "attached" });
  for (const d of await s.page.locator("details").all()) await d.evaluate((e) => ((e as HTMLDetailsElement).open = true));
  for (const x of await s.page.getByTestId("expand").all()) await x.click();
  const seen = await inspect(s.page);
  assert.equal(seen.imgs, 0, "no element from the text");
  assert.deepEqual(seen.scripts, ["/appearance.js", "/reload.js", "/app.js"], "only the app's own scripts");
  assert.ok(seen.hrefs.every((h) => h.startsWith("/") || h === "#main-content"), `links: ${seen.hrefs.join(" ")}`);
  assert.equal(seen.pwned, undefined);
  assert.deepEqual(seen.csp, [], "nothing even reached the CSP");
  for (const where of ["prompt", "answer", "thought", "content", "title", "message", "error", "result", "criterion", "Allow"]) assert.ok(seen.text.includes(where), `${where} is on the page`);
  assert.ok(seen.text.includes(IMG) && seen.text.includes(SCRIPT) && seen.text.includes("javascript:window.__pwned=1"), "the markup shows as text");
  assert.ok(seen.text.includes(`${IMG}.md`) && seen.text.includes(`${IMG}/diff.patch`), "file names and diff paths show as text");
  assert.deepEqual(s.errors, []);
  await s.close();
});

test("a structured helper refusal keeps its explanation without a data placeholder", async () => {
  const events = wireOf([...opening(), ev(6, "agent_message", { ...agentMessage, message: { ...agentMessage.message, parts: [{ kind: "text", text: "The helper stopped at its $0.50 limit before a provider request." }, { kind: "data", data: { budget_refusal: { reason: "session_budget_reached_nanousd", cap: 500_000_000 } } }] } })]);
  const s = await open(browser, b, { me: me("device"), sessions: [summary({ last_seq: 6 })], events }, `/s/${SESSION_ULID}`);
  try {
    const message = s.page.getByTestId("block-agent-message");
    await message.waitFor();
    assert.match(await message.innerText(), /\$0\.50 limit before a provider request/);
    assert.doesNotMatch(await message.innerText(), /\[data\]/);
    await s.page.getByTestId("session-events").click();
    const row = s.page.getByTestId("event-row").filter({ hasText: "agent_message" });
    await row.locator("summary").click();
    const raw = JSON.parse(await row.getByTestId("event-envelope").textContent() ?? "{}");
    assert.equal(raw.payload.message.parts[1].data.budget_refusal.cap, 500_000_000);
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});

test("a work item link gets an href only for https:", async () => {
  const item = (id: string, url: string) => ({ id, source: "gh", event: "issue_comment", repo: "acme/app", number: 7, title: `t ${IMG}`, url, author: "octo", body: `b ${HOSTILE}`, delivery: "72d3162e-cc78-11e3-81ab-4c9367dc0958", created_at: "2026-11-05T08:00:00.123Z", state: "open" });
  const items = [item("wi_01JC0000000000000000000001", "javascript:window.__pwned=1"), item("wi_01JC0000000000000000000002", "cp://localhost/api/me"), item("wi_01JC0000000000000000000003", "https://github.com/acme/app/issues/7")];
  const s = await open(browser, b, { me: me("device"), reply: { "GET /api/work-items": { status: 200, body: items } } }, "/inbox");
  await s.page.getByTestId("work-item").first().waitFor();
  for (const x of await s.page.getByTestId("work-item-open").all()) await x.click();
  const seen = await inspect(s.page);
  assert.deepEqual(seen.hrefs.filter((href) => !href.startsWith("/") && href !== "#main-content"), ["https://github.com/acme/app/issues/7"]);
  assert.equal(seen.imgs, 0);
  assert.equal(seen.pwned, undefined);
  await s.close();
});
