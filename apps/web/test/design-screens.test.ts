import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Browser, Page } from "playwright";
import { REQ1, SESSION_ULID } from "../../../packages/protocol/ts/test/events.ts";
import { fixture } from "./design-fixtures.ts";
import { bundle, launch, open, type Bundle } from "./pwa.ts";

let browser: Browser;
let built: Bundle;
const require = createRequire(import.meta.url);
const shots = process.env.ALETHIO_DESIGN_SHOTS;
before(async () => {
  [browser, built] = await Promise.all([launch(), bundle()]);
  if (shots) mkdirSync(shots, { recursive: true });
});
after(() => browser?.close());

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
        const buttons = view.page.locator(".high-decision-actions .btn");
        for (const button of await buttons.all()) {
          await button.scrollIntoViewIfNeeded();
          const bounds = await button.boundingBox();
          assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= 845, "every phone decision remains reachable without a fixed overlay");
        }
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

test("at desktop width a task can be allowed onto other machines from either New task layout, with the keyboard", async () => {
  for (const width of [1280, 900]) for (const path of ["/new", "/high"]) {
    const view = await open(browser, built, fixture(), path, { width, height: 800 });
    try {
      const at = `${path} at ${width}`;
      await view.page.getByTestId("pick-model").waitFor({ state: "attached" });
      if (path === "/high") await view.page.getByRole("button", { name: /^Show details/ }).click();
      const box = view.page.getByRole("checkbox", { name: "Let agents use my other machines" });
      assert.ok(await box.isVisible(), `${at}: the checkbox is hidden`);
      assert.ok(await view.page.getByTestId("new-task-machines-note").isVisible(), `${at}: its note is hidden`);
      await view.page.getByTestId("prompt").focus();
      for (let tabs = 0; tabs < 40 && !await box.evaluate((element) => element === document.activeElement); tabs++) await view.page.keyboard.press("Tab");
      await view.page.keyboard.press("Space");
      assert.ok(await box.isChecked(), `${at}: Tab and Space do not reach it`);
      await noHorizontalOverflow(view.page, at);
    } finally { await view.close(); }
  }
});

test("at desktop width the reason a harness is not ready on the picked machine shows, though another machine has it ready", async () => {
  for (const width of [1280, 900]) for (const path of ["/new", "/high"]) {
    const api = fixture();
    const codex = api.nodes![1]!.capabilities.harnesses.find((harness) => harness.id === "codex")!;
    Object.assign(codex, { state: "broken", detail: "initialize timed out" });
    const view = await open(browser, built, api, path, { width, height: 800 });
    try {
      const at = `${path} at ${width}`;
      await view.page.getByTestId("pick-model").waitFor({ state: "attached" });
      if (path === "/high") await view.page.getByRole("button", { name: /^Show details/ }).click();
      await view.page.getByRole("button", { name: /^Machine/ }).click();
      await view.page.getByTestId("new-task-node").getByText("ec2-builder").last().click();
      const reason = view.page.locator('[data-testid="harness-unready"][data-harness="codex"]');
      await reason.waitFor({ state: "attached" });
      assert.ok(await reason.isVisible(), `${at}: the reason is hidden`);
      assert.match((await reason.textContent()) ?? "", /initialize timed out/);
      await noHorizontalOverflow(view.page, at);
    } finally { await view.close(); }
  }
});
