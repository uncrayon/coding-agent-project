#!/usr/bin/env node
// Smoke test of the desktop shell against its real sidecars (docs/M5-PLAN.md §5 D1).
//   node apps/desktop/smoke.mjs --dev [--bin <shell>] [--node-bin <alethio-node>]
// --dev runs the debug shell with a resources dir assembled from this repo (the release node,
// the repo's workerd, this Node.js, the control-plane bundle, apps/node/harness) under Xvfb.
// It prints one `OK smoke: …` line, or `FAIL smoke: <why>` and exits 1.
// --ui drives the setup and main windows through tauri-driver instead, inside a D-Bus session with
// an unlocked gnome-keyring, and prints `OK ui: …` and `OK smoke dev credential=…` (M5.1 D2).
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, copyFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

const repo = join(import.meta.dirname, "../..");
const argv = process.argv.slice(2);
const opt = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
if (!argv.includes("--dev")) {
  console.error("usage: smoke.mjs --dev [--bin <shell>] [--node-bin <alethio-node>]");
  process.exit(2);
}
const shellBin = resolve(opt("--bin", join(repo, "target/debug/alethio-desktop")));
const nodeBin = resolve(opt("--node-bin", join(repo, "target/release/alethio-node")));
const WORKERD_ENV = ["ALETHIO_ORIGINS", "ALETHIO_BOOTSTRAP_CODES", "ALETHIO_PAIRING_EPOCH", "PATH", "HOME", "LANG", "TMPDIR"].sort();
const NODE_ENV = ["PATH", "HOME", "LANG", "TMPDIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE"];
const PASSED = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE"];
const ui = argv.includes("--ui");
const tauriDriver = opt("--tauri-driver", join(repo, ".tools/bin/tauri-driver"));

const root = mkdtempSync(join(tmpdir(), "alethio-smoke-"));
const home = join(root, "home");
const res = join(root, "res");
const spawned = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Fail extends Error {}
const fail = (why) => {
  throw new Fail(why);
};

async function until(what, ms, f) {
  const end = Date.now() + ms;
  for (;;) {
    let v;
    try {
      v = await f();
    } catch {
      v = undefined;
    }
    if (v) return v;
    if (Date.now() > end) fail(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(100);
  }
}

/** The dev stand-in for the bundle's resources (docs/M5-PLAN.md §1.8 layout). */
async function stageDev() {
  for (const d of ["bin", "node/bin", "cp", "harness"]) mkdirSync(join(res, d), { recursive: true });
  if (!existsSync(nodeBin)) fail(`no ${nodeBin}; build it with cargo build --release -p alethio-node`);
  symlinkSync(nodeBin, join(res, "bin/alethio-node"));
  symlinkSync(join(repo, "apps/control-plane/node_modules/workerd/bin/workerd"), join(res, "bin/workerd"));
  symlinkSync(process.execPath, join(res, "node/bin/node"));
  const worker = join(repo, "apps/control-plane/dist/worker.js");
  if (!existsSync(worker)) fail("no apps/control-plane/dist/worker.js; run pnpm --filter @alethio/control-plane build");
  copyFileSync(worker, join(res, "cp/worker.js"));
  const { configFor } = await import(join(repo, "apps/control-plane/dev/workerd.ts"));
  const cfg = configFor(join(res, "cp/worker.js"));
  if (cfg !== join(res, "cp/workerd.capnp")) fail(`configFor wrote ${cfg}`);
  const { build } = await import(join(repo, "apps/control-plane/node_modules/esbuild/lib/main.js"));
  await build({ entryPoints: [join(repo, "apps/control-plane/dev/codes.ts")], outfile: join(res, "cp/codes.mjs"), bundle: true, platform: "node", format: "esm", logLevel: "warning" });
  for (const h of readdirSync(join(repo, "apps/node/harness"))) symlinkSync(join(repo, "apps/node/harness", h), join(res, "harness", h));
  copyFileSync(join(repo, "apps/node/data/gateway-profile.json"), join(res, "gateway-profile.json"));
  const manifest = join(import.meta.dirname, "bundle.json");
  const m = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) : { claude_cli: { floor: "2.1.316", ceiling: "3.0.0" }, key_providers: ["deepseek", "openrouter"] };
  writeFileSync(join(res, "bundle-manifest.json"), JSON.stringify({ claude_cli: m.claude_cli, key_providers: m.key_providers }));
}

async function startXvfb() {
  const x = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "1280x900x24", "-nolisten", "tcp"], { stdio: ["ignore", "ignore", "pipe", "pipe"] });
  spawned.push(x);
  const display = await new Promise((resolve, reject) => {
    x.stdio[3].on("data", (d) => resolve(`:${String(d).trim()}`));
    x.on("exit", (c) => reject(new Error(`Xvfb exited ${c}`)));
  });
  return display;
}

/** The shell's environment: a hostile one, holding signing material the sidecars must never get. */
function shellEnv(display) {
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    LANG: process.env.LANG ?? "C.UTF-8",
    DISPLAY: display,
    ALETHIO_DESKTOP_RESOURCES: res,
    ALETHIO_SEAL_KEY: `seal-${randomBytes(8).toString("hex")}`,
    ALETHIO_REPL_SECRET: `repl-${randomBytes(8).toString("hex")}`,
    ALETHIO_WIPE_UNTIL: "9999999999999",
  };
  for (let i = 0; i < 20; i++) env[`ALETHIO_RANDOM_${randomBytes(3).toString("hex").toUpperCase()}`] = `noise-${randomBytes(6).toString("hex")}`;
  for (const k of PASSED) if (process.env[k]) env[k] = process.env[k];
  return env;
}

function launch(env) {
  const log = join(root, "shell.log");
  const p = spawn(shellBin, [], { env, stdio: ["ignore", "pipe", "pipe"] });
  p.stdout.on("data", (d) => appendFileSync(log, d));
  p.stderr.on("data", (d) => appendFileSync(log, d));
  p.exited = new Promise((r) => p.on("exit", (code, signal) => r({ code, signal })));
  spawned.push(p);
  return p;
}

const dataDir = () => {
  const base = join(home, ".local/share");
  const hit = existsSync(base) && readdirSync(base).find((d) => existsSync(join(base, d, "run/state.json")));
  return hit ? join(base, hit) : null;
};
const state = () => JSON.parse(readFileSync(join(dataDir(), "run/state.json"), "utf8"));
const sidecar = (name) => state().sidecars.find((s) => s.name === name);
const healthy = (name) => sidecar(name)?.state.t === "healthy" && sidecar(name);

/** The program a guard runs: the guard's only child. */
function guarded(guardPid) {
  const kids = readFileSync(`/proc/${guardPid}/task/${guardPid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number);
  if (kids.length !== 1) fail(`guard ${guardPid} has children ${kids}`);
  return kids[0];
}

const environ = (pid) => readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean);
const cmdline = (pid) => readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
const names = (env) => env.map((e) => e.slice(0, e.indexOf("="))).sort();

/** Every process whose environment carries this run's HOME, the smoke's own excepted. */
function leftovers() {
  const mark = `HOME=${home}`;
  const out = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try {
      if (readFileSync(`/proc/${d}/environ`, "utf8").split("\0").includes(mark)) {
        const stat = readFileSync(`/proc/${d}/stat`, "utf8");
        if (!stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) out.push(`${d}:${cmdline(d)[0] ?? "?"}`);
      }
    } catch {}
  }
  return out;
}

/** Unrevoked `devices` rows of `kind` in UserDO's SQLite, read independently of the product. */
function liveRows(cpDir, kind) {
  const dir = join(cpDir, "control-plane-UserDO");
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")) {
    const py = "import sqlite3,sys\nc=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True)\ntry:\n print(c.execute(\"select count(*) from devices where kind=? and revoked_at is null\",(sys.argv[2],)).fetchone()[0])\nexcept Exception:\n print(0)";
    n += Number(execFileSync("python3", ["-c", py, join(dir, f), kind], { encoding: "utf8" }).trim());
  }
  return n;
}

const socketInode = (link) => {
  try {
    return /^socket:\[(\d+)\]$/.exec(readlinkSync(link))?.[1] ?? null;
  } catch {
    return null;
  }
};

/**
 * `held` when the port's only loopback listener in /proc/net/tcp is a socket both the shell and workerd
 * hold. workerd takes the passed fd 3 and renumbers it, so the match is by inode, not fd number.
 */
function listenerFacts(shellPid, workerdPid, port) {
  const inodes = (pid) => new Set(readdirSync(`/proc/${pid}/fd`).map((fd) => socketInode(`/proc/${pid}/fd/${fd}`)).filter(Boolean));
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  const listeners = readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((f) => f[1] === `0100007F:${hex}` && f[3] === "0A");
  if (listeners.length !== 1) return `${listeners.length} listeners on 127.0.0.1:${port}`;
  const inode = listeners[0][9];
  if (!inodes(shellPid).has(inode)) return `the listener on 127.0.0.1:${port} (socket ${inode}) is not an fd of the shell`;
  if (!inodes(workerdPid).has(inode)) return `workerd does not serve the shell's listener (socket ${inode})`;
  return "held";
}

async function main() {
  await stageDev();
  const display = await startXvfb();
  const env = shellEnv(display);
  const secretValues = Object.entries(env).filter(([k]) => k.startsWith("ALETHIO_") && k !== "ALETHIO_DESKTOP_RESOURCES").map(([, v]) => v);
  let shell = launch(env);
  const facts = [];

  await until("workerd healthy", 60_000, () => dataDir() && healthy("workerd"));
  facts.push("workerd healthy");
  const data = dataDir();
  const ident = await until("node enrolled", 60_000, () => {
    const out = execFileSync(join(res, "bin/alethio-node"), ["identity", "--data", join(data, "node")], { encoding: "utf8" });
    return out.startsWith("IDENTITY ") && out.split(" ")[1];
  });
  facts.push(`node enrolled ${ident}`);
  await until("node connected (STATUS link line)", 30_000, () => healthy("node") && state().node.state === "connected" && state().node.node === ident);
  facts.push("node connected");
  const ready = await until("harnesses in a STATUS harnesses line", 60_000, () => {
    const h = state().harnesses;
    return h.length && h.every((x) => x.state !== "broken" || !x.probe || x.probe.next_at === null) && h;
  });
  facts.push(`harnesses ready=${ready.filter((h) => h.state === "ready").map((h) => h.id).sort().join(",") || "none"}`);
  await until("a viewer row in UserDO (no session bus: the shell claims a viewer)", 60_000, () => liveRows(join(data, "cp"), "viewer") > 0);
  const cred = state().credential;
  if (cred.t !== "view" || cred.reason.t !== "no_secret_store") fail(`without a session bus the credential is ${JSON.stringify(cred)}`);
  if (liveRows(join(data, "cp"), "desktop") !== 0) fail("a desktop row without a secret store");
  facts.push(`viewer claimed by the shell (${cred.reason.detail})`);

  const w = guarded(healthy("workerd").pid);
  const n = guarded(healthy("node").pid);
  const wNames = names(environ(w));
  if (wNames.join() !== WORKERD_ENV.join()) fail(`workerd env ${wNames} is not exactly ${WORKERD_ENV}`);
  facts.push(`workerd env=${wNames.join(",")} exact`);
  const nNames = names(environ(n));
  const nWant = [...["PATH", "HOME", "LANG", "TMPDIR"], ...PASSED.filter((k) => env[k])].sort();
  if (nNames.join() !== nWant.join() || nNames.some((k) => !NODE_ENV.includes(k))) fail(`node env ${nNames} is not exactly ${nWant}`);
  facts.push(`node env=${nNames.join(",")} exact`);
  for (const pid of [w, n, guarded(healthy("workerd").pid)]) {
    const all = [...environ(pid), ...cmdline(pid)].join("\n");
    for (const v of secretValues) if (all.includes(v)) fail(`pid ${pid}'s environment or command line holds a value of the shell's ALETHIO_* environment`);
  }
  const nArgs = cmdline(n);
  for (const flag of ["--unsafe-trust-peer-pid", "--probe-timeouts"]) if (nArgs.includes(flag)) fail(`serve has ${flag}`);
  if (!cmdline(w).includes("lan=127.0.0.1:0")) fail(`LAN is on before Pair a phone: ${cmdline(w)}`);

  process.kill(w, "SIGKILL");
  await until("workerd restarted", 30_000, () => healthy("workerd") && guarded(healthy("workerd").pid) !== w);
  facts.push("restart workerd ok");
  process.kill(n, "SIGKILL");
  await until("node restarted", 30_000, () => healthy("node") && guarded(healthy("node").pid) !== n && state().node.state === "connected");
  facts.push("restart node ok");

  const shellPid = state().pid;
  process.kill(shellPid, "SIGUSR2");
  const pairMs = await until("pair restart line in desktop.log", 30_000, () => readFileSync(join(data, "logs/desktop.log"), "utf8").match(/pair restart (\d+) ms/)?.[1]);
  const lan = state().lan;
  if (!lan.enabled || !lan.address || !cmdline(guarded(healthy("workerd").pid)).includes(`lan=${lan.address}:${state().port}`)) fail(`pairing did not open the LAN socket: ${JSON.stringify(lan)}`);
  facts.push(`pair restart ${pairMs} ms`);

  process.kill(shellPid, "SIGTERM");
  const quit = await Promise.race([shell.exited, sleep(30_000).then(() => null)]);
  if (!quit) fail("the shell did not exit within 30 s of SIGTERM");
  await sleep(500);
  const afterQuit = leftovers();
  if (afterQuit.length) fail(`quit left ${afterQuit.length} processes: ${afterQuit.join(" ")}`);
  facts.push(`quit leaves 0 processes`);

  shell = launch(env);
  await until("both sidecars healthy after relaunch", 60_000, () => healthy("workerd") && healthy("node") && state().pid === shell.pid);
  process.kill(shell.pid, "SIGKILL");
  await shell.exited;
  const crash = await until("no process left 10 s after the shell's SIGKILL", 10_000, () => leftovers().length === 0 || null).catch(() => null);
  if (!crash) fail(`crash left processes: ${leftovers().join(" ")}`);
  facts.push("crash leaves 0 processes");
  console.log(`OK smoke: ${facts.join(", ")}`);
}

const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";

/** The few W3C WebDriver calls the UI smoke needs, against tauri-driver. */
class WebDriver {
  constructor(base) {
    this.base = base;
  }
  async req(method, path, body) {
    const r = await fetch(`${this.base}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${j.value?.error ?? ""} ${j.value?.message ?? ""}`);
    return j.value;
  }
  s(path) {
    return `/session/${this.id}${path}`;
  }
  async start(application) {
    this.id = (await this.req("POST", "/session", { capabilities: { alwaysMatch: { "tauri:options": { application } } } })).sessionId;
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
  /** Switches to the window whose page satisfies `test(location.href)`. */
  async window(test) {
    for (const h of await this.req("GET", this.s("/window/handles"))) {
      await this.req("POST", this.s("/window"), { handle: h });
      if (test(await this.exec("return location.href"))) return h;
    }
    return null;
  }
}

/** Listening TCP sockets on `port` bound to anything but loopback, from /proc/net/tcp. */
function lanListeners(port) {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  return readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((f) => f[3] === "0A" && f[1]?.endsWith(`:${hex}`) && !f[1].startsWith("0100007F"));
}

async function uiMain() {
  await stageDev();
  const display = await startXvfb();
  const env = shellEnv(display);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const xdg = join(root, "xdg");
  mkdirSync(xdg, { recursive: true });
  chmodSync(xdg, 0o700);
  const keyring = `smoke-${randomBytes(6).toString("hex")}`;
  const inBus = 'printf %s "$SMOKE_KEYRING_PW" | gnome-keyring-daemon --unlock --components=secrets > /dev/null && unset SMOKE_KEYRING_PW && exec "$@"';
  const tdArgs = ["--port", String(port), "--native-port", String(port + 1), "--native-driver", "/usr/bin/WebKitWebDriver"];
  const td = spawn("dbus-run-session", ["--", "sh", "-c", inBus, "sh", tauriDriver, ...tdArgs], { env: { ...env, XDG_RUNTIME_DIR: xdg, SMOKE_KEYRING_PW: keyring }, stdio: ["ignore", "pipe", "pipe"] });
  spawned.push(td);
  const tdLog = join(root, "tauri-driver.log");
  td.stdout.on("data", (d) => appendFileSync(tdLog, d));
  td.stderr.on("data", (d) => appendFileSync(tdLog, d));
  const wd = new WebDriver(`http://127.0.0.1:${port}`);
  await until("tauri-driver listening", 15_000, () => fetch(`http://127.0.0.1:${port}/status`).then((r) => r.ok));
  await wd.start(shellBin);
  const facts = [];
  await until("workerd and node healthy", 60_000, () => dataDir() && healthy("workerd") && healthy("node"));
  const cpPort = state().port;
  const shellPid = state().pid;
  if (!readFileSync(`/proc/${shellPid}/environ`, "utf8").split("\0").some((e) => e.startsWith("DBUS_SESSION_BUS_ADDRESS="))) fail("the shell runs without the session bus");
  const setup = await until("the setup window", 30_000, () => wd.window((u) => u.startsWith("tauri://") || u.includes("tauri.localhost")));
  await until("two healthy sidecars in the setup window", 30_000, async () => (await wd.exec("return [...document.querySelectorAll('[data-testid=sidecar][data-state=healthy]')].length")) === 2);
  const credEl = await until("the credential block settles", 30_000, () => wd.exec("const e = document.querySelector('[data-testid=credential]'); return e && e.dataset.state !== 'checking' && { state: e.dataset.state, store: e.dataset.store ?? null, approvals: e.dataset.approvals ?? null, text: e.textContent }"));
  if (credEl.state !== "full" || credEl.store !== "secret_service") fail(`the setup window shows ${JSON.stringify(credEl)}`);
  const runCred = state().credential;
  if (runCred.t !== "full" || runCred.store !== "secret_service") fail(`state.json credential is ${JSON.stringify(runCred)}`);
  facts.push(`setup shows full control (${credEl.text.trim()})`);
  const chips = await until("harness chips in the setup window", 30_000, async () => {
    const c = await wd.exec("return [...document.querySelectorAll('[data-testid=harness]')].map(e => e.dataset.id + '=' + e.dataset.view)");
    return c.length && c;
  }).catch(async (e) => fail(`${e.message}; setup page: ${await wd.exec("return document.querySelector('main').innerText + ' | ' + document.getElementById('key-result').textContent")}`));
  facts.push(`setup shows sidecars and harnesses (${chips.join(",")})`);
  const loginRow = await until("the login row in the setup window", 30_000, () => wd.exec("const e = document.querySelector('[data-testid=login-openai]'); return e && { state: e.dataset.state, view: e.dataset.view }"));
  if (loginRow.view !== loginRow.state) fail(`the login row shows ${JSON.stringify(loginRow)}`);
  facts.push(`setup shows the login row (openai:${loginRow.state})`);

  const key = `sk-smoke-${randomBytes(16).toString("hex")}`;
  await wd.exec("const s = document.querySelector('[data-testid=key-provider]'); s.value = 'deepseek'; s.dispatchEvent(new Event('change'))");
  await wd.type(await wd.find("[data-testid=key-input]"), key);
  await wd.click(await wd.find("[data-testid=key-save]"));
  await until("key saved for deepseek", 15_000, () => wd.exec("return !!document.querySelector('[data-testid=key-saved][data-provider=deepseek]')"));
  const listed = execFileSync(join(res, "bin/alethio-node"), ["secrets", "list", "--data", join(dataDir(), "node")], { encoding: "utf8" });
  if (!listed.includes("SECRET provider/deepseek")) fail(`the node has no deepseek key: ${listed}`);
  facts.push("key saved for deepseek");
  if ((await wd.exec("return document.querySelector('[data-testid=key-input]').value")) !== "") fail("the key field still holds the key");
  facts.push("key field empty after save");
  for (const f of ["logs/desktop.log", "logs/node.log", "logs/workerd.log", "run/state.json"].map((f) => join(dataDir(), f)))
    if (existsSync(f) && readFileSync(f, "utf8").includes(key)) fail(`${f} holds the key`);

  if (lanListeners(cpPort).length) fail("a LAN socket is open before Pair a phone");
  facts.push("no LAN socket before Pair a phone");
  await wd.click(await wd.find("[data-testid=pair-phone]"));
  await until("phone code and QR", 30_000, () => wd.exec("return !!document.querySelector('[data-testid=phone-code]') && !!document.querySelector('[data-testid=phone-qr] svg')"));
  const shown = await wd.exec("return document.querySelector('[data-testid=phone-code]').textContent");
  if (!/^\d{4} \d{6} \d{6}$/.test(shown)) fail(`phone code shown as ${shown}`);
  await until("a LAN socket after Pair a phone", 10_000, () => lanListeners(cpPort).length > 0);
  facts.push("phone code and QR shown after it");
  if (readFileSync(join(dataDir(), "run/state.json"), "utf8").includes(shown.replaceAll(" ", "").slice(4))) fail("state.json holds the phone code");

  const mainUrl = await until("the main window at cp://localhost", 10_000, async () => (await wd.window((u) => u.startsWith("cp://localhost"))) && wd.exec("return location.href"));
  const me = await wd.execAsync("const done = arguments[arguments.length - 1]; fetch('/api/me').then(async (r) => done({ status: r.status, body: await r.json().catch(() => null) }), (e) => done({ error: String(e) }))");
  if (me.status !== 200 || me.body?.kind !== "desktop") fail(`the main window's GET /api/me answered ${JSON.stringify(me)}`);
  facts.push(`main window's /api/me is the desktop (${me.body.permissions.join(",")})`);
  const cookies = await wd.exec("return document.cookie");
  if (cookies) fail(`the main window can read cookies: ${cookies}`);
  const desktopRows = liveRows(join(dataDir(), "cp"), "desktop");
  const viewerRowsNow = liveRows(join(dataDir(), "cp"), "viewer");
  const workerdNow = guarded(await until("workerd healthy after the pairing restart", 30_000, () => healthy("workerd")?.pid));
  const listener = listenerFacts(shellPid, workerdNow, cpPort);
  if (desktopRows !== 1 || viewerRowsNow !== 0 || listener !== "held") fail(`desktop_rows=${desktopRows} viewer_rows=${viewerRowsNow} listener=${listener}`);
  const cmds = [
    ["desktop_status", {}],
    ["set_provider_key", { req: { provider: "deepseek", key: "x" } }],
    ["pair_phone", {}],
    ["reset_pairing", {}],
    ["set_lan", { on: true }],
    ["open_main", {}],
    ["claim_code", { req: { code: "0421-123456789012" } }],
    ["set_view_only", { on: true }],
    ["retry_credential", {}],
    ["set_login", { req: { provider: "openai", action: { kind: "check" } } }],
    ["logins_check", {}],
    ["chatgpt_sign_in", { req: { consent_background_use: false } }],
    ["chatgpt_cancel", {}],
    ["chatgpt_sign_out", { req: { forget_registration: false, without_revoking: false } }],
    ["stop_unsandboxed", {}],
    ["login_labels", {}],
    ["open_link", { req: { link: "manage" } }],
  ];
  const results = await wd.execAsync(
    "const done = arguments[arguments.length - 1]; const i = window.__TAURI_INTERNALS__; if (!i) return done(arguments[0].map(() => 'absent'));" +
      "Promise.all(arguments[0].map(([c, a]) => i.invoke(c, a).then(() => 'ok', (e) => 'refused: ' + e))).then(done);",
    [cmds],
  );
  const allowed = results.map((r, i) => [cmds[i][0], r]).filter(([, r]) => !(r === "absent" || r.startsWith("refused")));
  if (allowed.length) fail(`the main window invoked ${allowed.map(([c]) => c)}`);
  facts.push("main window invoke of each command refused");
  const handles = (await wd.req("GET", wd.s("/window/handles"))).length;
  await wd.exec("location.href = 'http://example.com/'");
  await sleep(1500);
  await wd.exec("window.open('https://example.com/')");
  await sleep(1000);
  const after = await wd.exec("return location.href");
  if (!after.startsWith("cp://localhost")) fail(`the main window navigated to ${after}`);
  if ((await wd.req("GET", wd.s("/window/handles"))).length !== handles) fail("window.open opened a window");
  facts.push("main window refuses navigation to http://example.com and new windows");
  void setup;
  const { pid } = state();
  const sidecarPids = state().sidecars.map((v) => v.pid).filter(Boolean);
  process.kill(pid, "SIGTERM");
  const gone = (p) => !existsSync(`/proc/${p}`) || readFileSync(`/proc/${p}/stat`, "utf8").split(") ")[1].startsWith("Z");
  await until("the shell and its sidecars exit after SIGTERM", 30_000, () => [pid, ...sidecarPids].every(gone));
  await wd.req("DELETE", `/session/${wd.id}`).catch(() => {});
  console.log(`OK ui: ${facts.join(", ")}`);
  console.log(`OK smoke dev credential=${runCred.t} store=${runCred.store} main=${new URL(mainUrl).protocol}//${new URL(mainUrl).host} desktop_rows=${desktopRows} viewer_rows=${viewerRowsNow} listener=${listener}`);
  console.log(`OK smoke dev logins=openai:${loginRow.state}`);
}

let code = 0;
try {
  await (ui ? uiMain() : main());
} catch (e) {
  code = 1;
  console.log(`FAIL smoke: ${e instanceof Fail ? e.message : e.stack}`);
  const log = join(root, "shell.log");
  if (existsSync(log)) console.log(`--- shell log (tail)\n${readFileSync(log, "utf8").split("\n").slice(-25).join("\n")}`);
  const d = dataDir();
  if (d) for (const f of ["desktop", "workerd", "node"]) if (existsSync(join(d, `logs/${f}.log`))) console.log(`--- ${f}.log (tail)\n${readFileSync(join(d, `logs/${f}.log`), "utf8").split("\n").slice(-12).join("\n")}`);
} finally {
  for (const p of spawned) if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
  for (const l of leftovers()) {
    try {
      process.kill(Number(l.split(":")[0]), "SIGKILL");
    } catch {}
  }
  if (!argv.includes("--keep")) rmSync(root, { recursive: true, force: true });
  else console.log(`kept ${root}`);
}
process.exit(code);
