#!/usr/bin/env node
// Runs the setup window's Playwright spec on this machine:
//   node apps/desktop/ui/test/run.mjs
// A static server serves apps/desktop/ui; each test opens a fresh page whose IPC is a mock
// (`window.__TAURI_INTERNALS__`), so no shell, node or network is involved. Set SETUP_SHOTS=<dir>
// to keep a screenshot per test. Prints `ok - <test>` per test, `test result: ok. <n> passed`
// and the `OK setup-ui …` line, or `FAIL setup-ui: <why>` and exits 1.
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join } from "node:path";

import { chromium } from "playwright";

import { VIEWS, tests } from "./setup.spec.mjs";

const ui = join(import.meta.dirname, "..");
const policy = JSON.parse(readFileSync(join(import.meta.dirname, "../../../../packages/protocol/data/login-policy.json"), "utf8"));
const productName = JSON.parse(readFileSync(join(import.meta.dirname, "../../../../product.json"), "utf8")).name;
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const server = createServer((req, res) => {
  const name = new URL(req.url, "http://x").pathname.replace(/^\/$/, "/index.html");
  try {
    const body = readFileSync(join(ui, name.slice(1)));
    res.writeHead(200, { "content-type": types[extname(name)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}/`;
const shots = process.env.SETUP_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const browser = await chromium.launch();
const facts = { states: new Set() };
let passed = 0;
let failure = null;
for (const [name, fn] of tests) {
  const context = await browser.newContext({ viewport: { width: 640, height: 1000 } });
  const ctx = {
    base,
    facts,
    labels: { openai: policy.labels.openai, anthropic: policy.labels.anthropic },
    page: async (path = "", holdStatus = false) => {
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      page.errors = errors;
      await page.addInitScript(mockIpc, { labels: { openai: policy.labels.openai, anthropic: policy.labels.anthropic }, holdStatus, productName });
      await page.goto(`${base}${path}`);
      return page;
    },
    shot: async (page, label) => shots && (await page.screenshot({ path: join(shots, `${label}.png`) })),
  };
  try {
    await fn(ctx);
    for (const page of context.pages()) if (page.errors.length) throw new Error(`page errors: ${page.errors.join("; ")}`);
    console.log(`ok - ${name}`);
    passed++;
  } catch (e) {
    failure = `${name}: ${e.stack ?? e}`;
    console.log(`not ok - ${name}`);
    break;
  } finally {
    await context.close();
  }
}
await browser.close();
server.close();
if (failure) {
  console.log(`test result: FAILED. ${passed} passed; 1 failed`);
  console.log(`FAIL setup-ui: ${failure}`);
  process.exit(1);
}
const missing = VIEWS.filter((v) => !facts.states.has(v));
const flags = ["button_disabled_until_consent", "sandbox_note", "unsandboxed_stop"].map((k) => [k, facts[k] ? "yes" : "no"]);
if (missing.length || flags.some(([, v]) => v !== "yes")) {
  console.log(`FAIL setup-ui: states not seen: ${missing.join(",") || "none"}; flags ${flags.map((f) => f.join("=")).join(" ")}`);
  process.exit(1);
}
console.log(`test result: ok. ${passed} passed; 0 failed`);
console.log(`OK setup-ui button_disabled_until_consent=yes states=${VIEWS.join(",")} sandbox_note=yes unsandboxed_stop=yes`);

/** Runs in the page before setup.js: the IPC the shell would provide. */
function mockIpc({ labels, holdStatus, productName }) {
  const calls = [];
  const releases = {};
  const mock = {
    labels,
    replies: {},
    holds: { desktop_status: holdStatus },
    status: {
      product: { name: productName, identifier: "dev.alethio.test", version: "0" },
      sidecars: [],
      node: { state: "connected", node: null },
      harnesses: [],
      claude: { t: "missing", searched: [], install: "npm i -g claude" },
      phone: { t: "not_started" },
      keys: [{ provider: "deepseek", set: false }],
      lan: { enabled: false, address: null, host: null, url: null },
      data_dir: "/data",
      credential: { t: "full", store: "keychain", approvals: "here" },
      logins: [],
      onboarding: { complete: true, ready: false },
      appearance: { style: "original", textSize: "normal", spacing: "comfortable" },
    },
  };
  window.__calls = calls;
  window.__mock = mock;
  window.__release = (cmd, value) => releases[cmd]?.resolve(value);
  window.__reject = (cmd, error) => releases[cmd]?.reject(error);
  window.__TAURI_INTERNALS__ = {
    invoke: async (cmd, args) => {
      if (cmd !== "desktop_status" && cmd !== "login_labels") calls.push({ cmd, args: JSON.parse(JSON.stringify(args ?? {})) });
      if (cmd === "desktop_status") {
        if (mock.holds.desktop_status) return new Promise((resolve, reject) => (releases[cmd] = { resolve, reject }));
        return JSON.parse(JSON.stringify(mock.status));
      }
      if (cmd === "login_labels") return mock.labels;
      if (mock.holds[cmd]) return new Promise((resolve, reject) => (releases[cmd] = { resolve, reject }));
      const r = typeof mock.replies[cmd] === "function" ? mock.replies[cmd](args) : mock.replies[cmd];
      if (r && r.__throw) throw r.__throw;
      return r === undefined ? null : r;
    },
  };
}
