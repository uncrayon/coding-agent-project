import { parseApi, type WorkItem } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser, Page, Route } from "playwright";
import { me, summary } from "./fixtures.ts";
import { node } from "./login-fixtures.ts";
import { bundle, launch, open, type Api, type Bundle } from "./pwa.ts";

let browser: Browser;
let built: Bundle;
before(async () => {
  [browser, built] = await Promise.all([launch(), bundle()]);
});
after(() => browser.close());

function item(number: number, state: WorkItem["state"] = "open"): WorkItem {
  const parsed = parseApi("work_item", JSON.stringify({
    id: `wi_01JC2G7Q8M3X9K4T5V6W${String(number).padStart(6, "0")}`,
    source: "gh", event: "issue_comment", repo: "acme/widgets", number,
    title: `Fix widget ${number}`, url: `https://github.com/acme/widgets/issues/${number}`,
    author: "octo-dev", body: `Fix widget ${number}`, delivery: `delivery-${number}`,
    created_at: "2026-11-05T08:00:00.123Z", state,
  }));
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.value;
}

function fixture(items: WorkItem[]): Api & { reply: NonNullable<Api["reply"]> } {
  return {
    me: me("device"), nodes: [node()], sessions: [summary({ pending_approvals: 7 })],
    reply: { "GET /api/work-items": { status: 200, body: items } },
  };
}

const inbox = (page: Page) => page.locator(".sidebar-actions").getByRole("link", { name: /^Inbox/ });

test("footer icons count open Inbox rows and preserve machine status and navigation", async () => {
  const s = await open(browser, built, fixture([item(1), item(2, "dismissed"), item(3)]), "/", { width: 1200, height: 900 });
  try {
    await s.page.getByRole("link", { name: "Inbox, 2 pending notifications", exact: true }).waitFor();
    const actions = s.page.locator(".sidebar-actions");
    assert.deepEqual(await actions.getByRole("link").evaluateAll((links) => links.map((link) => ({
      href: link.getAttribute("href"), label: link.getAttribute("aria-label"), title: link.getAttribute("title"),
      svg: link.querySelector("svg")?.getAttribute("aria-hidden"),
      width: link.getBoundingClientRect().width, height: link.getBoundingClientRect().height,
    }))), [
      { href: "/inbox", label: "Inbox, 2 pending notifications", title: "Inbox, 2 pending notifications", svg: "true", width: 44, height: 44 },
      { href: "/settings", label: "Settings", title: "Settings", svg: "true", width: 44, height: 44 },
    ]);
    assert.equal(await actions.locator(".sidebar-inbox-count").textContent(), "2");
    assert.equal(await actions.locator(".sidebar-inbox-count").getAttribute("aria-hidden"), "true");
    assert.equal((await s.page.locator(".sidebar-machines>a").textContent())?.replace(/\s+/g, " "), "laptoponline");
    await inbox(s.page).focus();
    assert.deepEqual(await inbox(s.page).evaluate((link) => ({ width: getComputedStyle(link).outlineWidth, style: getComputedStyle(link).outlineStyle })), { width: "3px", style: "solid" });
    await inbox(s.page).click();
    await s.page.getByTestId("work-item").first().waitFor();
    assert.equal(new URL(s.page.url()).pathname, "/inbox");
    assert.equal(await inbox(s.page).getAttribute("aria-current"), "page");
    assert.deepEqual(await s.page.getByTestId("work-item").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-number"))), ["1", "3"]);
    assert.equal(s.seen.filter((request) => request.path === "/api/work-items").length, 1, "mounting Inbox reuses the directory poll");
    await actions.getByRole("link", { name: "Settings", exact: true }).click();
    await s.page.getByTestId("settings").waitFor();
    assert.equal(new URL(s.page.url()).pathname, "/settings");
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});

test("unknown and empty counts hide the badge, and polling shows arrivals before visiting Inbox", async () => {
  const api = fixture([]);
  api.reply["GET /api/work-items"] = { status: 503, body: { error: "unavailable" } };
  const s = await open(browser, built, api, "/", { width: 1200, height: 900 });
  try {
    await inbox(s.page).waitFor();
    assert.equal(await inbox(s.page).getAttribute("aria-label"), "Inbox");
    assert.equal(await inbox(s.page).locator(".sidebar-inbox-count").count(), 0);
    api.reply["GET /api/work-items"] = { status: 200, body: [] };
    await s.page.getByRole("link", { name: "Inbox, 0 pending notifications", exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await inbox(s.page).locator(".sidebar-inbox-count").count(), 0);
    api.reply["GET /api/work-items"] = { status: 200, body: [item(1)] };
    await s.page.getByRole("link", { name: "Inbox, 1 pending notification", exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await inbox(s.page).locator(".sidebar-inbox-count").textContent(), "1");
    assert.equal(new URL(s.page.url()).pathname, "/");
    api.reply["GET /api/work-items"] = { status: 503, body: { error: "unavailable" } };
    await s.page.waitForResponse((response) => response.url().endsWith("/api/work-items") && response.status() === 503);
    assert.equal(await inbox(s.page).getAttribute("aria-label"), "Inbox, 1 pending notification");
    await inbox(s.page).click();
    await s.page.getByTestId("work-item").waitFor();
    assert.equal(await s.page.getByTestId("work-item").getAttribute("data-number"), "1");
  } finally { await s.close(); }
});

test("large counts retain the exact accessible count and mobile actions close navigation", async () => {
  const s = await open(browser, built, fixture(Array.from({ length: 100 }, (_, index) => item(index + 1))), "/");
  try {
    await s.page.getByRole("button", { name: "Open navigation", exact: true }).click();
    await s.page.getByRole("link", { name: "Inbox, 100 pending notifications", exact: true }).waitFor();
    assert.equal(await inbox(s.page).locator(".sidebar-inbox-count").textContent(), "99+");
    await inbox(s.page).click();
    await s.page.getByTestId("inbox").waitFor();
    assert.equal(await s.page.getByRole("button", { name: "Open navigation", exact: true }).getAttribute("aria-expanded"), "false");
    assert.equal(await s.page.getByRole("button", { name: "Close navigation", exact: true }).count(), 0);
    assert.equal(await s.page.getByTestId("work-item").count(), 100);
    await s.page.getByRole("button", { name: "Open navigation", exact: true }).click();
    await s.page.locator(".sidebar-actions").getByRole("link", { name: "Settings", exact: true }).click();
    await s.page.getByTestId("settings").waitFor();
    assert.equal(new URL(s.page.url()).pathname, "/settings");
    assert.equal(await s.page.getByRole("button", { name: "Close navigation", exact: true }).count(), 0);
  } finally { await s.close(); }
});

test("overlapping successful dismissals update rows and count and survive stale polls and navigation", async () => {
  const api = fixture([item(1), item(2)]);
  const s = await open(browser, built, api, "/inbox", { width: 1200, height: 900 });
  const pending: Route[] = [];
  try {
    await s.page.route("**/api/work-items/*/dismiss", (route) => { pending.push(route); });
    await s.page.getByTestId("work-item").first().waitFor();
    for (const number of [1, 2]) {
      const row = s.page.locator(`[data-testid=work-item][data-number="${number}"]`);
      await row.getByTestId("work-item-open").click();
      const sent = s.page.waitForRequest((request) => request.url().endsWith(`/work-items/${item(number).id}/dismiss`));
      await row.getByTestId("work-item-dismiss").click();
      await sent;
    }
    assert.equal(pending.length, 2);
    for (const route of pending.reverse()) await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    await s.page.getByTestId("empty-inbox").waitFor();
    assert.equal(await inbox(s.page).getAttribute("aria-label"), "Inbox, 0 pending notifications");
    assert.equal(await inbox(s.page).locator(".sidebar-inbox-count").count(), 0);
    await s.page.waitForResponse((response) => response.url().endsWith("/api/work-items"));
    await s.page.locator(".sidebar-brand>a").click();
    await s.page.getByTestId("sessions").waitFor();
    await inbox(s.page).click();
    await s.page.getByTestId("empty-inbox").waitFor();
    assert.equal(await s.page.getByTestId("work-item").count(), 0);
    assert.equal(await inbox(s.page).getAttribute("aria-label"), "Inbox, 0 pending notifications");
    assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});

test("failed dismissal and starting a task preserve the pending notification", async () => {
  const work = item(1);
  const api = fixture([work]);
  api.reply[`POST /api/work-items/${work.id}/dismiss`] = { status: 500, body: { error: "unavailable" } };
  const s = await open(browser, built, api, "/inbox", { width: 1200, height: 900 });
  try {
    await s.page.getByTestId("work-item-open").click();
    assert.equal(await inbox(s.page).getAttribute("aria-label"), "Inbox, 1 pending notification");
    const failed = s.page.waitForResponse((response) => response.url().endsWith("/dismiss"));
    await s.page.getByTestId("work-item-dismiss").click();
    assert.equal((await failed).status(), 500);
    assert.equal(await s.page.getByTestId("work-item").count(), 1);
    assert.equal(await inbox(s.page).getAttribute("aria-label"), "Inbox, 1 pending notification");
    await s.page.getByTestId("work-item-start").click();
    await s.page.getByTestId("new-task-sheet").waitFor();
    assert.equal(new URL(s.page.url()).pathname, "/new");
    assert.equal(await s.page.getByTestId("prompt").inputValue(), "Fix widget 1\n\n(From https://github.com/acme/widgets/issues/1)");
    assert.equal(await inbox(s.page).getAttribute("aria-label"), "Inbox, 1 pending notification");
    await inbox(s.page).click();
    await s.page.getByTestId("work-item").waitFor();
    assert.equal(await s.page.getByTestId("work-item").count(), 1);
    assert.deepEqual(s.seen.filter((request) => request.method === "POST").map((request) => ({ path: request.path, body: request.body })), [{ path: `/api/work-items/${work.id}/dismiss`, body: {} }]);
  } finally { await s.close(); }
});
