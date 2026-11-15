import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { parseApi } from "@alethio/protocol";
import type { Browser } from "playwright";
import { me } from "./fixtures.ts";
import { bundle, launch, open, type Bundle } from "./pwa.ts";
import { openDesktopSettings } from "../src/desktop-settings.ts";

const parsed = parseApi("node_view_list", readFileSync(new URL("../../../packages/protocol/fixtures/valid/api.node_view_list/two.json", import.meta.url), "utf8"));
if (!parsed.ok) throw new Error(parsed.message);
const nodes = parsed.value;
let browser: Browser;
let b: Bundle;
let nativeBundle: Bundle;
before(async () => {
  [browser, b] = await Promise.all([launch(), bundle()]);
  b.css += readFileSync(new URL("../src/settings.css", import.meta.url), "utf8");
  const native = await build({
    entryPoints: [join(import.meta.dirname, "../src/main.tsx")], bundle: true, write: false, format: "esm", target: "es2022", jsx: "automatic", jsxImportSource: "preact", logLevel: "warning",
    plugins: [{ name: "native-transport-fixture", setup(build) {
      build.onLoad({ filter: /\/transport\.ts$/ }, ({ path }) => ({ contents: readFileSync(path, "utf8").replace('loc.protocol === "cp:"', "true"), loader: "ts" }));
    } }],
  });
  nativeBundle = { ...b, native: true, js: native.outputFiles[0]?.text ?? "" };
});
after(() => browser.close());

test("Settings has a visible label, larger gear and reachable target on desktop and phone", async () => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const screen = await open(browser, b, { me: me("desktop"), nodes }, "/", viewport);
    try {
      const button = screen.page.getByRole("button", { name: "Settings", exact: true });
      await button.waitFor();
      assert.equal((await button.textContent())?.trim(), "Settings");
      const target = await button.boundingBox();
      const icon = await button.locator("svg").boundingBox();
      assert.ok(target && target.height >= 44 && target.x >= 0 && target.x + target.width <= viewport.width, JSON.stringify(target));
      assert.ok(icon && icon.width >= 22 && icon.height >= 22, JSON.stringify(icon));
      await button.click();
      await screen.page.getByTestId("settings").waitFor();
      assert.deepEqual(screen.errors, []);
    } finally { await screen.close(); }
  }
});

test("native Settings handoff names only a fixed page and surfaces a refused navigation", async () => {
  const calls: { path: string; init: RequestInit | undefined }[] = [];
  const fetch = mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ path: String(input), init });
    return Response.json({ ok: true });
  });
  try {
    await openDesktopSettings("access");
    assert.deepEqual(calls, [{ path: "/desktop/settings", init: { method: "POST", headers: { "content-type": "application/json" }, body: '{"page":"access"}' } }]);
    fetch.mock.mockImplementation(async () => new Response(null, { status: 403 }));
    await assert.rejects(openDesktopSettings(), /Could not open Settings/);
  } finally { fetch.mock.restore(); }
});

test("native-return appearance hash selects the matching Settings category", async () => {
  const screen = await open(browser, b, { me: me("desktop"), nodes }, "/settings#general", { width: 1440, height: 900 });
  try {
    await screen.page.getByLabel("Classic appearance", { exact: true }).waitFor();
    assert.equal(await screen.page.getByTestId("settings-nav").filter({ hasText: "General" }).getAttribute("aria-current"), "page");
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("native Settings displays the requested panel instead of only highlighting its category", async () => {
  const screen = await open(browser, nativeBundle, { me: me("desktop"), nodes }, "/settings#general", { width: 1440, height: 900 });
  try {
    await screen.page.getByRole("heading", { name: "Appearance", exact: true }).waitFor();
    assert.equal(await screen.page.locator("#harnesses").isVisible(), false);
    assert.equal(await screen.page.locator("#machines").isVisible(), false);
    const appearance = await screen.page.getByLabel("Classic appearance", { exact: true }).boundingBox();
    assert.ok(appearance && appearance.y >= 0 && appearance.y + appearance.height <= 900, JSON.stringify(appearance));
    await screen.page.getByTestId("settings-nav").filter({ hasText: /^Machines$/ }).click();
    await screen.page.locator("#machines").waitFor();
    assert.equal(await screen.page.locator("#general").isVisible(), false);
    await screen.page.getByTestId("settings-add-machine").click();
    await screen.page.locator("#pairing").waitFor();
    assert.equal(await screen.page.getByTestId("settings-nav").filter({ hasText: /^Machines$/ }).getAttribute("aria-current"), "page");
    assert.equal(await screen.page.locator('[data-testid="settings-nav"][aria-current="page"]').count(), 1);
    await screen.page.getByTestId("settings-nav").filter({ hasText: /^Permissions$/ }).click();
    await screen.page.locator("#permissions").waitFor();
    assert.equal(await screen.page.locator("#machines").isVisible(), false);
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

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
  assert.equal(await s.page.locator('[data-testid="settings-nav"][aria-current="page"]').count(), 1);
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


test("view-only notice leaves native settings and sidebar footer unobscured", async () => {
 for (const textSize of ["normal", "largest"]) {
  const screen = await open(browser, nativeBundle, {me:me("viewer"), nodes, reply:{
   "GET /desktop/appearance": {status:200, body:{style:"original", textSize, spacing:"comfortable"}}
  }}, "/settings#general", {width:1440,height:900});
  try {
   await screen.page.getByRole("heading", {name:"Appearance", exact:true}).waitFor();
   const banner = await screen.page.getByTestId("view-only-banner").boundingBox();
   const footer = await screen.page.locator(".settings-footer").boundingBox();
   const note = await screen.page.locator(".navigation-note").boundingBox();
   assert.ok(banner && footer && note);
   assert.ok(footer.y + footer.height <= banner.y + 1, "settings footer clears the notice");
   assert.ok(note.y + note.height <= banner.y + 1, "sidebar note clears the notice");
   assert.ok(banner.y + banner.height <= 901);
   assert.deepEqual(screen.errors, []);
  } finally {await screen.close();}
 }
});


test("a failed native appearance read keeps the viewer notice and footer in the viewport", async () => {
 const screen = await open(browser, nativeBundle, {me:me("viewer"), nodes, reply:{
  "GET /desktop/appearance": {status:503, body:{error:"unavailable"}}
 }}, "/settings?theme=light#general", {width:1440,height:900});
 try {
  await screen.page.locator(".appearance-notice").waitFor();
  await screen.page.getByRole("heading", {name:"Appearance", exact:true}).waitFor();
  const banner = await screen.page.getByTestId("view-only-banner").boundingBox();
  const footer = await screen.page.locator(".settings-footer").boundingBox();
  assert.ok(banner && footer);
  assert.ok(footer.y + footer.height <= banner.y + 1);
  assert.ok(banner.y + banner.height <= 901, "recovery notice consumes viewport space");
  assert.deepEqual(screen.errors, []);
 } finally {await screen.close();}
});
