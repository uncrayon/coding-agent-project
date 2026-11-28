import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { bundle, launch, open, type Bundle } from "./pwa.ts";
import { me } from "./fixtures.ts";

let browser: Browser;
let assets: Bundle;
before(async () => { [browser, assets] = await Promise.all([launch(), bundle()]); });
after(() => browser.close());

test("appearance startup renders Settings with the default complete preference", async () => {
  const screen = await open(browser, assets, { me: me("device") }, "/settings#general");
  try {
    assert.deepEqual(screen.errors, []);
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "original", textSize: "normal", spacing: "comfortable" });
    await screen.page.getByRole("radio", { name: /Original/ }).waitFor({ timeout: 3000 });
    assert.equal(await screen.page.getByRole("radio", { name: /Original/ }).isChecked(), true);
  } finally { await screen.close(); }
});

test("browser migration preserves Classic values and ignores appearance query parameters", async () => {
  const screen = await open(browser, { ...assets, js: "" }, { me: null }, "/?theme=dark");
  try {
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "original", textSize: "normal", spacing: "comfortable" });
    for (const style of ["dark", "light", "system"]) {
      await screen.page.evaluate((style) => localStorage.setItem("alethio.theme", style), style);
      await screen.page.reload();
      assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style, textSize: "normal", spacing: "comfortable" });
      assert.equal(await screen.page.evaluate(() => document.documentElement.dataset.preset), undefined);
    }
    for (const invalid of ["broken", "null", "{}", '{"style":"quiet"}', '{"style":"quiet","textSize":"normal","spacing":"comfortable","extra":true}']) {
      await screen.page.evaluate((value) => localStorage.setItem("alethio.appearance", value), invalid);
      await screen.page.reload();
      assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "original", textSize: "normal", spacing: "comfortable" });
      assert.match(await screen.page.evaluate(() => AlethioAppearance.issue()) ?? "", /could not be loaded/);
      assert.equal(await screen.page.evaluate(() => localStorage.getItem("alethio.appearance")), invalid);
    }
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("every style persists with independent text size and spacing across browser reload", async () => {
  const screen = await open(browser, { ...assets, js: "" }, { me: null }, "/");
  try {
    for (const style of ["original", "quiet", "low-light", "dark", "light", "system"] as const) {
      for (const textSize of ["normal", "large", "larger", "largest"] as const) {
        for (const spacing of ["comfortable", "compact"] as const) {
          await screen.page.evaluate(async ({ style, textSize, spacing }) => {
            await AlethioAppearance.change({ kind: "style", style });
            await AlethioAppearance.change({ kind: "textSize", textSize });
            await AlethioAppearance.change({ kind: "spacing", spacing });
          }, { style, textSize, spacing });
          await screen.page.reload();
          assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style, textSize, spacing });
          assert.deepEqual(await screen.page.evaluate(() => JSON.parse(localStorage.getItem("alethio.appearance") ?? "null")), { style, textSize, spacing });
          const root = await screen.page.evaluate(() => ({ preset: document.documentElement.dataset.preset ?? null, textSize: document.documentElement.dataset.textSize, spacing: document.documentElement.dataset.spacing }));
          assert.deepEqual(root, { preset: ["original", "quiet", "low-light"].includes(style) ? style : null, textSize, spacing });
        }
      }
    }
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("only Classic System follows an OS appearance change", async () => {
  const screen = await open(browser, { ...assets, js: "" }, { me: null }, "/");
  try {
    for (const style of ["original", "quiet", "low-light", "dark", "light", "system"] as const) {
      await screen.page.evaluate((style) => AlethioAppearance.change({ kind: "style", style }), style);
      for (const colorScheme of ["dark", "light"] as const) {
        await screen.page.emulateMedia({ colorScheme });
        const expected = style === "system" ? colorScheme : style === "low-light" || style === "dark" ? "dark" : "light";
        await screen.page.waitForFunction((expected) => document.documentElement.dataset.theme === expected, expected);
      }
    }
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("preset changes preserve reading preferences and Reset restores the complete default", async () => {
  const screen = await open(browser, assets, { me: me("device") }, "/settings#general");
  try {
    await screen.page.getByLabel("Text size", { exact: true }).selectOption("largest");
    await screen.page.getByLabel("Spacing", { exact: true }).selectOption("compact");
    await screen.page.getByRole("radio", { name: /Quiet/ }).check();
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "quiet", textSize: "largest", spacing: "compact" });
    await screen.page.getByLabel("Classic appearance", { exact: true }).selectOption("dark");
    assert.equal(await screen.page.locator(".appearance-presets").getByRole("radio", { checked: true }).count(), 0);
    assert.equal(await screen.page.locator(".appearance-current").textContent(), "Current appearance: Classic dark");
    await screen.page.getByRole("button", { name: "Reset appearance", exact: true }).click();
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "original", textSize: "normal", spacing: "comfortable" });
    assert.equal(await screen.page.getByRole("radio", { name: /Original/ }).isChecked(), true);
    assert.equal(await screen.page.getByLabel("Classic appearance", { exact: true }).inputValue(), "");
    assert.equal(await screen.page.locator(".appearance-status").textContent(), "Appearance saved.");
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("blocked browser storage still applies changes and reports that they last for this visit", async () => {
  const screen = await open(browser, assets, { me: me("device") }, "/settings#general");
  try {
    await screen.page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error("Storage blocked"); }; });
    await screen.page.getByRole("radio", { name: /Low-light/ }).check();
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "low-light", textSize: "normal", spacing: "comfortable" });
    assert.equal(await screen.page.locator(".appearance-status").textContent(), "Applied for this visit. This browser could not save your preference.");
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("a successful native read applies all canonical fields before revealing the document", async () => {
  const saved = { style: "quiet", textSize: "largest", spacing: "compact" };
  const screen = await open(browser, { ...assets, native: true, js: "" }, { me: null, reply: { "GET /desktop/appearance": { status: 200, body: saved } } }, "/?theme=light");
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  try {
    await screen.page.route("**/desktop/appearance", async (route) => { await held; await route.fulfill({ contentType: "application/json", body: JSON.stringify(saved) }); });
    await screen.page.evaluate(() => localStorage.setItem("alethio.appearance", JSON.stringify({ style: "dark", textSize: "normal", spacing: "comfortable" })));
    await screen.page.reload();
    assert.equal(await screen.page.evaluate(() => document.documentElement.hidden), false);
    assert.equal(await screen.page.evaluate(() => getComputedStyle(document.body).visibility), "hidden");
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "light", textSize: "normal", spacing: "comfortable" });
    release();
    await screen.page.evaluate(() => AlethioAppearance.ready);
    assert.deepEqual(await screen.page.evaluate(() => ({ hidden: document.documentElement.hidden, preset: document.documentElement.dataset.preset, textSize: document.documentElement.dataset.textSize, spacing: document.documentElement.dataset.spacing })), { hidden: false, preset: "quiet", textSize: "largest", spacing: "compact" });
    assert.equal(await screen.page.evaluate(() => AlethioAppearance.issue()), null);
    assert.equal(await screen.page.evaluate(() => getComputedStyle(document.body).visibility), "visible");
    assert.deepEqual(screen.errors, []);
  } finally { release(); await screen.close(); }
});

test("native timeout reveals a bounded fallback and ignores late reads and polls after explicit reset", async () => {
  const screen = await open(browser, { ...assets, native: true, js: "" }, { me: null }, "/?theme=light");
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let lateFinished = () => {};
  const late = new Promise<void>((resolve) => { lateFinished = resolve; });
  try {
    await screen.page.route("**/desktop/appearance", async (route) => {
      if (route.request().method() === "PUT") return route.fulfill({ contentType: "application/json", body: route.request().postData() ?? "{}" });
      await held;
      await route.fulfill({ contentType: "application/json", body: JSON.stringify({ style: "dark", textSize: "normal", spacing: "comfortable" }) });
      lateFinished();
    });
    await screen.page.reload();
    await screen.page.evaluate(() => AlethioAppearance.ready);
    assert.equal(await screen.page.evaluate(() => getComputedStyle(document.body).visibility), "visible");
    assert.match(await screen.page.evaluate(() => AlethioAppearance.issue()) ?? "", /Showing the basic theme/);
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "light", textSize: "normal", spacing: "comfortable" });
    await screen.page.evaluate(() => AlethioAppearance.change({ kind: "reset" }));
    release();
    await late;
    await screen.page.evaluate(() => AlethioAppearance.receiveNative({ style: "low-light", textSize: "largest", spacing: "compact" }));
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "original", textSize: "normal", spacing: "comfortable" });
    assert.equal(await screen.page.evaluate(() => getComputedStyle(document.body).visibility), "visible");
    assert.deepEqual(screen.errors, []);
  } finally { release(); await screen.close(); }
});

test("native malformed responses preserve the current preference and permit a later valid save", async () => {
  const screen = await open(browser, { ...assets, native: true }, { me: me("desktop"), reply: {
    "GET /desktop/appearance": { status: 200, body: { style: "dark", textSize: "large", spacing: "compact" } },
    "PUT /desktop/appearance": { status: 200, body: { style: "quiet" } },
  } }, "/settings#general", { width: 1440, height: 900 });
  try {
    await screen.page.getByRole("radio", { name: /Quiet/ }).click();
    await screen.page.getByRole("alert").waitFor();
    assert.match(await screen.page.getByRole("alert").textContent() ?? "", /Could not confirm/);
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "dark", textSize: "large", spacing: "compact" });
    await screen.page.route("**/desktop/appearance", (route) => route.fulfill({ contentType: "application/json", body: route.request().postData() ?? JSON.stringify({ style: "dark", textSize: "large", spacing: "compact" }) }));
    await screen.page.getByRole("radio", { name: /Quiet/ }).click();
    await screen.page.waitForFunction(() => AlethioAppearance.current().style === "quiet");
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "quiet", textSize: "large", spacing: "compact" });
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("queued native changes send complete snapshots in order without losing independent fields", async () => {
  const screen = await open(browser, { ...assets, native: true, js: "" }, { me: null, reply: { "GET /desktop/appearance": { status: 200, body: { style: "original", textSize: "normal", spacing: "comfortable" } } } }, "/?theme=light");
  const writes: unknown[] = [];
  try {
    await screen.page.route("**/desktop/appearance", (route) => {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ contentType: "application/json", body: route.request().postData() ?? "{}" });
    });
    await screen.page.evaluate(() => Promise.all([
      AlethioAppearance.change({ kind: "style", style: "quiet" }),
      AlethioAppearance.change({ kind: "textSize", textSize: "largest" }),
      AlethioAppearance.change({ kind: "spacing", spacing: "compact" }),
    ]));
    assert.deepEqual(writes, [
      { style: "quiet", textSize: "normal", spacing: "comfortable" },
      { style: "quiet", textSize: "largest", spacing: "comfortable" },
      { style: "quiet", textSize: "largest", spacing: "compact" },
    ]);
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "quiet", textSize: "largest", spacing: "compact" });
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("native controls stay disabled during a save and preserve all prior fields on failure", async () => {
  const saved = { style: "quiet", textSize: "larger", spacing: "compact" };
  const screen = await open(browser, { ...assets, native: true }, { me: me("desktop"), reply: { "GET /desktop/appearance": { status: 200, body: saved } } }, "/settings#general", { width: 1440, height: 900 });
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  try {
    await screen.page.route("**/desktop/appearance", async (route) => { await held; await route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"unavailable"}' }); });
    await screen.page.getByRole("radio", { name: /Low-light/ }).click();
    assert.equal(await screen.page.getByLabel("Text size", { exact: true }).isDisabled(), true);
    assert.equal(await screen.page.getByLabel("Spacing", { exact: true }).isDisabled(), true);
    assert.equal(await screen.page.getByLabel("Classic appearance", { exact: true }).isDisabled(), true);
    assert.equal(await screen.page.getByRole("button", { name: "Reset appearance", exact: true }).isDisabled(), true);
    assert.equal(await screen.page.locator(".appearance-status").textContent(), "Saving appearance…");
    release();
    await screen.page.getByRole("alert").waitFor();
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), saved);
    assert.equal(await screen.page.getByLabel("Text size", { exact: true }).inputValue(), "larger");
    assert.equal(await screen.page.getByRole("radio", { name: /Quiet/ }).isChecked(), true);
    assert.equal(await screen.page.getByRole("button", { name: "Reset appearance", exact: true }).isDisabled(), false);
    assert.deepEqual(screen.errors, []);
  } finally { release(); await screen.close(); }
});

test("malformed native startup reveals only the query projection and reports the failure", async () => {
  const screen = await open(browser, { ...assets, native: true }, { me: me("desktop"), reply: { "GET /desktop/appearance": { status: 200, body: { theme: "dark" } }, "PUT /desktop/appearance": { status: 200, body: { style: "original", textSize: "normal", spacing: "comfortable" } } } }, "/settings?theme=light#general");
  try {
    await screen.page.getByLabel("Classic appearance", { exact: true }).waitFor();
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "light", textSize: "normal", spacing: "comfortable" });
    assert.equal(await screen.page.evaluate(() => getComputedStyle(document.body).visibility), "visible");
    assert.match(await screen.page.locator(".appearance-notice").textContent() ?? "", /Showing the basic theme/);
    await screen.page.getByRole("button", { name: "Reset appearance", exact: true }).click();
    await screen.page.locator(".appearance-notice").waitFor({ state: "detached" });
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("a field change after failed native startup recovers canonical reading preferences before writing", async () => {
  const reads = { status: 503, body: {} };
  const screen = await open(browser, { ...assets, native: true }, { me: me("desktop"), reply: {
    "GET /desktop/appearance": reads,
    "PUT /desktop/appearance": { status: 200, body: { style: "low-light", textSize: "largest", spacing: "compact" } },
  } }, "/settings?theme=dark#general");
  try {
    await screen.page.locator(".appearance-notice").waitFor();
    reads.status = 200;
    reads.body = { style: "quiet", textSize: "largest", spacing: "compact" };
    await screen.page.getByRole("radio", { name: "Low-light", exact: true }).click();
    await screen.page.locator(".appearance-status").filter({ hasText: "Appearance saved." }).waitFor();
    assert.deepEqual(screen.seen.filter(r => r.method === "PUT").map(r => r.body), [{ style: "low-light", textSize: "largest", spacing: "compact" }]);
    assert.equal(await screen.page.getByLabel("Text size", { exact: true }).inputValue(), "largest");
    assert.equal(await screen.page.getByLabel("Spacing", { exact: true }).inputValue(), "compact");
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("an unavailable canonical appearance prevents partial writes while an explicit reset remains complete", async () => {
  const screen = await open(browser, { ...assets, native: true }, { me: me("desktop"), reply: {
    "GET /desktop/appearance": { status: 503, body: {} },
    "PUT /desktop/appearance": { status: 200, body: { style: "original", textSize: "normal", spacing: "comfortable" } },
  } }, "/settings?theme=dark#general");
  try {
    await screen.page.locator(".appearance-notice").waitFor();
    await screen.page.getByRole("radio", { name: "Quiet", exact: true }).click();
    await screen.page.getByRole("alert").filter({ hasText: "Could not load saved appearance" }).waitFor();
    assert.deepEqual(screen.seen.filter(r => r.method === "PUT"), []);
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "dark", textSize: "normal", spacing: "comfortable" });
    await screen.page.getByRole("button", { name: "Reset appearance", exact: true }).click();
    await screen.page.locator(".appearance-status").filter({ hasText: "Appearance saved." }).waitFor();
    assert.deepEqual(screen.seen.filter(r => r.method === "PUT").map(r => r.body), [{ style: "original", textSize: "normal", spacing: "comfortable" }]);
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("a lost native save reply is re-read before the next independent change", async () => {
  const reads = { status: 200, body: { style: "quiet", textSize: "normal", spacing: "comfortable" } };
  const writes = { status: 503, body: {} };
  const screen = await open(browser, { ...assets, native: true }, { me: me("desktop"), reply: {
    "GET /desktop/appearance": reads,
    "PUT /desktop/appearance": writes,
  } }, "/settings#general");
  try {
    await screen.page.getByRole("radio", { name: "Quiet", exact: true }).waitFor();
    await screen.page.getByRole("radio", { name: "Low-light", exact: true }).click();
    await screen.page.getByRole("alert").waitFor();
    reads.body = { style: "low-light", textSize: "normal", spacing: "comfortable" };
    writes.status = 200;
    writes.body = { style: "low-light", textSize: "large", spacing: "comfortable" };
    await screen.page.evaluate(() => AlethioAppearance.change({ kind: "textSize", textSize: "large" }));
    assert.deepEqual(screen.seen.filter(r => r.method === "PUT").map(r => r.body), [
      { style: "low-light", textSize: "normal", spacing: "comfortable" },
      { style: "low-light", textSize: "large", spacing: "comfortable" },
    ]);
    assert.deepEqual(await screen.page.evaluate(() => AlethioAppearance.current()), { style: "low-light", textSize: "large", spacing: "comfortable" });
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});


test("pending native task document paints its dark canvas before the saved preference arrives", async () => {
  const screen = await open(browser, { ...assets, native: true, js: "" }, { me: null, reply: { "GET /desktop/appearance": { status: 200, body: { style: "low-light", textSize: "normal", spacing: "comfortable" } } } }, "/?theme=dark");
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const reference = await browser.newPage();
  try {
    await reference.setContent('<style>html { background: #091010; }</style>');
    const expected = await reference.screenshot({ clip: { x: 10, y: 10, width: 1, height: 1 } });
    await screen.page.route("**/desktop/appearance", async (route) => {
      await held;
      await route.fulfill({ contentType: "application/json", body: JSON.stringify({ style: "low-light", textSize: "normal", spacing: "comfortable" }) });
    });
    await screen.page.reload();
    const pixel = await screen.page.screenshot({ clip: { x: 10, y: 10, width: 1, height: 1 } });
    assert.deepEqual(pixel, expected, "pending tasks must paint the dark canvas, never white");
    assert.equal(await screen.page.evaluate(() => getComputedStyle(document.body).visibility), "hidden");
    release();
    await screen.page.evaluate(() => AlethioAppearance.ready);
    assert.equal(await screen.page.evaluate(() => getComputedStyle(document.body).visibility), "visible");
    assert.equal(await screen.page.evaluate(() => AlethioAppearance.current().style), "low-light");
    assert.deepEqual(screen.errors, []);
  } finally { release(); await reference.close(); await screen.close(); }
});
