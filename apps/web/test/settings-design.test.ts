import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFileSync } from "node:fs";
import { parseApi } from "@alethio/protocol";
import type { Browser } from "playwright";
import { me } from "./fixtures.ts";
import { bundle, launch, open, type Bundle } from "./pwa.ts";

const parsed = parseApi("node_view_list", readFileSync(new URL("../../../packages/protocol/fixtures/valid/api.node_view_list/two.json", import.meta.url), "utf8"));
if (!parsed.ok) throw new Error(parsed.message);
const nodes = parsed.value;
let browser: Browser;
let b: Bundle;
before(async () => {
  [browser, b] = await Promise.all([launch(), bundle()]);
  b.css += readFileSync(new URL("../src/settings.css", import.meta.url), "utf8");
});
after(() => browser.close());

test("settings groups harness installations and links to real machine cards", async () => {
  const s = await open(browser, b, { me: me("device"), nodes }, "/settings", { width: 1440, height: 900 });
  const row = s.page.getByTestId("harness-row");
  await row.waitFor();
  assert.equal(await row.count(), 1, "the same harness on two nodes has one table row");
  assert.match((await row.textContent()) ?? "", /Claude Code/);
  assert.match((await row.textContent()) ?? "", /deepseek-flash/);
  assert.equal(await row.locator("a").count(), 2);
  assert.equal(await s.page.getByTestId("machine").count(), 2);
  assert.match((await s.page.locator(".settings-keys").textContent()) ?? "", /deepseek.*configured on laptop, n2/);
  await s.page.getByTestId("settings-nav").filter({ hasText: "Machines" }).click();
  assert.equal(await s.page.getByTestId("settings-nav").filter({ hasText: "Machines" }).getAttribute("aria-current"), "page");
  await s.page.locator('.machine[data-name="laptop"] .machine-head').click();
  assert.equal(await s.page.getByTestId("machine-agent").count(), 1);
  await s.page.getByTestId("machine-agent").click();
  assert.match(new URL(s.page.url()).pathname, /^\/s\/01JC2G7Q8M3X9K4T5V6W7Y8Z9A$/);
  assert.deepEqual(s.errors, []);
  await s.close();
});

test("phone settings keeps the table, permission switch and pairing controls reachable", async () => {
  const s = await open(browser, b, { me: me("device"), nodes }, "/settings", { width: 390, height: 640 });
  await s.page.getByTestId("harness-row").waitFor();
  assert.equal(await s.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await s.page.getByTestId("settings-nav").filter({ hasText: "Permissions" }).click();
  await s.page.getByTestId("approvals-phone-only").uncheck();
  await s.page.getByTestId("settings-nav").filter({ hasText: "Pairing" }).click();
  await s.page.locator('#pairing button[data-value="node"]').click();
  await s.page.getByTestId("mint-pair-link").click();
  await s.page.getByTestId("pair-kind-code").waitFor();
  assert.equal((await s.page.getByTestId("pair-kind-code").textContent())?.trim(), "1234-567890123456");
  const writes = s.seen.filter((r) => r.method !== "GET");
  assert.deepEqual(writes.map((r) => [r.method, r.path, r.body]), [
    ["PUT", "/api/me/settings", { approvals_from_phone_only: false }],
    ["POST", "/api/pair/codes", { kind: "node" }],
  ]);
  assert.deepEqual(s.errors, []);
  await s.close();
});

test("read-only settings displays policy without offering a native setup or permission change", async () => {
  const s = await open(browser, b, { me: me("viewer"), nodes }, "/settings");
  await s.page.getByTestId("settings-approvals").waitFor();
  assert.equal(await s.page.getByTestId("approvals-phone-only").count(), 0);
  assert.equal(await s.page.getByTestId("mint-pair-link").count(), 0);
  assert.equal(await s.page.getByTestId("settings-open-setup").count(), 0);
  assert.match((await s.page.getByTestId("approvals-phone-only-state").textContent()) ?? "", /phone/);
  await s.close();
});
