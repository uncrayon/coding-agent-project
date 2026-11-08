// M5 acceptance (docs/M5-PLAN.md §6), run by scripts/e2e-m5.sh on a fresh run dir. The .deb built
// from this tree is installed with apt and launched by tauri-driver as the non-root user
// alethio-e2e under Xvfb; the phone is a phone-sized Chromium on the LAN address. Every check reads
// an independent source: workerd's SQLite, node.sqlite, /proc, ss, the WebDriver DOM and
// screenshots, jsQR, the shell's run/viewer.cred and find. Since M5.1 this is the headless path: no
// session bus, so the app holds a viewer, and its main window is at cp://localhost.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { lanAddress, root, sleep, sqlite } from "./lib.mjs";

const { values: opt } = parseArgs({ options: { run: { type: "string" }, deb: { type: "string" }, port: { type: "string", default: "8860" }, only: { type: "string" } } });
const RUN = opt.run;
const PORT = Number(opt.port);
const ONLY = opt.only ? new Set(opt.only.split(",")) : null;
const want = (s) => !ONLY || ONLY.has(s);
const product = JSON.parse(readFileSync(join(root, "product.json"), "utf8"));
const LIB = `/usr/lib/${product.name}`;
const RES = `${LIB}/resources`;
const BIN = "/usr/bin/alethio-desktop";
const USER = "alethio-e2e";
const MODEL = "deepseek-flash";
const LAN = lanAddress();
const HOME = join(RUN, "home");
const XDG_DATA = join(HOME, "Application Data");
const DATA = join(XDG_DATA, product.identifier);
const dirs = { logs: join(RUN, "logs"), screens: join(RUN, "screens"), phone: join(RUN, "phone"), n2: join(RUN, "n2") };
const req = createRequire(join(root, "apps/desktop/package.json"));
const jsQR = req("jsqr");
const { PNG } = req("pngjs");
const SPEND_CEILING = 30_000_000;
/** The main window's origin: the shell's custom scheme (M5.1 §1.5). */
const MAIN = "cp://localhost";
const RUN_START = new Date();

const results = [];
const observe = (k, v) => {
  console.log(`OBSERVE ${k}: ${v}`);
  results.push([k, v]);
};
class Fail extends Error {}
class Inconclusive extends Error {}
const fail = (why) => {
  throw new Fail(why);
};
const expect = (what, ok, detail = "") => {
  if (!ok) fail(`${what}${detail ? `: ${detail}` : ""}`);
};
async function until(what, ms, f, every = 250) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try {
      last = await f();
    } catch (e) {
      last = undefined;
      if (e instanceof Fail) throw e;
    }
    if (last) return last;
    if (Date.now() > end) fail(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(every);
  }
}
const sh = (cmd, args, o = {}) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...o });
const uid = Number(sh("id", ["-u", USER]).trim());
const ulidOf = (s) => s.slice(s.indexOf(":") + 1);
const rid = () => `e2e-${randomBytes(6).toString("hex")}`;

// ---------- processes ----------

const spawned = [];
const proc = (pid, f) => {
  try {
    return readFileSync(`/proc/${pid}/${f}`, "utf8");
  } catch {
    return null;
  }
};
const exe = (pid) => {
  try {
    return readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return null;
  }
};
const cmdline = (pid) => (proc(pid, "cmdline") ?? "").split("\0").filter(Boolean);
const environ = (pid) => (proc(pid, "environ") ?? "").split("\0").filter(Boolean);
const names = (env) => env.map((e) => e.slice(0, e.indexOf("="))).sort();
const statOf = (pid) => {
  const s = proc(pid, "stat");
  if (!s) return null;
  const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
  return { state: f[0], ppid: Number(f[1]), pgid: Number(f[2]) };
};
const alive = (pid) => {
  const s = statOf(pid);
  return !!s && s.state !== "Z";
};
const pids = () => readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number);
const children = (pid) => pids().filter((p) => statOf(p)?.ppid === pid);
function descendants(pid) {
  const out = [];
  const walk = (p) => children(p).forEach((c) => (out.push(c), walk(c)));
  walk(pid);
  return out;
}
/** Every live process that belongs to the product: run from the installed bundle or holding this run's home. */
function productProcs() {
  return pids().filter((p) => {
    if (p === process.pid || !alive(p)) return false;
    const e = exe(p) ?? "";
    if (e.startsWith(LIB) || e === BIN) return true;
    const c = cmdline(p).join(" ");
    return c.includes(HOME) && !/Xvfb|tauri-driver|WebKitWebDriver/.test(c);
  });
}

function asUser(cmd, args, env, log) {
  const pairs = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  const p = spawn("runuser", ["-u", USER, "--", "env", "-i", ...pairs, cmd, ...args], { stdio: ["pipe", "pipe", "pipe"] });
  if (log) {
    p.stdout.on("data", (d) => appendFileSync(log, d));
    p.stderr.on("data", (d) => appendFileSync(log, d));
  }
  p.exited = new Promise((r) => p.on("exit", (code, signal) => r({ code, signal })));
  spawned.push(p);
  return p;
}

// ---------- the app, its files and its control plane ----------

const state = () => JSON.parse(readFileSync(join(DATA, "run/state.json"), "utf8"));
const sidecar = (n) => state().sidecars.find((s) => s.name === n);
const healthy = (n) => sidecar(n)?.state.t === "healthy" && sidecar(n);
const guarded = (guardPid) => children(guardPid).find(alive);
const userDb = () => {
  const dir = join(DATA, "cp/control-plane-UserDO");
  const f = readdirSync(dir).find((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite" && sqlite(join(dir, f), "SELECT count(*) AS n FROM sqlite_master WHERE name = 'devices'")[0].n);
  if (!f) throw new Error("no UserDO database yet");
  return join(dir, f);
};
const devices = (kind) => sqlite(userDb(), "SELECT device_id, kind, name, last_seen, revoked_at FROM devices WHERE kind = ? ORDER BY created_at", [kind]);
const live = (kind) => devices(kind).filter((d) => !d.revoked_at);
const nodeRow = (node) => {
  const r = sqlite(userDb(), "SELECT node, caps, online, last_seen FROM nodes WHERE node = ?", [node])[0];
  return r && { ...r, caps: JSON.parse(r.caps) };
};
const harnessStates = (node) => Object.fromEntries((nodeRow(node)?.caps.harnesses ?? []).map((h) => [h.id, h]));
const identity = (data) => sh(`${RES}/bin/alethio-node`, ["identity", "--data", data]).trim();
const cpUrl = () => `http://127.0.0.1:${state().port}`;
const lanUrl = () => `http://${LAN}:${state().port}`;

async function http(base, path, { method, body, cookie, origin, raw } = {}) {
  const headers = { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) };
  try {
    const r = await fetch(`${base}${path}`, { method: method ?? (body !== undefined ? "POST" : "GET"), headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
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

/** Listening TCP sockets of `pid` as `addr:port`, from /proc/net/tcp{,6} and the pid's socket fds. */
function listening(pid) {
  const inodes = new Set();
  try {
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
      if (m) inodes.add(m[1]);
    }
  } catch {}
  const out = [];
  for (const f of ["tcp", "tcp6"]) {
    for (const l of (proc("net", f) ?? "").split("\n").slice(1)) {
      const c = l.trim().split(/\s+/);
      if (c[3] !== "0A" || !inodes.has(c[9])) continue;
      const [hex, port] = c[1].split(":");
      const ip = hex.length === 8 ? hex.match(/../g).reverse().map((h) => parseInt(h, 16)).join(".") : `[${hex}]`;
      out.push(`${ip}:${parseInt(port, 16)}`);
    }
  }
  return out;
}

/** The desktop's viewer cookie, read from the shell's `run/viewer.cred` the way an agent could (M5.1 §1.4). */
function desktopCookie() {
  const value = readFileSync(join(DATA, "run/viewer.cred"), "utf8").trim();
  if (!value) throw new Error("run/viewer.cred is empty");
  return `alethio_device=${value}`;
}

// ---------- WebDriver against tauri-driver ----------

const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";
class WebDriver {
  constructor(base) {
    this.base = base;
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
    this.id = (await this.req("POST", "/session", { capabilities: { alwaysMatch: { "tauri:options": { application: BIN } } } })).sessionId;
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
  async find(css) {
    return (await this.req("POST", this.s("/element"), { using: "css selector", value: css }))[ELEMENT];
  }
  click(el) {
    return this.req("POST", this.s(`/element/${el}/click`), {});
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
  async window(test) {
    for (const h of await this.req("GET", this.s("/window/handles"))) {
      await this.req("POST", this.s("/window"), { handle: h });
      if (test(await this.exec("return location.href"))) return h;
    }
    return null;
  }
  setup() {
    return this.window((u) => u.startsWith("tauri://") || u.includes("tauri.localhost"));
  }
  main() {
    return this.window((u) => u.startsWith(MAIN));
  }
  async shot(name) {
    const png = await this.req("GET", this.s("/screenshot")).catch(() => null);
    if (png) writeFileSync(join(dirs.screens, `${name}.png`), Buffer.from(png, "base64"));
    writeFileSync(join(dirs.screens, `${name}.html`), (await this.exec("return document.documentElement.outerHTML").catch(() => "")) ?? "");
  }
}

let wd = null;
let driver = null;
let xvfb = null;
const TD_PORT = PORT + 1;
const CA = join(RUN, "ca.crt");
function appEnv(path) {
  return {
    HOME,
    PATH: path,
    LANG: "C.UTF-8",
    DISPLAY: ":86",
    XDG_DATA_HOME: XDG_DATA,
    XDG_CACHE_HOME: join(HOME, ".cache"),
    XDG_CONFIG_HOME: join(HOME, ".config"),
    XDG_RUNTIME_DIR: join(RUN, "xdg-run"),
    HTTPS_PROXY: process.env.HTTPS_PROXY ?? "",
    NO_PROXY: `127.0.0.1,localhost,${LAN}`,
    SSL_CERT_FILE: CA,
    ALETHIO_DESKTOP_GATEWAY_TEST_LIMITS: "max_calls=60,max_output_tokens=2048",
    ALETHIO_DESKTOP_SHOW_SETUP: "1",
  };
}
async function launchApp(path) {
  if (driver) {
    driver.kill("SIGTERM");
    await driver.exited;
  }
  driver = asUser(join(RUN, "tauri-driver"), ["--port", String(TD_PORT), "--native-port", String(PORT + 2), "--native-driver", "/usr/bin/WebKitWebDriver"], appEnv(path), join(dirs.logs, "tauri-driver.log"));
  await until("tauri-driver listening", 20_000, () => fetch(`http://127.0.0.1:${TD_PORT}/status`).then((r) => r.ok));
  wd = new WebDriver(`http://127.0.0.1:${TD_PORT}`);
  await wd.start();
  await until("run/state.json from a live shell", 60_000, () => alive(state().pid) && exe(state().pid) === BIN);
  await until("both sidecars healthy", 90_000, () => healthy("workerd") && healthy("node"));
  return state().pid;
}

// ---------- the phone ----------

let browser = null;
let phone = null;
async function phonePage() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k)));
  browser ??= await chromium.launch({ args: ["--no-proxy-server"], env });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const pg = await ctx.newPage();
  const log = join(dirs.logs, "phone.log");
  pg.on("console", (m) => appendFileSync(log, `console ${m.type()} ${m.text()}\n`));
  pg.on("websocket", (ws) => {
    appendFileSync(log, `ws open ${ws.url()}\n`);
    ws.on("socketerror", (e) => appendFileSync(log, `ws error ${e}\n`));
    ws.on("close", () => appendFileSync(log, `ws close ${ws.url()}\n`));
  });
  pg.on("requestfailed", (r) => appendFileSync(log, `failed ${r.url()} ${r.failure()?.errorText}\n`));
  return pg;
}
async function phoneCookie() {
  const c = (await phone.context().cookies()).find((c) => c.name === "alethio_device");
  if (!c) throw new Error("the phone holds no device cookie");
  return `alethio_device=${c.value}`;
}
const asPhone = async (path, init = {}) => http(lanUrl(), path, { ...init, cookie: await phoneCookie(), origin: lanUrl() });
async function pshot(pg, name) {
  await pg.screenshot({ path: join(dirs.screens, `${name}.png`), fullPage: true }).catch(() => {});
  writeFileSync(join(dirs.screens, `${name}.html`), await pg.content().catch(() => ""));
}

// ---------- scenarios ----------

async function scenarioI() {
  observe("i.deb_mb", Math.round(statSync(opt.deb).size / 1e6));
  const check = sh(process.execPath, [join(root, "scripts/check-bundle.mjs"), RES, "--platform", "linux-x64"]).trim();
  expect("check-bundle on the installed copy", check.startsWith("OK bundle:"), check);
  observe("i.bundle_files", check.match(/(\d+) files/)[1]);
  const claude = sh("find", [LIB, "-name", "claude"]).trim();
  observe("i.claude_in_bundle", claude ? claude.split("\n").length : 0);
  expect("no claude file in the bundle", !claude, claude);
}

const ids = {};
let firstHarnessSeen = null;
async function scenarioF() {
  const t0 = Date.now();
  const watch = setInterval(() => {
    try {
      const n = live("node")[0];
      if (!firstHarnessSeen && n) {
        const h = harnessStates(n.device_id);
        if (Object.keys(h).length) firstHarnessSeen = h;
      }
    } catch {}
  }, 300);
  const shell = await launchApp("/usr/bin:/bin");
  observe("f.started_ms", Date.now() - t0);
  const w = guarded(healthy("workerd").pid);
  const n = guarded(healthy("node").pid);
  expect("workerd runs from the bundle", exe(w) === `${RES}/bin/workerd`, exe(w));
  expect("the node runs from the bundle", exe(n) === `${RES}/bin/alethio-node` && cmdline(n)[1] === "serve", `${exe(n)} ${cmdline(n)[1]}`);
  for (const [name, pid] of [["workerd", w], ["node", n]]) {
    const g = statOf(pid).ppid;
    expect(`${name}'s parent is a guard whose parent is the shell`, exe(g) === `${RES}/bin/alethio-node` && cmdline(g)[1] === "guard" && statOf(g).ppid === shell, `${cmdline(g).join(" ")} ppid ${statOf(g)?.ppid}`);
  }
  observe("f.sidecars", `workerd=${w} node=${n} under guards of shell ${shell}`);
  const hz = await http(cpUrl(), "/healthz", { raw: true });
  expect("/healthz", hz.status === 200, `${hz.status} ${hz.body}`);
  const ident = identity(join(DATA, "node"));
  ids.node = ident.split(" ")[1];
  const nodes = live("node");
  expect("one node device equal to node.sqlite's identity", nodes.length === 1 && nodes[0].device_id === ids.node, JSON.stringify(nodes));
  await until("the node's last_seen under 20 s old", 30_000, () => Date.now() - Date.parse(nodeRow(ids.node)?.last_seen ?? 0) < 20_000);
  observe("f.node", ids.node);
  const hs = await until("codex, pi, dsh ready in the UserDO projection", 60_000, () => {
    const h = harnessStates(ids.node);
    return ["codex", "pi", "dsh"].every((x) => h[x]?.state === "ready") && h;
  });
  expect("claude-code not_installed with the detail", hs["claude-code"]?.state === "not_installed" && /not found/i.test(hs["claude-code"].detail ?? ""), JSON.stringify(hs["claude-code"]));
  observe("f.harnesses", Object.entries(hs).map(([k, v]) => `${k}=${v.state}`).join(","));
  clearInterval(watch);
  const atHello = ["codex", "pi", "dsh"].filter((x) => firstHarnessSeen?.[x]?.state === "ready");
  observe("f.ready_at_hello", atHello.join(","));
  expect("warm start: codex, pi, dsh ready in the first projection row", atHello.length === 3, JSON.stringify(firstHarnessSeen));
  await until("the setup window", 30_000, () => wd.setup());
  await until("claude-missing with the install line and claude-code not_installed", 30_000, async () => (await wd.has("[data-testid=claude-missing]")) && (await wd.has("[data-testid=harness][data-id=claude-code][data-view=not_installed]")));
  observe("f.claude", "missing");
  await wd.shot("f-setup");
  const WORKERD_ENV = ["ALETHIO_BOOTSTRAP_CODES", "ALETHIO_ORIGINS", "ALETHIO_PAIRING_EPOCH", "HOME", "LANG", "PATH", "TMPDIR"];
  // The proxy variables pass through only when the app has them set (stack.rs NODE_ENV_PASSED).
  const NODE_ENV = ["HOME", ...(process.env.HTTPS_PROXY ? ["HTTPS_PROXY"] : []), "LANG", "NO_PROXY", "PATH", "SSL_CERT_FILE", "TMPDIR"];
  expect("workerd's environment is exactly the closed list", names(environ(w)).join() === WORKERD_ENV.join(), names(environ(w)).join());
  expect("the node's environment is exactly the closed list", names(environ(n)).join() === NODE_ENV.join(), names(environ(n)).join());
  for (const pid of [w, n]) expect("no signing material in an environment", !environ(pid).some((e) => /^ALETHIO_(SEAL_KEY|REPL_SECRET|CP_)/.test(e)));
  const token = sqlite(join(DATA, "node/node.sqlite"), "SELECT value FROM identity WHERE key = 'token'")[0].value;
  for (const pid of [w, n]) expect("no token or code in a command line", !cmdline(pid).join(" ").includes(token) && !/\d{4}-\d{12}/.test(cmdline(pid).join(" ")));
  observe("f.env_exact", "workerd,node");
  const socks = listening(w);
  expect("workerd listens only on loopback", socks.length > 0 && socks.every((a) => a.startsWith("127.0.0.1:")), socks.join(" "));
  expect("workerd's http socket is the app's port", socks.includes(`127.0.0.1:${state().port}`), socks.join(" "));
  observe("f.lan_closed", true);
  const hp = pids().filter((p) => exe(p) === `${RES}/node/bin/node`);
  observe("f.harness_processes_on_bundled_node", hp.length);
}

let OR_KEY = process.env.OPENROUTER_API_KEY ?? "";
async function saveKey(provider, key) {
  await wd.setup();
  await wd.exec("const s = document.querySelector('[data-testid=key-provider]'); s.value = arguments[0]; s.dispatchEvent(new Event('change'))", [provider]);
  const seen = [];
  const poll = setInterval(() => {
    for (const p of pids()) {
      const c = cmdline(p);
      if (c.includes("secrets") && c.includes("set") && !seen.some((s) => s.pid === p)) seen.push({ pid: p, env: environ(p), cmd: c });
    }
  }, 5);
  await wd.type(await wd.find("[data-testid=key-input]"), key);
  await wd.click(await wd.find("[data-testid=key-save]"));
  await until(`key saved for ${provider}`, 20_000, () => wd.has(`[data-testid=key-saved][data-provider=${provider}]`));
  clearInterval(poll);
  for (const s of seen) expect("the secrets set child's environ and cmdline hold no key", ![...s.env, ...s.cmd].join("\n").includes(key));
  expect("the key field is empty after Save", (await wd.exec("return document.querySelector('[data-testid=key-input]').value")) === "");
  return seen.length;
}
function scanFor(needles, paths) {
  const hits = [];
  const walk = (p) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      for (const n of readdirSync(p)) walk(join(p, n));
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
async function scenarioK() {
  if (!OR_KEY) {
    OR_KEY = `sk-or-sentinel-${randomBytes(20).toString("hex")}`;
    observe("k.openrouter_key", "absent, sentinel typed");
  }
  const childSeen = (await saveKey("deepseek", process.env.DEEPSEEK_API_KEY || "proxy-injected")) + (await saveKey("openrouter", OR_KEY));
  observe("k.child_seen", childSeen);
  const names = sqlite(join(DATA, "node/node.sqlite"), "SELECT name FROM secrets ORDER BY name").map((r) => r.name);
  expect("node.sqlite holds both provider keys", names.includes("provider/deepseek") && names.includes("provider/openrouter"), names.join());
  observe("k.keys_set", "deepseek,openrouter");
  const mode = (p) => statSync(p).mode & 0o777;
  const files = ["node.sqlite", "node.sqlite-wal", "node.sqlite-shm"].map((f) => join(DATA, "node", f)).filter(existsSync);
  for (const f of files) expect(`${f} is 0600`, mode(f) === 0o600, mode(f).toString(8));
  for (const d of ["", "cp", "node", "work", "logs", "run", "tmp", "webview", "harness"]) expect(`app-data dir ${d || "."} is 0700`, mode(join(DATA, d)) === 0o700, mode(join(DATA, d)).toString(8));
  observe("k.modes", "ok");
  await wd.shot("k-keys");
  const key = Buffer.from(OR_KEY);
  const needles = [key, Buffer.from(key.toString("hex")), Buffer.from(key.toString("base64"))];
  const newer = (dir) => sh("find", [dir, "-xdev", "-type", "f", "-newermt", RUN_START.toISOString()], { stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean);
  const tmpFiles = [...newer("/tmp"), ...newer("/var/tmp")];
  const corePattern = readFileSync("/proc/sys/kernel/core_pattern", "utf8").trim();
  const coreDir = corePattern.startsWith("/") ? corePattern.replace(/\/[^/]*$/, "") : null;
  const hits = scanFor(needles, [HOME, dirs.logs, LIB, ...tmpFiles, ...(coreDir && existsSync(coreDir) ? [coreDir] : [])]);
  const allowed = new Set(["node.sqlite", "node.sqlite-wal", "node.sqlite-shm"].map((f) => join(DATA, "node", f)));
  const outside = hits.filter((h) => !allowed.has(h));
  let journal = "none";
  try {
    sh("journalctl", ["--since", RUN_START.toISOString().replace("T", " ").slice(0, 19), "-o", "cat"]).includes(OR_KEY) && outside.push("journal");
    journal = "scanned";
  } catch {}
  observe("k.journal", journal);
  const swaps = sh("swapon", ["--show=NAME", "--noheadings"]).trim();
  observe("k.swap", swaps ? `${swaps} (not readable here)` : "none");
  const copy = join(RUN, "node-copy.sqlite");
  copyFileSync(join(DATA, "node/node.sqlite"), copy);
  sh("python3", ["-c", "import sqlite3,sys\nc=sqlite3.connect(sys.argv[1])\nc.execute('DELETE FROM secrets')\nc.commit()\nc.execute('VACUUM')\nc.close()", copy]);
  if (scanFor(needles, [copy]).length) outside.push("node.sqlite outside the secrets table");
  observe("k.key_hits_outside_secrets", outside.length);
  expect("the OpenRouter key appears only in node.sqlite's secrets", outside.length === 0, outside.join(", "));
}

function decodeQr(pngB64) {
  const png = PNG.sync.read(Buffer.from(pngB64, "base64"));
  return jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data ?? null;
}
async function pairPhone(label) {
  await wd.setup();
  const before = healthy("workerd").pid;
  const clicked = await wd.has("[data-testid=pair-phone]");
  if (clicked) await wd.click(await wd.find("[data-testid=pair-phone]"));
  await until("phone code and QR", 20_000, async () => (await wd.has("[data-testid=phone-code]")) && (await wd.has("[data-testid=phone-qr] svg")));
  const w = await until("workerd restarted and listening on the LAN address", 15_000, () => {
    const g = healthy("workerd");
    const pid = g && guarded(g.pid);
    return g && (g.pid !== before || !clicked) && pid && listening(pid).includes(`${LAN}:${state().port}`) && pid;
  });
  await wd.shot(`${label}-qr`);
  await wd.exec("document.querySelector('[data-testid=phone-qr]').scrollIntoView({ block: 'center' })");
  const decoded = decodeQr(await wd.req("GET", wd.s("/screenshot")));
  const url = (await wd.text("[data-testid=phone-url]"))?.trim();
  const shownUrl = url?.split(/\s+/).find((u) => u.startsWith(`http://${LAN}`));
  expect("the QR code decodes to the phone URL with the LAN address", decoded && decoded === shownUrl && new RegExp(`^http://${LAN.replaceAll(".", "\\.")}:${state().port}/#pair=\\d{4}-?\\d{12}$`).test(decoded), `qr=${decoded} url=${url}`);
  return { url: decoded, workerd: w };
}
async function scenarioP() {
  const { url } = await pairPhone("p");
  observe("p.lan_opened_on_click", true);
  observe("p.qr_url_matches", true);
  const lanState = await http(lanUrl(), "/api/pair/state");
  observe("p.pair_state_on_lan", lanState.status);
  expect("/api/pair/state on the LAN socket is 404", lanState.status === 404);
  phone = await phonePage();
  await phone.goto(url);
  await phone.getByTestId("pair-submit").waitFor({ timeout: 30_000 });
  const filled = await phone.getByTestId("pair-code").inputValue();
  expect("the Pair screen has the code filled in", filled.replace(/\D/g, "") === url.split("#pair=")[1].replace(/\D/g, ""), filled);
  await phone.getByTestId("pair-name").fill("phone").catch(() => {});
  await phone.getByTestId("pair-submit").click();
  await until("one phone and one viewer in UserDO", 20_000, () => live("device").length === 1 && live("viewer").length === 1);
  observe("p.phone_via", "lan");
  const v0 = live("viewer")[0];
  await until("the viewer's last_seen advances (the desktop polls)", 60_000, () => live("viewer")[0].last_seen !== v0.last_seen);
  observe("p.viewer", 1);
  const st = await http(cpUrl(), "/api/pair/state");
  expect("pair state on loopback says paired", st.body?.phone === "paired", JSON.stringify(st.body));
  await until("phone-paired in the setup window", 8_000, async () => (await wd.setup()) && wd.has("[data-testid=phone-paired]"));
  await until("the main window is in view mode", 15_000, async () => (await wd.main()) && wd.has("[data-scope=view]"));
  await wd.shot("p-main-view");
  await pshot(phone, "p-phone");
}

const FAKE = "01JC2G7Q8M3X9K4T5V6W7Y8Z9B";
async function scenarioV() {
  const cookie = desktopCookie();
  const o = cpUrl();
  const full = [
    ["POST", "/api/sessions", { client_request_id: rid(), prompt: "x", node: null, harness: "pi", model: MODEL, effort: null, repo: { provider: "node_local", node: ids.node, name: "scratch" }, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null }],
    ["POST", `/api/sessions/${FAKE}/approvals`, { request_id: "r", option_id: "allow" }],
    ["POST", `/api/sessions/${FAKE}/cancel`, { client_request_id: rid() }],
    ["POST", `/api/trees/${FAKE}/kill`, {}],
    ["POST", "/api/pair/codes", { kind: "device" }],
    ["POST", "/api/pair/codes", { kind: "node" }],
    ["POST", "/api/pair/codes", { kind: "viewer" }],
    ["PUT", "/api/registry/items/skill/x", { body: "x" }],
    ["POST", "/api/me/links", {}],
    ["POST", "/api/a2a/endpoints/x/tokens", {}],
    ["GET", "/api/replication", undefined],
  ];
  let refused = 0;
  for (const [method, path, body] of full) {
    const r = await http(o, path, { method, body, cookie, origin: o });
    if (r.status === 403 && r.body?.error === "view_only") refused++;
    else fail(`${method} ${path} with the desktop cookie answered ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
  }
  observe("v.full_routes_refused", `${refused}/${full.length}`);
  const view = ["/api/me", "/api/sessions", "/api/nodes", "/api/registry"];
  let served = 0;
  for (const p of view) {
    const r = await http(o, p, { cookie, origin: o });
    expect(`GET ${p} with the desktop cookie`, r.status >= 200 && r.status < 300, `${r.status}`);
    served++;
  }
  observe("v.view_routes_served", `${served}/${view.length}`);
  const me = await http(o, "/api/me", { cookie, origin: o });
  expect("the desktop is a view-scoped viewer", me.body?.scope === "view");
  const pc = await asPhone("/api/pair/codes", { body: { kind: "viewer" } });
  observe("v.phone_control", pc.status);
  expect("the phone may mint a viewer code (the check is not vacuous)", pc.status === 200, JSON.stringify(pc.body));
  const w = guarded(healthy("workerd").pid);
  expect("workerd holds no seal key", !environ(w).some((e) => e.startsWith("ALETHIO_SEAL_KEY=")));
  const phoneId = live("device")[0].device_id;
  const forged = `alethio_device=${Buffer.from(JSON.stringify({ device: phoneId })).toString("base64url")}.${randomBytes(32).toString("base64url")}`;
  const f = await http(o, "/api/sessions", { cookie: forged, origin: o });
  observe("v.forged_cookie", f.status);
  expect("a dotted cookie forged for the phone is 401", f.status === 401, `${f.status}`);
  await wd.main();
  const cmds = [["desktop_status", {}], ["set_provider_key", { req: { provider: "deepseek", key: "x" } }], ["pair_phone", {}], ["reset_pairing", {}], ["set_lan", { on: true }], ["open_main", {}]];
  const out = await wd.execAsync(
    "const done = arguments[arguments.length - 1]; const i = window.__TAURI_INTERNALS__; if (!i) return done(arguments[0].map(() => 'absent'));" +
      "Promise.all(arguments[0].map(([c, a]) => i.invoke(c, a).then(() => 'ok', (e) => 'refused: ' + e))).then(done);",
    [cmds],
  );
  const allowed = out.filter((r) => !(r === "absent" || r.startsWith("refused")));
  expect("the main window cannot invoke a shell command", allowed.length === 0, out.join("; "));
  observe("v.main_ipc", out.every((r) => r === "absent") ? "absent" : "refused");
}

let nanousd = 0;
let openrouterCalls = 0;
async function eventsOf(session) {
  const out = [];
  for (let after = 0; ; ) {
    const r = await asPhone(`/api/sessions/${ulidOf(session)}/events?after=${after}&limit=1000`);
    if (r.status !== 200) fail(`events of ${session}: ${r.status}`);
    out.push(...r.body.events);
    if (!r.body.events.length || r.body.events.at(-1).seq >= r.body.last_seq) return out;
    after = r.body.events.at(-1).seq;
  }
}
const calls = (evs) => evs.filter((e) => e.type === "model_call").map((e) => e.payload);
async function account(session) {
  for (const c of calls(await eventsOf(session))) {
    nanousd += Number(c.cost?.nanousd ?? 0);
    if (c.provider === "openrouter") openrouterCalls++;
  }
}
async function createSession(harness, prompt, floor, node = ids.node) {
  const r = await asPhone("/api/sessions", { body: { client_request_id: rid(), prompt, node, harness, model: MODEL, effort: "low", repo: { provider: "node_local", node, name: "scratch" }, approval_floor: floor, nodes: null, on_offline: null, move_after_ms: null } });
  expect(`create a ${harness} session`, r.status === 200 && r.body?.session, `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  return r.body.session;
}
const summary = async (session) => ((await asPhone("/api/sessions")).body ?? []).find((s) => s.session === session);
async function settle(session, ms) {
  return until(`${session} done or idle`, ms, async () => {
    const s = await summary(session);
    if (s && ["failed", "cancelled"].includes(s.state)) return s;
    return s && ["done", "idle"].includes(s.state) && s;
  }, 1000);
}
let tries = { s: 0 };
async function scenarioS() {
  const viewers = live("viewer").length;
  await wd.end();
  await until("the app quit", 20_000, () => productProcs().length === 0);
  await launchApp("/opt/node22/bin:/usr/bin:/bin");
  expect("the same node identity", identity(join(DATA, "node")).split(" ")[1] === ids.node);
  expect("no new node device", live("node").length === 1);
  await until("the same viewer (its cookie survived)", 30_000, () => live("viewer").length === viewers && wd.main().then(() => wd.has("[data-scope=view]")));
  await wd.setup();
  await until("claude-found and the SDK ready", 90_000, async () => (await wd.has("[data-testid=claude-found]")) && (await wd.has("[data-testid=claude-sdk][data-state=ready]")));
  const sdkPkg = JSON.parse(readFileSync(join(DATA, "harness/claude-code/node_modules/@anthropic-ai/claude-agent-sdk/package.json"), "utf8"));
  const bundle = JSON.parse(readFileSync(join(root, "apps/desktop/bundle.json"), "utf8"));
  expect("the fetched SDK is the pinned version", sdkPkg.version === bundle.claude_sdk.version, sdkPkg.version);
  observe("s.claude_sdk", `fetched ${sdkPkg.version}`);
  await wd.shot("s-setup-claude");
  await until("claude-code ready in the UserDO projection", 90_000, () => harnessStates(ids.node)["claude-code"]?.state === "ready");
  for (;;) {
    tries.s++;
    try {
      await claudeSession();
      break;
    } catch (e) {
      if (!(e instanceof Inconclusive) || tries.s >= 2) throw e;
      observe("s.retry", e.message);
    }
  }
  const turns = [];
  for (const h of ["codex", "pi", "dsh"]) {
    let ok = false;
    for (let t = 0; t < 2 && !ok; t++) {
      const s = await createSession(h, "Reply with the single word OK.", "none");
      const end = await settle(s, 240_000);
      await account(s);
      const cs = calls(await eventsOf(s));
      ok = ["done", "idle"].includes(end.state) && cs.some((c) => c.outcome === "ok");
      if (!ok && t === 0) observe(`s.${h}_retry`, `${end.state} calls=${cs.map((c) => c.outcome)}`);
    }
    expect(`a one-word turn on ${h}`, ok);
    turns.push(`${h}=ok`);
  }
  observe("s.turns", turns.join(","));
  observe("s.nanousd", nanousd);
}
async function claudeSession() {
  const s = await createSession("claude-code", "Run the shell command `echo m5-ok > m5.txt`, then reply DONE.", "per_tool");
  ids.claude = s;
  const req = await until("an approval_request", 120_000, async () => (await eventsOf(s)).find((e) => e.type === "approval_request"), 2000).catch(() => null);
  if (!req) throw new Inconclusive("no approval_request within 120 s");
  const harnessProcs = descendants(guarded(healthy("node").pid)).filter(alive);
  const token = sqlite(join(DATA, "node/node.sqlite"), "SELECT value FROM identity WHERE key = 'token'")[0].value;
  const forbidden = [OR_KEY, token, desktopCookie().split("=")[1]];
  for (const p of harnessProcs) {
    const env = environ(p);
    expect(`harness process ${p} holds no key, token, cookie or ALETHIO_* value`, !env.some((e) => e.startsWith("ALETHIO_") || forbidden.some((f) => e.includes(f))), names(env).join(","));
  }
  observe("k.harness_env_clean", `true (${harnessProcs.length} processes)`);
  const cookie = desktopCookie();
  const allow = req.payload.options.find((o) => o.kind?.startsWith("allow")) ?? req.payload.options[0];
  const d = await http(cpUrl(), `/api/sessions/${ulidOf(s)}/approvals`, { body: { request_id: req.payload.request_id, option_id: allow.option_id }, cookie, origin: cpUrl() });
  observe("s.desktop_approve", d.status);
  expect("the desktop's approval is 403 view_only", d.status === 403 && d.body?.error === "view_only", JSON.stringify(d.body));
  await sleep(5000);
  expect("no approval event after the desktop's attempt", !(await eventsOf(s)).some((e) => e.type === "approval"));
  await wd.main();
  await wd.req("POST", wd.s("/url"), { url: `${MAIN}/s/${ulidOf(s)}` });
  await until("approve-on-phone in the desktop's window, no approval option", 20_000, async () => (await wd.has("[data-testid=approve-on-phone]")) && !(await wd.has("[data-testid=approval-option]")));
  await wd.shot("s-desktop-approval");
  await phone.goto(`${lanUrl()}/s/${ulidOf(s)}`);
  const option = phone.locator("[data-testid=approval-tray] [data-testid=approval-option][data-option-kind^=allow]").first();
  await option.waitFor({ timeout: 20_000 });
  await pshot(phone, "s-phone-approval");
  await option.click();
  for (let i = 0; i < 6; i++) {
    const sm = await summary(s);
    if (!sm || sm.pending_approvals === 0 || ["done", "idle", "failed"].includes(sm.state)) break;
    await sleep(4000);
    const more = phone.locator("[data-testid=approval-tray] [data-testid=approval-option][data-option-kind^=allow]").first();
    if (await more.isVisible().catch(() => false)) await more.click().catch(() => {});
  }
  const end = await settle(s, 240_000);
  await account(s);
  if (end.state !== "done" && end.state !== "idle") throw new Inconclusive(`the Claude Code session ended ${end.state}`);
  const found = sh("find", [join(DATA, "work"), "-name", "m5.txt"]).trim().split("\n").filter(Boolean);
  if (!found.some((f) => readFileSync(f, "utf8").includes("m5-ok"))) throw new Inconclusive(`no m5.txt with m5-ok in a worktree (${found.join(",")})`);
  const cs = calls(await eventsOf(s));
  expect("every model call ok and priced", cs.length > 0 && cs.every((c) => c.outcome === "ok" && Number(c.cost?.nanousd) > 0), JSON.stringify(cs.map((c) => [c.outcome, c.cost?.nanousd])));
  await wd.shot("s-desktop-done");
  observe("s.claude_session", `${s} ${end.state}, m5.txt written, ${cs.length} model calls`);
}

async function scenarioH() {
  const code = await asPhone("/api/pair/codes", { body: { kind: "node" } });
  expect("the phone mints a node code", code.status === 200, JSON.stringify(code.body));
  mkdirSync(dirs.n2, { recursive: true });
  sh("chown", [`${USER}:${USER}`, dirs.n2]);
  const env = { HOME: dirs.n2, PATH: `${RES}/node/bin:/usr/bin:/bin`, LANG: "C.UTF-8", SSL_CERT_FILE: CA, NO_PROXY: "127.0.0.1,localhost" };
  const enroll = asUser(`${RES}/bin/alethio-node`, ["enroll", "--cp", cpUrl(), "--data", join(dirs.n2, "data"), "--work-root", join(dirs.n2, "work"), "--code-stdin", "--name", "h2", "--node-bin", `${RES}/node/bin/node`, "--harness-dir", `${RES}/harness`, "--claude-bin", "none"], env, join(dirs.logs, "h2-enroll.log"));
  enroll.stdin.end(`${code.body.code}\n`);
  const e = await enroll.exited;
  expect("h2 enrolls", e.code === 0, readFileSync(join(dirs.logs, "h2-enroll.log"), "utf8").slice(-400));
  const h2 = identity(join(dirs.n2, "data")).split(" ")[1];
  let mode = "stand-in";
  try {
    writeFileSync("/proc/sys/vm/drop_caches", "3\n");
    mode = "cold";
  } catch {}
  observe("h.mode", mode === "cold" ? "cold (page cache dropped, not a cold boot)" : "stand-in");
  const t0 = Date.now();
  const args = ["serve", "--data", join(dirs.n2, "data"), "--harness-proxy-env", "drop", "--claude-bin", "none", ...(mode === "stand-in" ? ["--probe-timeouts", "1,30000"] : [])];
  const serve = asUser(`${RES}/bin/alethio-node`, args, env, join(dirs.logs, "h2-serve.log"));
  const servePid = await until("h2's serve process", 10_000, () => pids().find((p) => exe(p) === `${RES}/bin/alethio-node` && cmdline(p).join(" ").includes(join(dirs.n2, "data"))));
  let first = null;
  const ready = await until("h2's codex, pi and dsh ready in UserDO", 90_000, () => {
    const h = harnessStates(h2);
    if (!first && Object.keys(h).length) first = h;
    expect("h2's serve keeps its pid (no restart)", alive(servePid));
    return ["codex", "pi", "dsh"].every((x) => h[x]?.state === "ready") && h;
  }, 500);
  observe("h.ready_after_ms", Date.now() - t0);
  observe("h.first", ["codex", "pi", "dsh"].map((x) => `${x}=${first?.[x]?.state}${first?.[x]?.probe ? `/attempt ${first[x].probe.attempt}` : ""}`).join(","));
  if (mode === "stand-in") expect("stand-in: each harness first broken with probe.attempt 1", ["codex", "pi", "dsh"].every((x) => first?.[x]?.state === "broken" && first[x].probe?.attempt === 1), JSON.stringify(first));
  const viaPhone = ((await asPhone("/api/nodes")).body ?? []).find((n) => n.node === h2);
  expect("GET /api/nodes from the phone agrees", ["codex", "pi", "dsh"].every((x) => viaPhone?.capabilities.harnesses.find((h) => h.id === x)?.state === "ready"));
  const placed = await createSession("codex", "Reply with the single word OK.", "none", h2);
  await asPhone(`/api/sessions/${ulidOf(placed)}/cancel`, { body: { client_request_id: rid() } });
  observe("h.placed_on_h2", placed);
  observe("h.node_restarts", 0);
  serve.kill("SIGTERM");
  spawn("kill", ["-TERM", String(servePid)]);
  await until("h2 stopped", 15_000, () => !alive(servePid));
  void ready;
}

async function scenarioC() {
  const w = guarded(healthy("workerd").pid);
  const seen = nodeRow(ids.node).last_seen;
  let t = Date.now();
  process.kill(w, "SIGKILL");
  const w2 = await until("a new workerd", 10_000, () => {
    const g = healthy("workerd");
    const p = g && guarded(g.pid);
    return p && p !== w && alive(p) && p;
  }, 100);
  observe("c.workerd_back_ms", Date.now() - t);
  expect("/healthz after the restart", (await http(cpUrl(), "/healthz", { raw: true })).status === 200);
  await until("the node's link back (last_seen moves)", 30_000, () => nodeRow(ids.node).last_seen !== seen);
  await wd.main();
  await wd.req("POST", wd.s("/url"), { url: `${MAIN}/` });
  await until("the desktop shows the session list again", 30_000, () => wd.has("[data-testid=session-row]"));
  await phone.goto(`${lanUrl()}/`);
  await phone.getByTestId("session-row").first().waitFor({ timeout: 30_000 });
  const n = guarded(healthy("node").pid);
  const old = descendants(n);
  const seen2 = nodeRow(ids.node).last_seen;
  t = Date.now();
  process.kill(n, "SIGKILL");
  await until("a new node", 10_000, () => {
    const g = healthy("node");
    const p = g && guarded(g.pid);
    return p && p !== n && alive(p);
  }, 100);
  observe("c.node_back_ms", Date.now() - t);
  await until("the new node's link", 30_000, () => nodeRow(ids.node).last_seen !== seen2 && state().node.state === "connected");
  const orphans = old.filter(alive);
  observe("c.orphans", orphans.length);
  expect("no process of the old node alive", orphans.length === 0, orphans.join(" "));
  void w2;
}

async function scenarioR() {
  const epoch0 = JSON.parse(readFileSync(join(DATA, "desktop.json"), "utf8")).pairing_epoch ?? 0;
  const sessions0 = sqlite(userDb(), "SELECT count(*) AS n FROM sessions")[0].n;
  const viewers0 = devices("viewer").map((d) => d.device_id);
  await wd.setup();
  await wd.click(await wd.find("[data-testid=reset-pairing]"));
  await wd.click(await wd.find("[data-testid=reset-confirm]"));
  await until("desktop.json's epoch one higher", 10_000, () => JSON.parse(readFileSync(join(DATA, "desktop.json"), "utf8")).pairing_epoch === epoch0 + 1);
  await until("every phone and viewer revoked", 15_000, () => devices("device").every((d) => d.revoked_at) && devices("viewer").filter((d) => viewers0.includes(d.device_id)).every((d) => d.revoked_at));
  observe("r.revoked", `${devices("device").length} phones, ${viewers0.length} viewers`);
  expect("sessions kept", sqlite(userDb(), "SELECT count(*) AS n FROM sessions")[0].n === sessions0);
  expect("the node kept", live("node").some((d) => d.device_id === ids.node));
  observe("r.sessions_kept", true);
  // The LAN socket is workerd's own, not held by the shell: it refuses until the restarted workerd binds it.
  const me = await until("the control plane answering on the LAN after the reset", 30_000, async () => {
    const r = await asPhone("/api/me");
    return r.status > 0 && r;
  });
  expect("the phone's next /api/me is 401", me.status === 401, `${me.status}`);
  await until("the main window claims a new viewer", 30_000, () => live("viewer").some((d) => !viewers0.includes(d.device_id)));
  await until("the main window shows the session list", 30_000, async () => (await wd.main()) && wd.has("[data-testid=session-row]"));
  const { url } = await pairPhone("r");
  const old = phone;
  phone = await old.context().newPage();
  await old.close();
  await phone.goto(url);
  await phone.getByTestId("pair-submit").waitFor({ timeout: 30_000 });
  await phone.getByTestId("pair-name").fill("phone").catch(() => {});
  await phone.getByTestId("pair-submit").click();
  await until("the phone paired again", 20_000, () => live("device").length === 1);
  const list = (await asPhone("/api/sessions")).body ?? [];
  expect("the re-paired phone sees S's sessions", list.some((s) => s.session === ids.claude), `${list.length} sessions`);
  observe("r.repaired", true);
  await pshot(phone, "r-phone");
}

function filesOutsideAppData() {
  const allowed = [DATA, join(HOME, ".cache", product.identifier), join(HOME, ".cache/mesa_shader_cache"), join(HOME, ".cache/dconf"), join(HOME, ".local/share/mime")];
  const all = sh("find", [HOME, "-type", "f"]).split("\n").filter(Boolean);
  return all.filter((f) => !allowed.some((a) => f.startsWith(`${a}/`)));
}
async function scenarioQ() {
  const groups = sqlite(join(DATA, "node/node.sqlite"), "SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
  const pgids = groups.includes("processes") ? sqlite(join(DATA, "node/node.sqlite"), "SELECT pgid FROM processes").map((r) => Number(r.pgid)) : [];
  // The Quit menu's path (signals.rs); ending the WebDriver session would kill the shell instead.
  process.kill(state().pid, "SIGTERM");
  const q1 = await until("nothing left 10 s after the quit", 10_000, () => productProcs().length === 0 && pids().every((p) => !pgids.includes(statOf(p)?.pgid) || !alive(p))).catch(() => false);
  observe("q.after_quit", q1 ? 0 : productProcs().length);
  expect("the quit left no process", q1, productProcs().map((p) => `${p}:${cmdline(p).join(" ")}`).join("; "));
  await wd.end();
  const shell = await launchApp("/usr/bin:/bin");
  process.kill(shell, "SIGKILL");
  const q2 = await until("nothing left 10 s after the shell's SIGKILL", 10_000, () => productProcs().length === 0).catch(() => false);
  observe("q.after_crash", q2 ? 0 : productProcs().length);
  expect("the crash left no process", q2, productProcs().map((p) => `${p}:${cmdline(p).join(" ")}`).join("; "));
  await wd.end();
  const outside = filesOutsideAppData();
  // The user's own Claude Code CLI keeps its IPC sockets in /tmp/cc-socks-<uid> whatever TMPDIR
  // says (a socket path has a length limit); only those sockets are let through.
  const ccSocks = `/tmp/cc-socks-${uid}`;
  const tmp = sh("find", ["/tmp", "-xdev", "-user", USER, "-newermt", RUN_START.toISOString()])
    .split("\n")
    .filter((f) => f && !/^\/tmp\/\.X11-unix|^\/tmp\/\.X\d+-lock/.test(f))
    .filter((f) => !(f === ccSocks || (f.startsWith(`${ccSocks}/`) && statSync(f, { throwIfNoEntry: false })?.isSocket())));
  observe("q.claude_cli_sockets_in_tmp", existsSync(ccSocks) ? readdirSync(ccSocks).length : 0);
  observe("q.files_outside_app_data", outside.length + tmp.length);
  expect("no file outside the app's directories or in /tmp", outside.length + tmp.length === 0, [...outside, ...tmp].slice(0, 8).join(", "));
}

async function scenarioW() {
  await launchApp("/usr/bin:/bin");
  await wd.main();
  await wd.req("POST", wd.s("/url"), { url: `${MAIN}/s/${ulidOf(ids.claude ?? `session:${FAKE}`)}` });
  await sleep(3000);
  const cut = await wd.exec(
    "return [...document.querySelectorAll('*')].filter(e => { const s = getComputedStyle(e); return s.overflowY === 'hidden' && s.maxHeight !== 'none' && e.scrollHeight > e.clientHeight + 2 && !(e.parentElement && e.parentElement.querySelector('[data-testid=expand]')); }).length",
  );
  observe("w.cut_blocks_without_toggle", cut);
  expect("no cut-off block without its toggle in the desktop window", cut === 0);
  const native = await wd.exec("const r = getComputedStyle(document.documentElement); return r.colorScheme");
  observe("w.native_controls", `color_scheme=${native}`);
  expect("color-scheme light dark", /light/.test(native) && /dark/.test(native), native);
  await wd.shot("w-desktop-session");
  const view = sh(process.execPath, [join(root, "scripts/e2e/view.mjs"), "--design"], { cwd: root, stdio: ["ignore", "pipe", "pipe"], timeout: 600_000 });
  const safe = view.match(/OBSERVE safe_area_bars: (.*)/)?.[1];
  observe("w.safe_area_bars", safe ?? "missing");
  expect("view.mjs --design passes", /RESULT PASS/.test(view) && safe, view.split("\n").slice(-5).join(" | "));
  observe("w.hint", "CUT (no command-return hint on any screen the desktop shows)");
  await wd.end();
}

async function scenarioZ() {
  const scan = (() => {
    try {
      return sh(join(root, "scripts/secret-scan.sh"), ["--literal", OR_KEY, ...sh("find", [dirs.logs, join(DATA, "logs"), "-type", "f"]).split("\n").filter(Boolean)]);
    } catch (e) {
      return `${e.stdout ?? ""}${e.stderr ?? ""}`;
    }
  })();
  expect("secret scan of the logs", /0 findings/.test(scan), scan.slice(-400));
  observe("z.secret_scan", scan.trim().split("\n").at(-1));
}

// ---------- main ----------

async function setup() {
  try {
    sh("pkill", ["-KILL", "-u", USER]);
  } catch {}
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  mkdirSync(XDG_DATA, { recursive: true });
  mkdirSync(join(RUN, "xdg-run"), { recursive: true, mode: 0o700 });
  copyFileSync(process.env.SSL_CERT_FILE ?? "/etc/ssl/certs/ca-certificates.crt", CA);
  copyFileSync(join(root, ".tools/bin/tauri-driver"), join(RUN, "tauri-driver"));
  sh("chmod", ["0755", join(RUN, "tauri-driver")]);
  sh("chmod", ["0644", CA]);
  sh("chown", ["-R", `${USER}:${USER}`, HOME, join(RUN, "xdg-run"), dirs.logs]);
  sh("chmod", ["0777", dirs.logs]);
  xvfb = spawn("Xvfb", [":86", "-screen", "0", "1280x900x24", "-nolisten", "tcp"], { stdio: "ignore" });
  spawned.push(xvfb);
  await until("Xvfb", 10_000, () => existsSync("/tmp/.X11-unix/X86"));
}

const SCENARIOS = [["i", scenarioI], ["f", scenarioF], ["k", scenarioK], ["p", scenarioP], ["v", scenarioV], ["s", scenarioS], ["h", scenarioH], ["c", scenarioC], ["r", scenarioR], ["q", scenarioQ], ["w", scenarioW], ["z", scenarioZ]];
let verdict = "PASS";
let reason = "every scenario passed";
try {
  await setup();
  for (const [name, f] of SCENARIOS) {
    if (!want(name)) continue;
    const t = Date.now();
    console.log(`--- scenario ${name.toUpperCase()}`);
    await f();
    observe(`${name}.tries`, name === "s" ? tries.s : 1);
    observe(`${name}.ms`, Date.now() - t);
  }
  observe("total_nanousd", nanousd);
  observe("openrouter_calls", openrouterCalls);
  if (nanousd > SPEND_CEILING) fail(`spend ceiling: ${nanousd} nano-USD`);
  if (openrouterCalls) fail(`${openrouterCalls} model calls went to openrouter`);
} catch (e) {
  verdict = e instanceof Inconclusive ? "INCONCLUSIVE" : "FAIL";
  reason = e instanceof Fail || e instanceof Inconclusive ? e.message : e.stack.split("\n").slice(0, 3).join(" | ");
  await wd?.shot("failure").catch(() => {});
  if (phone) await pshot(phone, "failure-phone");
} finally {
  await wd?.end().catch(() => {});
  await browser?.close().catch(() => {});
  for (const p of productProcs()) {
    try {
      process.kill(p, "SIGKILL");
    } catch {}
  }
  for (const p of spawned) if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
  try {
    sh("pkill", ["-KILL", "-u", USER]);
  } catch {}
  writeFileSync(join(RUN, "observations.json"), JSON.stringify(results, null, 1));
}
console.log(`VERDICT: ${verdict} ${reason}`);
process.exit(verdict === "PASS" ? 0 : 1);
