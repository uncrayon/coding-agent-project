import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import type { Browser, Page } from "playwright";
import { parseApi } from "@alethio/protocol";
import { me } from "./fixtures.ts";
import { bundle, launch, open, type Bundle } from "./pwa.ts";

type Theme = "dark" | "light" | "system";
const ui = join(import.meta.dirname, "../../desktop/ui");
const parsed = parseApi("node_view_list", readFileSync(new URL("../../../packages/protocol/fixtures/valid/api.node_view_list/two.json", import.meta.url), "utf8"));
if (!parsed.ok) throw new Error(parsed.message);
const nodes = parsed.value;
const labels = JSON.parse(readFileSync(new URL("../../../packages/protocol/data/login-policy.json", import.meta.url), "utf8")).labels;
let browser: Browser;
let web: Bundle;
let nativeCss: string;
before(async () => {
  browser = await launch();
  const [pwa, native, css] = await Promise.all([
    bundle(),
    build({
      entryPoints: [join(import.meta.dirname, "../src/main.tsx")], bundle: true, write: false, format: "esm", target: "es2022", jsx: "automatic", jsxImportSource: "preact", logLevel: "warning",
      plugins: [{ name: "native-transport-fixture", setup(build) {
        build.onLoad({ filter: /\/transport\.ts$/ }, ({ path }) => ({ contents: readFileSync(path, "utf8").replace('loc.protocol === "cp:"', "true"), loader: "ts" }));
      } }],
    }),
    build({ entryPoints: [join(ui, "setup.css")], bundle: true, write: false, external: ["/fonts/*", "fonts/*"], logLevel: "warning" }),
  ]);
  web = { ...pwa, native: true, js: native.outputFiles[0]!.text };
  nativeCss = css.outputFiles[0]!.text;
});
after(() => browser.close());

function bundled(theme: Theme): Bundle {
  const status = {
    product: { name: "Alethio", identifier: "dev.alethio.test", version: "0" },
    sidecars: [], node: { state: "connected", node: null }, harnesses: [],
    claude: { t: "missing", searched: [], install: "npm i -g claude" }, phone: { t: "not_started" },
    keys: [{ provider: "deepseek", set: false }], lan: { enabled: false, address: null, host: null, url: null },
    data_dir: "/data", credential: { t: "full", store: "keychain", approvals: "here" }, logins: [],
    onboarding: { complete: true, ready: true }, appearance: { style: theme, textSize: "normal", spacing: "comfortable" },
  };
  return {
    fonts: new Map(readdirSync(join(ui, "fonts")).filter((name) => name.endsWith(".woff2")).map((name) => [name, join(ui, "fonts", name)] as const)),
    html: readFileSync(join(ui, "index.html"), "utf8").replace('href="setup.css"', 'href="/app.css"').replace('src="setup.js"', 'src="/app.js"'),
    css: nativeCss,
    js: `window.__TAURI_INTERNALS__={invoke:async(cmd)=>cmd==='desktop_status'?${JSON.stringify(status)}:cmd==='login_labels'?${JSON.stringify(labels)}:null};\n${readFileSync(join(ui, "setup.js"), "utf8")}`,
  };
}

async function identity(page: Page) {
  await page.locator(".settings-header h1").waitFor();
  await page.evaluate(() => document.fonts.ready);
  return page.evaluate(() => {
    const read = (selector: string) => {
      const element = document.querySelector(selector);
      if (!element) throw new Error(`Missing shared Settings element ${selector}`);
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        x: rect.x, y: rect.y, width: rect.width, height: rect.height,
        fontFamily: style.fontFamily, fontSize: style.fontSize, lineHeight: style.lineHeight, fontWeight: style.fontWeight,
        color: style.color, background: style.backgroundColor, borderColor: style.borderColor, borderRadius: style.borderRadius,
        padding: style.padding, gap: style.gap,
      };
    };
    const title = read(".settings-header h1");
    const root = getComputedStyle(document.documentElement);
    return {
      shell: read(".settings-shell"), navigation: read(".settings-navigation"), wordmark: read(".wordmark"),
      back: read(".settings-navigation .back"), divider: read(".nav-divider"), note: read(".navigation-note"),
      header: read(".settings-header"), title: { fontFamily: title.fontFamily, fontSize: title.fontSize, lineHeight: title.lineHeight, fontWeight: title.fontWeight, color: title.color },
      scroll: read(".settings-scroll"), panel: (() => { const { height: _, ...panel } = read(".settings-panel"); return panel; })(), footer: read(".settings-footer"),
      navItems: [...document.querySelectorAll('.settings-navigation [data-view],.settings-navigation [data-app-section],.settings-navigation [data-testid="settings-nav"]')].map((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return { text: element.textContent?.trim(), x: rect.x, y: rect.y, width: rect.width, height: rect.height, fontSize: style.fontSize, lineHeight: style.lineHeight, padding: style.padding, borderRadius: style.borderRadius };
      }),
      tokens: Object.fromEntries(["bg", "surface", "surface-raised", "surface-sunken", "ink", "line", "accent", "radius-xs", "radius-sm", "radius-md"].map((name) => [name, root.getPropertyValue(`--${name}`).trim()])),
      fonts: { sans: document.fonts.check('400 14px "Instrument Sans"'), mono: document.fonts.check('400 12px "IBM Plex Mono"') },
    };
  });
}

async function cardStyle(page: Page, selector: string) {
  return page.locator(selector).first().evaluate((element) => {
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, border: style.border, radius: style.borderRadius, padding: style.padding };
  });
}

async function controlStyle(page: Page, selector: string) {
  return page.locator(selector).evaluate((element) => {
    const style = getComputedStyle(element);
    return { font: style.font, color: style.color, background: style.backgroundColor, border: style.border, radius: style.borderRadius, minHeight: style.minHeight };
  });
}

for (const theme of ["dark", "light", "system"] as const) {
  test(`native Settings keeps one design identity across categories in ${theme}`, async () => {
    const source = await open(browser, bundled(theme), { me: null }, `/?theme=${theme}#connections`, { width: 1440, height: 900 });
    try {
      if (theme === "system") await source.page.emulateMedia({ colorScheme: "light" });
      await source.page.waitForFunction((theme) => document.documentElement.dataset.theme === (theme === "dark" ? "dark" : "light"), theme);
      const expected = await identity(source.page);
      assert.deepEqual(expected.fonts, { sans: true, mono: true });
      assert.equal(expected.shell.fontSize, "14px");
      assert.equal(expected.tokens["radius-xs"], "2px");
      assert.equal(expected.tokens["radius-sm"], "4px");
      assert.equal(expected.tokens["radius-md"], "6px");
      assert.equal(expected.tokens.bg, theme === "dark" ? "#091010" : "#f1f5f6");
      assert.equal(expected.tokens.accent, theme === "dark" ? "#e2b25c" : "#95651c");
      assert.equal(expected.navigation.width, 220);
      assert.equal(expected.navItems.length, 6);
      assert.equal(expected.title.fontSize, "28px");
      const expectedCard = await cardStyle(source.page, ".settings-card:visible");
      assert.equal(expectedCard.radius, "6px");
      await source.page.getByRole("button", { name: "Add key", exact: true }).click();
      const expectedSelect = await controlStyle(source.page, "#key");
      assert.equal(expectedSelect.radius, "4px");
      assert.equal(expectedSelect.minHeight, "40px");
      const chromeClip = { x: 0, y: 0, width: 220, height: 175 };
      const expectedChrome = await source.page.screenshot({ clip: chromeClip });
      if (process.env.SETTINGS_IDENTITY_SHOTS) {
        mkdirSync(process.env.SETTINGS_IDENTITY_SHOTS, { recursive: true });
        writeFileSync(join(process.env.SETTINGS_IDENTITY_SHOTS, `${theme}-connections-chrome.png`), expectedChrome);
      }
      for (const section of ["machines", "permissions", "general"]) {
        const target = await open(browser, web, { me: me("desktop"), nodes, reply: { "GET /desktop/appearance": { status: 200, body: { style: theme, textSize: "normal", spacing: "comfortable" } } } }, `/settings#${section}`, { width: 1440, height: 900 });
        try {
          if (theme === "system") await target.page.emulateMedia({ colorScheme: "light" });
          await target.page.waitForFunction((theme) => document.documentElement.dataset.theme === (theme === "dark" ? "dark" : "light"), theme);
          const actual = await identity(target.page);
          assert.deepEqual(actual, expected, `${section} must keep the bundled Settings chrome and tokens`);
          const chrome = await target.page.screenshot({ clip: chromeClip });
          if (process.env.SETTINGS_IDENTITY_SHOTS) writeFileSync(join(process.env.SETTINGS_IDENTITY_SHOTS, `${theme}-${section}-chrome.png`), chrome);
          assert.equal(chrome.equals(expectedChrome), true, `${section} must render the same wordmark and navigation chrome pixels`);
          const card = section === "machines" ? ".machine-card" : `#${section}`;
          assert.deepEqual(await cardStyle(target.page, card), expectedCard, `${section} must keep the same card styling`);
          if (section === "general") {
            const select = target.page.getByLabel("Classic appearance", { exact: true });
            assert.deepEqual(await controlStyle(target.page, '#general .appearance-classic select'), expectedSelect);
            assert.deepEqual(await select.evaluate((element) => { const style = getComputedStyle(element); return { appearance: style.appearance, padding: style.padding, arrow: style.backgroundImage.includes("linear-gradient") }; }), { appearance: "none", padding: "8px 36px 8px 12px", arrow: true });
            const box = await select.boundingBox();
            assert.ok(box && box.width <= 280 && box.height >= 40, JSON.stringify(box));
          }
          assert.deepEqual(target.errors, []);
          if (process.env.SETTINGS_IDENTITY_SHOTS) {
            mkdirSync(process.env.SETTINGS_IDENTITY_SHOTS, { recursive: true });
            await target.page.screenshot({ path: join(process.env.SETTINGS_IDENTITY_SHOTS, `${theme}-${section}.png`) });
          }
        } finally { await target.close(); }
      }
      assert.deepEqual(source.errors, []);
      if (process.env.SETTINGS_IDENTITY_SHOTS) await source.page.screenshot({ path: join(process.env.SETTINGS_IDENTITY_SHOTS, `${theme}-connections.png`) });
    } finally { await source.close(); }
  });
}

test("native Appearance saves one preference and reloads it across Settings categories", async () => {
  const appearance = { status: 200, body: { style: "dark", textSize: "normal", spacing: "comfortable" } };
  const screen = await open(browser, web, { me: me("desktop"), nodes, reply: {
    "GET /desktop/appearance": appearance,
    "PUT /desktop/appearance": { status: 200, body: { style: "light", textSize: "normal", spacing: "comfortable" } },
  } }, "/settings#general", { width: 1440, height: 900 });
  try {
    await screen.page.getByLabel("Classic appearance", { exact: true }).selectOption("light");
    await screen.page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    assert.deepEqual(screen.seen.filter((request) => request.method === "PUT" && request.path === "/desktop/appearance"), [{ method: "PUT", path: "/desktop/appearance", body: { style: "light", textSize: "normal", spacing: "comfortable" } }]);
    appearance.body.style = "light";
    await screen.page.getByTestId("settings-nav").filter({ hasText: /^Machines$/ }).click();
    assert.equal(await screen.page.evaluate(() => document.documentElement.dataset.theme), "light");
    await screen.page.reload();
    await screen.page.getByRole("heading", { name: "Machines", exact: true }).waitFor();
    assert.equal(await screen.page.evaluate(() => document.documentElement.dataset.theme), "light");
    await screen.page.getByTestId("settings-nav").filter({ hasText: /^Appearance$/ }).click();
    assert.equal(await screen.page.getByLabel("Classic appearance", { exact: true }).inputValue(), "light");
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("native Appearance keeps the current theme when saving is refused", async () => {
  const screen = await open(browser, web, { me: me("desktop"), nodes, reply: {
    "GET /desktop/appearance": { status: 200, body: { style: "dark", textSize: "normal", spacing: "comfortable" } },
    "PUT /desktop/appearance": { status: 500, body: { error: "unavailable" } },
  } }, "/settings#general", { width: 1440, height: 900 });
  try {
    await screen.page.getByLabel("Classic appearance", { exact: true }).selectOption("light");
    await screen.page.getByRole("alert").waitFor();
    assert.match(await screen.page.getByRole("alert").textContent() ?? "", /Could not save appearance/);
    assert.equal(await screen.page.evaluate(() => document.documentElement.dataset.theme), "dark");
    assert.equal(await screen.page.getByLabel("Classic appearance", { exact: true }).inputValue(), "dark");
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("web appearance is applied from the saved preference before the app module runs", async () => {
  const screen = await open(browser, { ...web, native: false, js: "" }, { me: null }, "/", { width: 1440, height: 900 });
  try {
    await screen.page.evaluate(() => localStorage.setItem("alethio.theme", "light"));
    await screen.page.reload();
    assert.equal(await screen.page.evaluate(() => document.documentElement.dataset.theme), "light");
    assert.equal(await screen.page.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(241, 245, 246)");
    assert.equal(await screen.page.locator("#app").textContent(), "");
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});

test("native theme navigation overrides stale web storage even if the appearance read fails", async () => {
  const assets = { ...web, js: "" };
  const screen = await open(browser, assets, { me: me("desktop"), nodes, reply: {
    "GET /desktop/appearance": { status: 503, body: { error: "unavailable" } },
  } }, "/", { width: 1440, height: 900 });
  try {
    await screen.page.evaluate(() => localStorage.setItem("alethio.theme", "dark"));
    assets.js = web.js;
    await screen.page.goto("/settings?theme=light#general");
    await screen.page.getByRole("heading", { name: "Appearance", exact: true }).waitFor();
    assert.equal(await screen.page.evaluate(() => document.documentElement.dataset.theme), "light");
    assert.equal(await screen.page.getByLabel("Classic appearance", { exact: true }).inputValue(), "light");
    await screen.page.getByTestId("settings-nav").filter({ hasText: /^Machines$/ }).click();
    assert.equal(new URL(screen.page.url()).searchParams.get("theme"), "light");
    await screen.page.getByRole("button", { name: "Back to tasks", exact: true }).click();
    await screen.page.getByRole("heading", { name: "Sessions", exact: true }).waitFor();
    assert.equal(new URL(screen.page.url()).searchParams.get("theme"), "light");
    assert.deepEqual(screen.errors, []);
  } finally { await screen.close(); }
});
