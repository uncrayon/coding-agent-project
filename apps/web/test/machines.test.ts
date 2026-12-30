import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { NodeView } from "@alethio/protocol";
import type { Browser, Page } from "playwright";
import { me, type KindName } from "./fixtures.ts";
import { node, NODE_B, ulid } from "./login-fixtures.ts";
import { bundle, launch, open, type Api, type Bundle, type Seen } from "./pwa.ts";

let browser: Browser;
let b: Bundle;
before(async () => {
  [browser, b] = await Promise.all([launch(), bundle()]);
});
after(() => browser.close());

const REMOVE = `DELETE /api/nodes/${ulid(NODE_B)}`;
const replica = JSON.parse(readFileSync(join(import.meta.dirname, "../../../packages/protocol/fixtures/valid/api.replication_status/canonical.json"), "utf8"));

const laptop = (o: Partial<NodeView> = {}): NodeView => ({ ...node(), home: true, ...o });
const server = (o: Partial<NodeView> = {}): NodeView => ({ ...node({ id: NODE_B, name: "server" }), live_sessions: 2, ...o });

const card = (page: Page, name: string) => page.locator(`[data-testid=machine][data-name=${name}]`);
const deletes = (seen: Seen[]) => seen.filter((r) => r.method === "DELETE").map((r) => r.path);
const words = async (page: Page) => (await page.getByRole("dialog", { name: "Remove machine" }).innerText()).replace(/\s+/g, " ");

async function machines(api: Partial<Api> = {}, kind: KindName = "desktop_phone_only") {
  const s = await open(browser, b, { me: me(kind), nodes: [laptop(), server()], ...api }, "/machines");
  await s.page.getByTestId("machine").first().waitFor();
  return s;
}

async function openSheet(page: Page, name: string) {
  await card(page, name).getByTestId("machine-head").click();
  await card(page, name).getByTestId("machine-remove").click();
}

test("the sheet names the machine and what stops, and keeping it sends nothing", async () => {
  const s = await machines();
  assert.equal(await s.page.getByTestId("machine-remove").count(), 0, "a closed card offers nothing to remove");
  await openSheet(s.page, "server");
  assert.equal(
    await words(s.page),
    "Remove server? It loses access at once. 2 running agents stop, and work they have not sent back is lost. Files and keys already on that machine stay there. To use it again, add it with a new code. Remove server Keep it",
  );
  await s.page.getByRole("button", { name: "Keep it" }).click();
  assert.equal(await s.page.getByRole("dialog").count(), 0);
  assert.deepEqual(deletes(s.seen), []);
  assert.deepEqual(s.errors, []);
  await s.close();
});

test("one running agent, or none, reads as one or not at all", async () => {
  const one = await machines({ nodes: [server({ live_sessions: 1 })] });
  await openSheet(one.page, "server");
  assert.match(await words(one.page), / at once\. 1 running agent stops, and work it has not sent back is lost\. Files /);
  await one.close();
  const none = await machines({ nodes: [server({ live_sessions: 0 })] });
  await openSheet(none.page, "server");
  assert.match(await words(none.page), / at once\. Files /);
  await none.close();
});

test("confirming sends one DELETE and closes the sheet", async () => {
  const api = { me: me("desktop_phone_only"), nodes: [laptop(), server()], reply: { [REMOVE]: { status: 204, body: null } } };
  const s = await open(browser, b, api, "/machines");
  await openSheet(s.page, "server");
  await s.page.getByTestId("machine-remove-confirm").click();
  await s.page.getByRole("dialog").waitFor({ state: "detached" });
  assert.deepEqual(deletes(s.seen), [`/api/nodes/${ulid(NODE_B)}`]);
  api.nodes = [laptop()];
  await card(s.page, "server").waitFor({ state: "detached" });
  assert.deepEqual(s.errors, []);
  await s.close();
});

test("a failed removal keeps the sheet and says so", async () => {
  const s = await machines({ reply: { [REMOVE]: { status: 500, body: {} } } });
  await openSheet(s.page, "server");
  await s.page.getByTestId("machine-remove-confirm").click();
  assert.equal(await s.page.getByRole("alert").textContent(), "server was not removed. Try again.");
  assert.equal(await s.page.getByTestId("machine-remove-confirm").isEnabled(), true);
  await s.close();
});

test("the home machine is labelled, warns that imports stop, and shows why it cannot be removed", async () => {
  const why = "this is the machine Alethio itself runs on";
  const s = await machines({ reply: { [`DELETE /api/nodes/${ulid(node().node)}`]: { status: 409, body: { error: "not_allowed", message: why } } } });
  assert.equal(await card(s.page, "laptop").getByTestId("machine-home").textContent(), "The only machine that can import and copy whole projects.");
  assert.equal(await card(s.page, "laptop").locator(".tag").textContent(), "home");
  assert.equal(await card(s.page, "server").getByTestId("machine-home").count(), 0);
  assert.equal(await card(s.page, "server").locator(".tag").count(), 0);
  await openSheet(s.page, "laptop");
  assert.match(await words(s.page), /This is your home machine\. Importing and copying whole projects stops until you add a new machine\./);
  await s.page.getByTestId("machine-remove-confirm").click();
  assert.equal(await s.page.getByRole("alert").textContent(), why);
  await s.close();
});

test("only a device that may act can remove, and not on a read-only copy", async () => {
  const viewer = await machines({}, "viewer");
  await card(viewer.page, "server").getByTestId("machine-head").click();
  await card(viewer.page, "server").getByText("No live agents.").waitFor();
  assert.equal(await viewer.page.getByTestId("machine-remove").count(), 0);
  await viewer.close();

  const s = await machines({ reply: { "GET /api/replication": { status: 200, body: replica } } });
  await card(s.page, "server").getByTestId("machine-head").click();
  await s.page.locator("[data-testid=machine-remove][disabled]").waitFor();
  await s.close();
});

test("letting agents use other machines says what a compromised one can do", async () => {
  const s = await open(browser, b, { me: me("device"), nodes: [laptop(), server()] }, "/new");
  assert.equal(await s.page.getByTestId("new-task-machines-note").textContent(), "If one machine in a task is compromised, it can start agents on the other machines you allow.");
  await s.close();
});

test("the sentence shows only where its checkbox does", async () => {
  const s = await open(browser, b, { me: me("device"), nodes: [laptop(), server()] }, "/new");
  const box = s.page.getByTestId("new-task-allow-machines");
  const note = s.page.getByTestId("new-task-machines-note");
  await box.waitFor();
  for (const width of [390, 1280]) {
    await s.page.setViewportSize({ width, height: 844 });
    assert.equal(await note.isVisible(), await box.isVisible(), `${width}px`);
  }
  await s.close();
});
