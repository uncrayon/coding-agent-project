// What the desktop acceptance runs (e2e-m5, e2e-m5.1) share: verdict plumbing, /proc readers, a
// plain HTTP client, the W3C WebDriver calls against tauri-driver, the phone Chromium and the file
// scans. Nothing here reads what the product says about itself.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, readFileSync, readdirSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { chromium } from "playwright";
import { root, sleep } from "./lib.mjs";

export class Fail extends Error {}
export class Inconclusive extends Error {}
export const fail = (why) => {
  throw new Fail(why);
};
export const expect = (what, ok, detail = "") => {
  if (!ok) fail(`${what}${detail ? `: ${detail}` : ""}`);
};
export function observer() {
  const results = [];
  const observe = (k, v) => {
    console.log(`OBSERVE ${k}: ${v}`);
    results.push([k, v]);
  };
  return { results, observe };
}
export async function until(what, ms, f, every = 250) {
  const end = Date.now() + ms;
  for (;;) {
    let last;
    try {
      last = await f();
    } catch (e) {
      if (e instanceof Fail) throw e;
    }
    if (last) return last;
    if (Date.now() > end) fail(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(every);
  }
}
export const sh = (cmd, args, o = {}) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...o });

// ---------- /proc ----------

export const proc = (pid, f) => {
  try {
    return readFileSync(`/proc/${pid}/${f}`, "utf8");
  } catch {
    return null;
  }
};
export const exe = (pid) => {
  try {
    return readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return null;
  }
};
export const cmdline = (pid) => (proc(pid, "cmdline") ?? "").split("\0").filter(Boolean);
export const environ = (pid) => (proc(pid, "environ") ?? "").split("\0").filter(Boolean);
export const names = (env) => env.map((e) => e.slice(0, e.indexOf("="))).sort();
export const statOf = (pid) => {
  const s = proc(pid, "stat");
  if (!s) return null;
  const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
  return { state: f[0], ppid: Number(f[1]), pgid: Number(f[2]) };
};
export const alive = (pid) => {
  const s = statOf(pid);
  return !!s && s.state !== "Z";
};
export const pids = () => readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number);
export const children = (pid) => pids().filter((p) => statOf(p)?.ppid === pid);
export function descendants(pid) {
  const out = [];
  const walk = (p) => children(p).forEach((c) => (out.push(c), walk(c)));
  walk(pid);
  return out;
}
export const cwdOf = (pid) => {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
};
/** Socket inodes among `pid`'s open fds. */
export function socketInodes(pid) {
  const out = new Set();
  try {
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
      if (m) out.add(m[1]);
    }
  } catch {}
  return out;
}
const ipOf = (hex) => (hex.length === 8 ? hex.match(/../g).reverse().map((h) => parseInt(h, 16)).join(".") : `[${hex}]`);
/** Every listening TCP socket on the machine: `{ inode, addr, ip, port }`, from /proc/net/tcp{,6}. */
export function tcpListeners() {
  const out = [];
  for (const f of ["tcp", "tcp6"]) {
    for (const l of (proc("net", f) ?? "").split("\n").slice(1)) {
      const c = l.trim().split(/\s+/);
      if (c[3] !== "0A") continue;
      const [hex, port] = c[1].split(":");
      const ip = ipOf(hex);
      out.push({ inode: c[9], ip, port: parseInt(port, 16), addr: `${ip}:${parseInt(port, 16)}`, v6: f === "tcp6" });
    }
  }
  return out;
}
/** Every listening AF_UNIX socket: `{ inode, path }` (an abstract name starts with "@"). */
export function unixListeners() {
  return (proc("net", "unix") ?? "")
    .split("\n")
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((c) => c[3] === "00010000" && c[7])
    .map((c) => ({ inode: c[6], path: c[7] }));
}
/** Listening TCP sockets of `pid` as `addr:port`. */
export function listening(pid) {
  const inodes = socketInodes(pid);
  return tcpListeners().filter((l) => inodes.has(l.inode)).map((l) => l.addr);
}

// ---------- HTTP ----------

export async function http(base, path, { method, body, cookie, origin, bearer, raw, headers: extra } = {}) {
  const headers = {
    ...(cookie ? { cookie } : {}),
    ...(origin ? { origin } : {}),
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
    ...extra,
  };
  try {
    const r = await fetch(`${base}${path}`, { method: method ?? (body !== undefined ? "POST" : "GET"), headers, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    const text = await r.text();
    let b = text;
    try {
      b = JSON.parse(text);
    } catch {}
    return { status: r.status, body: raw ? text : b };
  } catch (e) {
    return { status: 0, body: String(e.cause?.code ?? e.message) };
  }
}

// ---------- WebDriver against tauri-driver ----------

const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";
export class WebDriver {
  constructor(base, application, screens) {
    this.base = base;
    this.application = application;
    this.screens = screens;
  }
  async req(method, path, body) {
    const r = await fetch(`${this.base}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${j.value?.error ?? ""} ${j.value?.message ?? ""}`);
    return j.value;
  }
  s(p) {
    return `/session/${this.id}${p}`;
  }
  async start() {
    this.id = (await this.req("POST", "/session", { capabilities: { alwaysMatch: { "tauri:options": { application: this.application } } } })).sessionId;
  }
  async end() {
    if (this.id) await this.req("DELETE", `/session/${this.id}`).catch(() => {});
    this.id = null;
  }
  exec(script, args = []) {
    return this.req("POST", this.s("/execute/sync"), { script, args });
  }
  execAsync(script, args = []) {
    return this.req("POST", this.s("/execute/async"), { script, args });
  }
  /** `fetch` from the page itself: `{ status, body }`. */
  pageFetch(path, init = {}) {
    return this.execAsync(
      "const done = arguments[arguments.length - 1]; const [p, i] = arguments;" +
        "fetch(p, i).then(async (r) => { const t = await r.text(); let b = t; try { b = JSON.parse(t) } catch {} done({ status: r.status, body: b }) }, (e) => done({ status: 0, body: String(e) }))",
      [path, init],
    );
  }
  async find(css) {
    return (await this.req("POST", this.s("/element"), { using: "css selector", value: css }))[ELEMENT];
  }
  click(el) {
    return this.req("POST", this.s(`/element/${el}/click`), {});
  }
  async clickOn(css) {
    return this.click(await this.find(css));
  }
  type(el, text) {
    return this.req("POST", this.s(`/element/${el}/value`), { text });
  }
  has(css) {
    return this.exec("return !!document.querySelector(arguments[0])", [css]);
  }
  text(css) {
    return this.exec("const e = document.querySelector(arguments[0]); return e ? e.textContent : null", [css]);
  }
  attr(css, name) {
    return this.exec("const e = document.querySelector(arguments[0]); return e ? e.getAttribute(arguments[1]) : null", [css, name]);
  }
  handles() {
    return this.req("GET", this.s("/window/handles"));
  }
  async window(test) {
    for (const h of await this.handles()) {
      await this.req("POST", this.s("/window"), { handle: h });
      if (test(await this.exec("return location.href"))) return h;
    }
    return null;
  }
  setup() {
    return this.window((u) => u.startsWith("tauri://") || u.includes("tauri.localhost"));
  }
  main() {
    return this.window((u) => u.startsWith("cp://localhost"));
  }
  /** In-app navigation of the PWA: a pushState and the popstate its router listens for. */
  async goto(path) {
    await this.exec("history.pushState(null, '', arguments[0]); dispatchEvent(new PopStateEvent('popstate'))", [path]);
  }
  async shot(name) {
    const png = await this.req("GET", this.s("/screenshot")).catch(() => null);
    if (png) writeFileSync(join(this.screens, `${name}.png`), Buffer.from(png, "base64"));
    writeFileSync(join(this.screens, `${name}.html`), (await this.exec("return document.documentElement.outerHTML").catch(() => "")) ?? "");
  }
}

// ---------- the phone ----------

export async function launchPhoneBrowser() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k)));
  return chromium.launch({ args: ["--no-proxy-server"], env });
}
export async function phonePage(browser, log) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const pg = await ctx.newPage();
  pg.on("console", (m) => appendFileSync(log, `console ${m.type()} ${m.text()}\n`));
  pg.on("requestfailed", (r) => appendFileSync(log, `failed ${r.url()} ${r.failure()?.errorText}\n`));
  return pg;
}
export async function pageCookie(page) {
  const c = (await page.context().cookies()).find((c) => c.name === "alethio_device");
  if (!c) throw new Error("the phone holds no device cookie");
  return `alethio_device=${c.value}`;
}
export async function pshot(pg, dir, name) {
  await pg.screenshot({ path: join(dir, `${name}.png`), fullPage: true }).catch(() => {});
  writeFileSync(join(dir, `${name}.html`), await pg.content().catch(() => ""));
}

const req = createRequire(join(root, "apps/desktop/package.json"));
export function decodeQr(pngB64) {
  const jsQR = req("jsqr");
  const { PNG } = req("pngjs");
  const png = PNG.sync.read(Buffer.from(pngB64, "base64"));
  return jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data ?? null;
}

/** Files under `paths` whose bytes contain any of `needles`. */
export function scanFor(needles, paths) {
  const hits = [];
  const walk = (p) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      let entries = [];
      try {
        entries = readdirSync(p);
      } catch {}
      for (const n of entries) walk(join(p, n));
      return;
    }
    if (!st.isFile() || st.size > 400e6) return;
    let data;
    try {
      data = readFileSync(p);
    } catch {
      return;
    }
    if (needles.some((n) => data.includes(n))) hits.push(p);
  };
  for (const p of paths) walk(p);
  return hits;
}

/** A child of the e2e as `user` with exactly `env`; its output appended to `log`. */
export function asUser(user, cmd, args, env, log, spawned) {
  const pairs = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  const p = spawn("runuser", ["-u", user, "--", "env", "-i", ...pairs, cmd, ...args], { stdio: ["pipe", "pipe", "pipe"] });
  if (log) {
    p.stdout.on("data", (d) => appendFileSync(log, d));
    p.stderr.on("data", (d) => appendFileSync(log, d));
  }
  p.exited = new Promise((r) => p.on("exit", (code, signal) => r({ code, signal })));
  spawned?.push(p);
  return p;
}
