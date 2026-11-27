// The landing page in Chromium, served by the deployed worker (so its CSP applies), with Google Fonts answered
// from the repo's @fontsource files and /api/signup mocked. At desktop and phone sizes, in light and dark:
// text contrast (also under the opposite data-theme override), no sideways scroll (also at 200% text),
// 44px touch targets on the phone, the signup flow, and no console errors.
//
//   node site/test/view.mjs [--site <dir>] [--shots <dir>] [--label <name>]
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { chromium } from "playwright";
import { deployedWorker } from "./worker.mjs";

const repo = join(import.meta.dirname, "../..");
const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const site = resolve(arg("--site", join(repo, "site")));
const shots = arg("--shots") && resolve(arg("--shots"));
const label = arg("--label", "after");
const ORIGIN = "https://alethio.test";

const fontFiles = createRequire(join(repo, "apps/web/package.json"));
const fontFile = (family, weight) =>
  join(dirname(fontFiles.resolve(`@fontsource/${family}/package.json`)), "files", `${family}-latin-${weight}-normal.woff2`);
/** The stylesheet Google Fonts would return for a css2 URL, pointing at local files. */
function fontsCss(url) {
  return new URL(url).searchParams.getAll("family").flatMap((spec) => {
    const [name, axes = "wght@400"] = spec.split(":");
    return axes.split("@")[1].split(";").map((weight) => {
      const file = `${name.toLowerCase().replaceAll(" ", "-")}/${weight}`;
      return `@font-face{font-family:'${name}';font-style:normal;font-weight:${weight};font-display:swap;src:url(https://fonts.gstatic.com/local/${file}) format('woff2')}`;
    });
  }).join("\n");
}

const worker = await deployedWorker(site);
const browser = await chromium.launch();
const failures = [];
const fail = (where, what) => failures.push(`${where}: ${what}`);

/** Every visible piece of text with its contrast against the colours composited behind it. */
const contrastAudit = () => {
  const parse = (value) => {
    const m = value.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return [r, g, b, a];
  };
  const over = (top, bottom) => [0, 1, 2].map((i) => top[i] * top[3] + bottom[i] * (1 - top[3])).concat(1);
  const behind = (element) => {
    const layers = [];
    for (let e = element; e; e = e.parentElement) {
      const style = getComputedStyle(e);
      if (style.backgroundImage !== "none") return null;
      const fill = parse(style.backgroundColor);
      if (fill && fill[3] > 0) layers.push(fill);
      if (fill && fill[3] >= 1) break;
    }
    return layers.reverse().reduce((bottom, top) => over(top, bottom), [255, 255, 255, 1]);
  };
  const luminance = (c) => {
    const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
  const visible = (e) => {
    const rect = e.getBoundingClientRect();
    return e.getClientRects().length && rect.width > 1 && rect.height > 1 && rect.right > 0 && getComputedStyle(e).visibility === "visible";
  };
  const out = [];
  const check = (element, text, style) => {
    const bg = behind(element);
    const fg = parse(style.color);
    if (!bg || !fg) return out.push({ text, problem: `cannot resolve colours ${style.color}` });
    const size = parseFloat(style.fontSize);
    const need = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
    const got = ratio(over(fg, bg), bg);
    if (got < need) out.push({ text, problem: `${got.toFixed(2)}:1 < ${need}:1 (${style.color} on rgb(${bg.slice(0, 3).map(Math.round)}))` });
  };
  for (const element of document.body.querySelectorAll("*")) {
    if (!visible(element)) continue;
    const own = [...element.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join("").trim();
    if (own) check(element, own.slice(0, 50), getComputedStyle(element));
    for (const pseudo of ["::before", "::after"]) {
      const style = getComputedStyle(element, pseudo);
      if (/^["'].*\S.*["']|counter\(/.test(style.content)) check(element, `${pseudo} of ${element.className || element.tagName}`, style);
    }
    if (element.matches("input[placeholder]") && !element.value) check(element, `placeholder of #${element.id}`, getComputedStyle(element, "::placeholder"));
  }
  return out;
};

async function audit(page, where) {
  if (page.viewportSize().width < 900) {
    const small = await page.$$eval("button, a.btn, input:not([type=hidden]):not([tabindex='-1']), .opt", (els) =>
      els.filter((e) => e.getClientRects().length && e.getBoundingClientRect().height < 44).map((e) => `${e.outerHTML.slice(0, 60)} ${e.getBoundingClientRect().height}px`));
    for (const s of small) fail(where, `touch target under 44px: ${s}`);
  }
  for (const { text, problem } of await page.evaluate(contrastAudit)) fail(where, `contrast "${text}" ${problem}`);
  const width = await page.evaluate(() => ({ viewport: innerWidth, page: document.documentElement.scrollWidth }));
  if (width.page > width.viewport) fail(where, `scrolls sideways: ${JSON.stringify(width)}`);
}

/** The page background in each scheme: Original paper and Low-light navy. */
const BG = { light: "rgb(255, 243, 217)", dark: "rgb(24, 31, 42)" };

async function run(viewport, colorScheme) {
  const where = `${viewport.width}x${viewport.height} ${colorScheme}`;
  const context = await browser.newContext({ viewport, colorScheme, reducedMotion: "reduce" });
  const page = await context.newPage();
  const posted = [];
  page.on("console", (m) => m.type() === "error" && fail(where, `console: ${m.text()}`));
  page.on("pageerror", (e) => fail(where, `page error: ${e.message}`));
  await page.route("**/*", async (route) => {
    const url = route.request().url();
    if (url.startsWith("https://fonts.googleapis.com/css2")) return route.fulfill({ contentType: "text/css", body: fontsCss(url) });
    if (url.startsWith("https://fonts.gstatic.com/local/")) {
      const [family, weight] = new URL(url).pathname.split("/").slice(2);
      return route.fulfill({ contentType: "font/woff2", body: readFileSync(fontFile(family, weight)) });
    }
    if (url.startsWith(`${ORIGIN}/api/signup`)) {
      const body = route.request().postDataJSON();
      posted.push(body);
      const reply = body.email === "rejected@example.com" ? { ok: false, error: "email" } : { ok: true };
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(reply) });
    }
    if (url.startsWith(ORIGIN)) {
      const r = await worker.fetch(new Request(url, { method: route.request().method() }), {}, { waitUntil() {} });
      return route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) });
    }
    fail(where, `unexpected request ${url}`);
    return route.abort();
  });
  await page.goto(`${ORIGIN}/`);
  await page.evaluate(() => document.fonts.ready);
  if (shots) await page.screenshot({ path: join(shots, `${label}-${viewport.width}-${colorScheme}.png`), fullPage: true });
  await audit(page, where);
  const scheme = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  if (scheme !== BG[colorScheme]) fail(where, `the ${colorScheme} scheme gives background ${scheme}, not ${BG[colorScheme]}`);

  const hero = page.locator(".hero form.join");
  await hero.getByLabel("Email").fill("person@example.com");
  await hero.getByRole("button", { name: "Join the alpha list" }).click();
  await hero.locator(".join-ok").waitFor();
  const ok = await hero.locator(".join-ok").innerText();
  if (!ok.includes("You're on the list. We'll email you when the alpha opens.")) fail(where, `success message: ${ok}`);
  const update = page.waitForRequest((request) => request.url().endsWith("/api/signup") && JSON.stringify(request.postDataJSON()).includes("claude-code"));
  await hero.getByRole("radio", { name: "Software engineer" }).check();
  await hero.locator("input[value=claude-code]").check();
  await hero.locator(".saved", { hasText: "Saved" }).waitFor();
  const expected = [
    { email: "person@example.com", source: "hero", company: "" },
    { email: "person@example.com", source: "hero", role: "software-engineer", harnesses: ["claude-code"] },
  ];
  await update;
  if (JSON.stringify([posted[0], posted.at(-1)]) !== JSON.stringify(expected)) fail(where, `posted ${JSON.stringify(posted)}`);
  const option = hero.locator("input[value=claude-code]");
  await option.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  const ring = await option.evaluate((box) => box.matches(":focus-visible") && getComputedStyle(box.nextElementSibling).boxShadow);
  if (!ring || !ring.includes("6px")) fail(where, `a checked option with keyboard focus has no dark focus ring: ${ring}`);

  const alpha = page.locator("#alpha form.join");
  await alpha.getByLabel("Email").fill("rejected@example.com");
  await alpha.getByRole("button", { name: "Join the alpha list" }).click();
  await alpha.locator(".join-err").waitFor();
  const err = await alpha.locator(".join-err").innerText();
  if (!err.includes("That email doesn't look right.")) fail(where, `error message: ${err}`);
  await audit(page, `${where} after signup`);
  if (shots) {
    await hero.screenshot({ path: join(shots, `${label}-${viewport.width}-${colorScheme}-joined.png`) });
    await alpha.screenshot({ path: join(shots, `${label}-${viewport.width}-${colorScheme}-error.png`) });
  }

  const flipped = colorScheme === "light" ? "dark" : "light";
  const bg = await page.evaluate((theme) => ((document.documentElement.dataset.theme = theme), getComputedStyle(document.body).backgroundColor), flipped);
  if (bg !== BG[flipped]) fail(where, `data-theme="${flipped}" gives background ${bg}, not ${BG[flipped]}`);
  await audit(page, `${where} with data-theme="${flipped}"`);
  await page.evaluate(() => delete document.documentElement.dataset.theme);

  await page.addStyleTag({ content: "html { font-size: 200% }" });
  const width = await page.evaluate(() => ({ viewport: innerWidth, page: document.documentElement.scrollWidth }));
  if (width.page > width.viewport) fail(`${where} at 200% text`, `scrolls sideways: ${JSON.stringify(width)}`);
  if (shots) await page.screenshot({ path: join(shots, `${label}-${viewport.width}-${colorScheme}-200.png`), fullPage: true });
  await context.close();
}

if (shots) mkdirSync(shots, { recursive: true });
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }])
    for (const scheme of ["light", "dark"]) await run(viewport, scheme);
} finally {
  await browser.close();
}
for (const f of failures) console.log(`FAIL ${f}`);
if (failures.length) process.exit(1);
console.log(`OK site view: ${site}/index.html at 1440 and 390, light and dark`);
