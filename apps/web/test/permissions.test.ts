import type { HarnessId, HarnessInfo } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { harnessView, type Harness } from "../src/scope.ts";
import { me, PERMISSIONS, pendingEvents, SESSION_ULID, summary, type KindName } from "./fixtures.ts";
import { bundle, launch, open, type Bundle } from "./pwa.ts";

let browser: Browser;
let b: Bundle;
before(async () => {
  [browser, b] = await Promise.all([launch(), bundle()]);
});
after(() => browser.close());

const base: HarnessInfo = { id: "codex" as HarnessId, version: "0.165.0", adapter_version: "2.5.0", models: [], efforts: [], state: "broken", detail: "timed out", approval_model: "escalation_only", auth: "gateway_api_key" };
const h = (o: Partial<Harness>): Harness => ({ ...base, ...o });

test("harness view: starting, retrying, broken, ready and not installed", () => {
  assert.equal(harnessView(h({ probe: { attempt: 0, next_at: null, last_error: null } })), "starting");
  assert.equal(harnessView(h({ probe: { attempt: 2, next_at: "2026-11-06T12:00:00.000Z", last_error: "exited: 1" } })), "retrying");
  assert.equal(harnessView(h({ probe: { attempt: 8, next_at: null, last_error: "gave up" } })), "broken");
  assert.equal(harnessView(h({})), "broken", "an M4 node's broken harness has no probe");
  assert.equal(harnessView(h({ state: "ready", probe: { attempt: 1, next_at: null, last_error: null } })), "ready");
  assert.equal(harnessView(h({ state: "not_installed" })), "not_installed");
});

const count = (page: import("playwright").Page, testid: string) => page.locator(`[data-testid=${testid}]`).count();

test("actions follow permissions", async () => {
  const shown: Record<string, unknown> = {};
  for (const k of Object.keys(PERMISSIONS) as KindName[]) {
    const p = PERMISSIONS[k];
    const api = { me: me(k), sessions: [summary()], events: pendingEvents() };
    const s = await open(browser, b, api, `/s/${SESSION_ULID}`);
    await s.page.getByTestId("approval-card").waitFor();
    const reason = await s.page.getByTestId("approve-on-phone").getAttribute("data-reason", { timeout: 500 }).catch(() => null);
    const session = { options: (await count(s.page, "approval-option")) > 0, reason, stop: (await count(s.page, "stop")) === 1 };
    await s.page.goto("/");
    await s.page.getByTestId("session-row").waitFor();
    const list = { newTask: (await count(s.page, "new-task")) === 1 };
    await s.page.goto("/settings");
    await s.page.getByTestId("settings-approvals").waitFor();
    const settings = {
      toggle: (await count(s.page, "approvals-phone-only")) === 1,
      state: (await count(s.page, "approvals-phone-only-state")) === 1,
      pairKind: (await count(s.page, "pair-kind")) === 1,
    };
    shown[k] = { session, list, settings };
    assert.deepEqual(
      { session, list, settings },
      {
        session: { options: p.includes("approve"), reason: p.includes("approve") ? null : k === "viewer" ? "view" : "phone-only", stop: p.includes("act") },
        list: { newTask: p.includes("act") },
        settings: { toggle: p.includes("settings"), state: !p.includes("settings"), pairKind: p.includes("grant") },
      },
      k,
    );
    assert.deepEqual(await s.page.evaluate(() => document.documentElement.dataset.kind), k.startsWith("desktop") ? "desktop" : k);
    assert.deepEqual(s.errors, [], k);
    await s.close();
  }
});

test("the phone's approval setting is a checkbox that saves; other devices see its state", async () => {
  const phone = await open(browser, b, { me: me("device"), settings: { approvals_from_phone_only: true } }, "/settings");
  const box = phone.page.getByTestId("approvals-phone-only");
  assert.equal(await box.isChecked(), true, "on by default");
  await box.uncheck();
  await phone.page.waitForFunction(() => !(document.querySelector("[data-testid=approvals-phone-only]") as HTMLInputElement).checked);
  assert.deepEqual(phone.seen.filter((r) => r.method === "PUT").map((r) => [r.path, r.body]), [["/api/me/settings", { approvals_from_phone_only: false }]]);
  await phone.close();
  const desk = await open(browser, b, { me: me("desktop"), settings: { approvals_from_phone_only: false } }, "/settings");
  assert.equal(await desk.page.getByTestId("approvals-phone-only-state").getAttribute("data-on"), "false");
  await desk.close();
});

test("pair-kind mints a code of the chosen kind; only a phone code shows a link", async () => {
  const s = await open(browser, b, { me: me("device") }, "/settings");
  const minted: Record<string, { code: string; link: boolean }> = {};
  for (const kind of ["node", "desktop", "device"]) {
    await s.page.locator(`[data-testid=pair-kind] [data-value=${kind}]`).click();
    await s.page.getByTestId("mint-pair-link").click();
    await s.page.locator(`[data-testid=pair-kind-code][data-kind=${kind}]`).waitFor();
    minted[kind] = { code: (await s.page.getByTestId("pair-kind-code").textContent())!.trim(), link: (await count(s.page, "pair-link")) === 1 };
  }
  assert.deepEqual(s.seen.filter((r) => r.path === "/api/pair/codes").map((r) => r.body), [{ kind: "node" }, { kind: "desktop" }, { kind: "device" }]);
  assert.deepEqual(minted, { node: { code: "1234-567890123456", link: false }, desktop: { code: "1234-567890123456", link: false }, device: { code: "1234-567890123456", link: true } });
  assert.equal(await s.page.getByTestId("pair-link").getAttribute("href"), "http://pwa.test/#pair=1234-567890123456.tkt");
  await s.close();
});

test("a permission change shows within one poll, with no reload", async () => {
  const api = { me: me("desktop"), sessions: [summary()], events: pendingEvents() };
  const s = await open(browser, b, api, "/");
  await s.page.getByTestId("new-task").waitFor();
  await s.page.evaluate(() => ((window as unknown as { __same: boolean }).__same = true));
  api.me = me("viewer");
  await s.page.getByTestId("new-task").waitFor({ state: "detached", timeout: 4000 });
  assert.equal(await s.page.evaluate(() => (window as unknown as { __same?: boolean }).__same), true, "the same page, not a reload");
  await s.page.getByTestId("session-row").click();
  assert.equal(await s.page.getByTestId("approve-on-phone").getAttribute("data-reason"), "view");
  await s.close();
});

test("the session screen offers approval once the phone turns phone-only off, with no reload", async () => {
  const api = { me: me("desktop_phone_only"), sessions: [summary()], events: pendingEvents() };
  const s = await open(browser, b, api, `/s/${SESSION_ULID}`);
  assert.equal(await s.page.getByTestId("approve-on-phone").getAttribute("data-reason"), "phone-only");
  await s.page.evaluate(() => ((window as unknown as { __same: boolean }).__same = true));
  api.me = me("desktop");
  await s.page.getByTestId("approval-option").first().waitFor({ timeout: 5000 });
  assert.equal(await s.page.evaluate(() => (window as unknown as { __same?: boolean }).__same), true, "the same page, not a reload");
  assert.deepEqual(s.errors, []);
  await s.close();
});

test("no #view handling remains", async () => {
  const s = await open(browser, b, { me: null }, "/#view=1234-567890123456");
  await s.page.getByTestId("pair").waitFor();
  assert.deepEqual(s.seen.filter((r) => r.method === "POST"), [], "the page claims nothing from the fragment");
  assert.equal(await s.page.getByTestId("pair-code").inputValue(), "", "the code is not filled in");
  await s.close();
});
