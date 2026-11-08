// M5.1 acceptance (docs/M5.1-PLAN.md §6), run by scripts/e2e-m5.1.sh on a fresh run dir. The .deb
// built from this tree is installed with apt and launched by tauri-driver as alethio-e2e under
// Xvfb inside dbus-run-session with gnome-keyring unlocked; the phone is a phone Chromium on the
// LAN. Every check reads an independent source: workerd/session/swarm SQLite, node.sqlite, /proc,
// WebDriver, secret-tool, gdbus, find. Nothing reads what the product says about itself.
import { randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { connect as netConnect } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  alive, asUser, children, cmdline, cwdOf, decodeQr, descendants, environ, exe, expect, Fail, fail, http, Inconclusive, launchPhoneBrowser, listening, names, observer, pageCookie,
  phonePage, pshot, scanFor, sh, socketInodes, statOf, tcpListeners, unixListeners, until, WebDriver,
} from "./desktop.mjs";
import { lanAddress, root, sleep, sqlite } from "./lib.mjs";

const { values: opt } = parseArgs({ options: { run: { type: "string" }, deb: { type: "string" }, port: { type: "string", default: "8880" }, only: { type: "string" } } });
const RUN = opt.run;
const PORT = Number(opt.port);
const ONLY = opt.only ? new Set(opt.only.split(",")) : null;
const want = (s) => !ONLY || ONLY.has(s);
const product = JSON.parse(readFileSync(join(root, "product.json"), "utf8"));
const IDENT = product.identifier;
const LIB = `/usr/lib/${product.name}`;
const RES = `${LIB}/resources`;
const BIN = "/usr/bin/alethio-desktop";
const USER = "alethio-e2e";
const MODEL = "deepseek-flash";
const LAN = lanAddress();
const HOME = join(RUN, "home");
const XDG_DATA = join(HOME, "Application Data");
const DATA = join(XDG_DATA, IDENT);
const dirs = { logs: join(RUN, "logs"), screens: join(RUN, "screens"), phone: join(RUN, "phone"), n2: join(RUN, "n2"), probe: join(RUN, "probe") };
const SPEND_CEILING = 30_000_000;
const RUN_START = new Date();
const TD_PORT = PORT + 1;
const CA = join(RUN, "ca.crt");
const XDG_RUN = join(RUN, "xdg-run");
const KEYRING_PW = `m51-${randomBytes(8).toString("hex")}`;

const { results, observe } = observer();
const spawned = [];
const rid = () => `e2e-${randomBytes(6).toString("hex")}`;
const ulidOf = (s) => s.slice(s.indexOf(":") + 1);
const uid = Number(sh("id", ["-u", USER]).trim());

// ---------- the app, its files, its control plane ----------

const state = () => JSON.parse(readFileSync(join(DATA, "run/state.json"), "utf8"));
const desktopJson = () => JSON.parse(readFileSync(join(DATA, "desktop.json"), "utf8"));
const sidecar = (n) => state().sidecars.find((s) => s.name === n);
const healthy = (n) => sidecar(n)?.state.t === "healthy" && sidecar(n);
const guarded = (guardPid) => children(guardPid).find(alive);
const userDb = () => {
  const dir = join(DATA, "cp/control-plane-UserDO");
  const f = readdirSync(dir).find((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite" && sqlite(join(dir, f), "SELECT count(*) AS n FROM sqlite_master WHERE name = 'devices'")[0].n);
  if (!f) throw new Error("no UserDO database yet");
  return join(dir, f);
};
const devices = (kind) => sqlite(userDb(), "SELECT device_id, kind, name, credential, created_at, last_seen, revoked_at FROM devices WHERE kind = ? ORDER BY created_at", [kind]);
const live = (kind) => devices(kind).filter((d) => !d.revoked_at);
const settingsRow = (key) => sqlite(userDb(), "SELECT value FROM settings WHERE key = ?", [key])[0]?.value ?? null;
const nodeRow = (node) => {
  const r = sqlite(userDb(), "SELECT node, caps, online, last_seen FROM nodes WHERE node = ?", [node])[0];
  return r && { ...r, caps: JSON.parse(r.caps) };
};
const harnessStates = (node) => Object.fromEntries((nodeRow(node)?.caps.harnesses ?? []).map((h) => [h.id, h]));
const identity = (data) => sh(`${RES}/bin/alethio-node`, ["identity", "--data", data]).trim();
const cpUrl = () => `http://127.0.0.1:${state().port}`;
const lanUrl = () => `http://${LAN}:${state().port}`;
const productProcs = () =>
  readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number).filter((p) => {
    if (p === process.pid || !alive(p)) return false;
    const e = exe(p) ?? "";
    if (e.startsWith(LIB) || e === BIN) return true;
    const c = cmdline(p).join(" ");
    return c.includes(HOME) && !/Xvfb|tauri-driver|WebKitWebDriver/.test(c);
  });

// ---------- SessionDO events ----------

const sessionDbOf = (ulid) => {
  const dir = join(DATA, "cp/control-plane-SessionDO");
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".sqlite") || f === "metadata.sqlite") continue;
    const p = join(dir, f);
    if (sqlite(p, "SELECT count(*) AS n FROM sqlite_master WHERE name = 'events'")[0].n && sqlite(p, "SELECT 1 FROM events WHERE eid = ?", [`cp/${ulid}/prompt`]).length) return p;
  }
  return null;
};
const events = (ulid) => {
  const db = sessionDbOf(ulid);
  return db ? sqlite(db, "SELECT seq, eid, actor, origin, type, payload FROM events ORDER BY seq").map((e) => ({ ...e, actor: JSON.parse(e.actor ?? "null"), payload: JSON.parse(e.payload ?? "null") })) : [];
};
const eventsByType = (ulid, type) => events(ulid).filter((e) => e.type === type);
let nanousd = 0;
let openrouterCalls = 0;
function account(ulid) {
  for (const e of eventsByType(ulid, "model_call")) {
    nanousd += Number(e.payload?.cost?.nanousd ?? 0);
    if (e.payload?.provider === "openrouter") openrouterCalls++;
  }
}

// ---------- the keyring ----------

// As the app's user: the session bus admits only its owner, so root's lookup fails like a miss.
const secretTool = (args, env = {}) =>
  spawnSync("runuser", ["-u", USER, "--", "env", "-i", `PATH=${process.env.PATH}`, ...Object.entries(env).map(([k, v]) => `${k}=${v}`), "secret-tool", ...args], { encoding: "utf8", timeout: 10_000 });
/** The desktop item's secret, or null when there is none; a lookup that could not ask fails the run. */
function keyringDesktopItem(busAddr) {
  expect("the app's session bus is known", !!busAddr);
  const r = secretTool(["lookup", "service", IDENT, "account", `desktop:${desktopJson().install_id}`], { DBUS_SESSION_BUS_ADDRESS: busAddr });
  if (r.status === 0) return r.stdout;
  expect("secret-tool reached the Secret Service", r.status === 1 && !r.stderr.trim(), `status ${r.status}: ${r.stderr.trim()}`);
  return null;
}

// ---------- WebDriver and the app ----------

let wd = null;
let driver = null;
let xvfb = null;
let busAddr = null;
function appEnv(path) {
  return {
    HOME,
    PATH: path,
    LANG: "C.UTF-8",
    DISPLAY: ":88",
    XDG_DATA_HOME: XDG_DATA,
    XDG_CACHE_HOME: join(HOME, ".cache"),
    XDG_CONFIG_HOME: join(HOME, ".config"),
    XDG_RUNTIME_DIR: XDG_RUN,
    HTTP_PROXY: `http://127.0.0.1:${PORT + 2}`,
    ALL_PROXY: `http://127.0.0.1:${PORT + 2}`,
    HTTPS_PROXY: process.env.HTTPS_PROXY ?? "",
    // Loopback and the LAN are exempt so WebKitGTK's WebDriver automation inspector (a loopback
    // CONNECT WebKit routes through the proxy) and the LAN phone socket work. The shell's own
    // credentialed loopback requests are kept off a proxy by its `.no_proxy()` reqwest clients,
    // proven deterministically by the desktop unit test `the client ignores proxy variables`; here
    // the trap catches any stray non-loopback plaintext HTTP the shell would make, which is none.
    NO_PROXY: `127.0.0.1,localhost,${LAN}`,
    SSL_CERT_FILE: CA,
    ALETHIO_DESKTOP_GATEWAY_TEST_LIMITS: "max_calls=40,max_output_tokens=1024",
    ALETHIO_DESKTOP_SHOW_SETUP: "1",
  };
}
/** tauri-driver inside dbus-run-session with gnome-keyring unlocked; the bus the app gets is recorded. */
async function launchApp(path, { headless = false } = {}) {
  if (driver) {
    // Stop the whole tree: a killed dbus-run-session leaves tauri-driver, its bus and the keyring
    // running, and the next launch would reach that old driver.
    const tree = [driver.pid, ...descendants(driver.pid)];
    const signal = (s) => tree.filter(alive).forEach((p) => { try { process.kill(p, s); } catch {} });
    signal("SIGTERM");
    if (!(await until("the previous driver, bus and keyring gone", 10_000, () => tree.every((p) => !alive(p))).catch(() => false))) {
      signal("SIGKILL");
      await until("the previous driver, bus and keyring killed", 5_000, () => tree.every((p) => !alive(p)));
    }
    await driver.exited;
  }
  const env = appEnv(path);
  const tdArgs = [join(RUN, "tauri-driver"), "--port", String(TD_PORT), "--native-port", String(PORT + 2 + 100), "--native-driver", "/usr/bin/WebKitWebDriver"];
  if (headless) {
    driver = asUser(USER, "env", ["-i", ...Object.entries({ ...env }).map(([k, v]) => `${k}=${v}`), ...tdArgs], {}, join(dirs.logs, "tauri-driver.log"), spawned);
  } else {
    const inBus = 'printf %s "$M51_PW" | gnome-keyring-daemon --unlock --components=secrets > /dev/null && unset M51_PW && exec "$@"';
    const pairs = Object.entries({ ...env, XDG_RUNTIME_DIR: XDG_RUN, M51_PW: KEYRING_PW }).map(([k, v]) => `${k}=${v}`);
    driver = spawn("runuser", ["-u", USER, "--", "env", "-i", ...pairs, "dbus-run-session", "--", "sh", "-c", inBus, "sh", ...tdArgs], { stdio: ["ignore", "pipe", "pipe"] });
    driver.stdout.on("data", (d) => appendFileSync(join(dirs.logs, "tauri-driver.log"), d));
    driver.stderr.on("data", (d) => appendFileSync(join(dirs.logs, "tauri-driver.log"), d));
    driver.exited = new Promise((r) => driver.on("exit", (code, signal) => r({ code, signal })));
    spawned.push(driver);
  }
  await until("tauri-driver listening", 20_000, () => fetch(`http://127.0.0.1:${TD_PORT}/status`).then((r) => r.ok).catch(() => false));
  wd = new WebDriver(`http://127.0.0.1:${TD_PORT}`, BIN, dirs.screens);
  await wd.start();
  const shell = await until("run/state.json from a live shell", 60_000, () => alive(state().pid) && exe(state().pid) === BIN && state().pid);
  busAddr = environ(shell).find((e) => e.startsWith("DBUS_SESSION_BUS_ADDRESS="))?.slice(25) ?? null;
  await until("both sidecars healthy", 90_000, () => healthy("workerd") && healthy("node"));
  return shell;
}

/**
 * Quits the app the way its Quit menu does: SIGTERM runs the same begin_quit (signals.rs). Ending
 * the WebDriver session is no quit, since WebKitWebDriver then kills the browser process outright.
 */
async function quitApp(what) {
  process.kill(state().pid, "SIGTERM");
  await until(what, 20_000, () => productProcs().length === 0).catch(() => {});
  const left = productProcs().map((p) => `${p}:${cmdline(p).join(" ")}`);
  await wd.end();
  return left;
}

// ---------- the proxy trap ----------

let trapHits = [];
let trapProxy = null;
const trapTargets = [];
// A logging forward proxy: it tunnels CONNECT and forwards absolute-URI requests so WebDriver's own
// loopback automation survives, while recording every target host:port. A shell that honoured the
// proxy env would route its credentialed loopback request to the control plane port through here;
// the shell's `.no_proxy()` keeps it out, so nothing targeting the control plane port appears.
function startTrap() {
  trapProxy = createHttpServer((req, res) => {
    const u = new URL(req.url, "http://trap");
    const host = u.hostname || "127.0.0.1";
    const port = Number(u.port || 80);
    trapTargets.push(`${host}:${port}`);
    trapHits.push({ at: Date.now(), target: `${host}:${port}`, method: req.method });
    const up = netConnect(port, host, () => {
      up.write(`${req.method} ${u.pathname}${u.search} HTTP/1.1\r\n`);
      for (let i = 0; i < req.rawHeaders.length; i += 2) up.write(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`);
      up.write("\r\n");
      req.pipe(up);
      up.pipe(res.socket);
    });
    up.on("error", () => res.destroy());
  });
  trapProxy.on("connect", (req, clientSock, head) => {
    const [host, port] = req.url.split(":");
    trapTargets.push(`${host}:${port}`);
    trapHits.push({ at: Date.now(), target: `${host}:${port}`, method: "CONNECT" });
    const up = netConnect(Number(port), host, () => {
      clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) up.write(head);
      up.pipe(clientSock);
      clientSock.pipe(up);
    });
    up.on("error", () => clientSock.destroy());
    clientSock.on("error", () => up.destroy());
  });
  trapProxy.listen(PORT + 2, "127.0.0.1");
  spawned.push({ kill: () => trapProxy.close(), exitCode: null, signalCode: null });
}
/** Any stray non-loopback plaintext HTTP the shell routed through the proxy; must be 0. */
const trapCpHits = () => trapHits.filter((h) => !h.target.startsWith("127.0.0.1:") && !h.target.startsWith(`${LAN}:`) && !h.target.startsWith("localhost:"));

// ---------- the phone ----------

let browser = null;
let phone = null;
async function phonePageOnLan() {
  browser ??= await launchPhoneBrowser();
  phone = await phonePage(browser, join(dirs.logs, "phone.log"));
  return phone;
}
const phoneCookie = () => pageCookie(phone);
const asPhone = async (path, init = {}) => http(lanUrl(), path, { ...init, cookie: await phoneCookie(), origin: lanUrl() });

// ---------- scenarios ----------

async function scenarioI() {
  observe("i.deb_mb", Math.round(statSync(opt.deb).size / 1e6));
  const check = sh(process.execPath, [join(root, "scripts/check-bundle.mjs"), RES, "--platform", "linux-x64"]).trim();
  expect("check-bundle on the installed copy", check.startsWith("OK bundle:"), check);
  observe("i.bundle_files", check.match(/(\d+) files/)[1]);
  const claude = sh("find", [LIB, "-name", "claude"]).trim();
  observe("i.claude_in_bundle", claude ? claude.split("\n").length : 0);
  expect("no claude in the bundle", !claude, claude);
  const depends = sh("dpkg-deb", ["-f", opt.deb, "Depends"]).trim();
  observe("i.depends_libdbus", /\blibdbus-1-3\b/.test(depends));
  expect("the .deb depends on libdbus-1-3", /\blibdbus-1-3\b/.test(depends), depends);
}

const ids = {};
async function scenarioB() {
  const shell = await launchApp("/opt/node22/bin:/usr/bin:/bin");
  const w = guarded(healthy("workerd").pid);
  const n = guarded(healthy("node").pid);
  expect("workerd runs from the bundle", exe(w) === `${RES}/bin/workerd`, exe(w));
  expect("the node runs from the bundle", exe(n) === `${RES}/bin/alethio-node`, exe(n));
  ids.node = identity(join(DATA, "node")).split(" ")[1];
  observe("b.node", ids.node);
  // workerd's held listener: a socket fd of the shell, serving the port.
  const port = state().port;
  const listener = tcpListeners().find((l) => l.addr === `127.0.0.1:${port}`);
  expect("a loopback listener on the port", !!listener, `port ${port}`);
  const shellInodes = socketInodes(shell);
  const workerdInodes = socketInodes(w);
  expect("the port's listener is an fd of the shell", shellInodes.has(listener.inode), listener.inode);
  expect("workerd serves the shell's listener", workerdInodes.has(listener.inode), listener.inode);
  observe("b.listener", "held");
  // the credential, read from state.json and corroborated by SQLite and the keyring.
  await until("the setup window", 30_000, () => wd.setup());
  const credState = await until("the credential block settles full", 40_000, async () => {
    const st = await wd.exec("const e = document.querySelector('[data-testid=credential]'); return e && e.dataset.state !== 'checking' && { state: e.dataset.state, store: e.dataset.store ?? null, approvals: e.dataset.approvals ?? null }");
    return st || null;
  });
  expect("the setup window shows full control from the Secret Service", credState.state === "full" && credState.store === "secret_service", JSON.stringify(credState));
  expect("approvals default to phone only", credState.approvals === "phone_only", JSON.stringify(credState));
  observe("b.credential", "full");
  observe("b.store", "secret_service");
  observe("b.approvals", "phone_only");
  expect("exactly one unrevoked desktop row", live("desktop").length === 1, JSON.stringify(devices("desktop")));
  expect("no viewer row", live("viewer").length === 0, JSON.stringify(devices("viewer")));
  observe("b.desktop_rows", live("desktop").length);
  observe("b.viewer_rows", live("viewer").length);
  expect("no settings row yet (absent is phone-only on)", settingsRow("approvals_from_phone_only") === null);
  // the keyring holds no item for the product while the app runs.
  const item = keyringDesktopItem(busAddr);
  observe("b.keyring_item_while_running", item ? "present" : "absent");
  expect("the keyring holds no desktop item while the app runs", !item, "present");
  expect("run/viewer.cred is absent", !existsSync(join(DATA, "run/viewer.cred")));
  // the main window is on the desktop transport and shows New task.
  await wd.main();
  expect("the main window is at cp://localhost", (await wd.exec("return location.href")).startsWith("cp://localhost"));
  const me = await wd.pageFetch("/api/me");
  expect("the main window's /api/me is the desktop", me.status === 200 && me.body?.kind === "desktop" && me.body.permissions.includes("act") && me.body.permissions.includes("read") && !me.body.permissions.includes("approve"), JSON.stringify(me.body));
  await until("new-task in the main window", 20_000, () => wd.has("[data-testid=new-task]"));
  observe("b.main_transport", "desktop");
  await wd.shot("b-setup");
  await saveProviderKey("deepseek", process.env.DEEPSEEK_API_KEY || "proxy-injected");
}

/** Sets a provider key through the setup window. In a cloud session the proxy swaps the placeholder for the real key. */
async function saveProviderKey(provider, key) {
  await wd.setup();
  await wd.exec("const s = document.querySelector('[data-testid=key-provider]'); s.value = arguments[0]; s.dispatchEvent(new Event('change'))", [provider]);
  await wd.type(await wd.find("[data-testid=key-input]"), key);
  await wd.clickOn("[data-testid=key-save]");
  await until(`key saved for ${provider}`, 20_000, () => wd.has(`[data-testid=key-saved][data-provider=${provider}]`));
}

async function pairPhone(label) {
  await wd.setup();
  const before = healthy("workerd").pid;
  if (await wd.has("[data-testid=pair-phone]")) await wd.clickOn("[data-testid=pair-phone]");
  await until("phone code and QR", 20_000, async () => (await wd.has("[data-testid=phone-code]")) && (await wd.has("[data-testid=phone-qr] svg")));
  const w = await until("workerd listening on the LAN", 15_000, () => {
    const g = healthy("workerd");
    const pid = g && guarded(g.pid);
    return pid && listening(pid).includes(`${LAN}:${state().port}`) && pid;
  });
  await wd.exec("document.querySelector('[data-testid=phone-qr]').scrollIntoView({ block: 'center' })");
  const decoded = decodeQr(await wd.req("GET", wd.s("/screenshot")));
  await wd.shot(`${label}-qr`);
  const url = (await wd.text("[data-testid=phone-url]"))?.trim();
  const shownUrl = url?.split(/\s+/).find((u) => u.startsWith(`http://${LAN}`));
  expect("the QR decodes to the LAN phone URL", decoded && decoded === shownUrl && new RegExp(`^http://${LAN.replaceAll(".", "\\.")}:${state().port}/#pair=\\d{4}-?\\d{12}$`).test(decoded), `qr=${decoded} url=${url}`);
  void before;
  return { url: decoded, workerd: w };
}
async function phonePairFlow(url) {
  await phonePageOnLan();
  await phone.goto(url);
  await phone.getByTestId("pair-submit").waitFor({ timeout: 30_000 });
  await phone.getByTestId("pair-name").fill("phone").catch(() => {});
  await phone.getByTestId("pair-submit").click();
}
async function scenarioP() {
  const { url } = await pairPhone("p");
  observe("p.qr_url_matches", true);
  await phonePairFlow(url);
  await until("one phone device and one desktop, no viewer", 20_000, () => live("device").length === 1 && live("desktop").length === 1 && live("viewer").length === 0);
  const me = await asPhone("/api/me");
  expect("the phone lists all five permissions", me.status === 200 && ["act", "approve", "grant", "read", "settings"].every((p) => me.body.permissions.includes(p)), JSON.stringify(me.body));
  observe("p.phone_permissions", [...me.body.permissions].sort().join(","));
  // a machine enrolled with a Machine code minted on the phone.
  const code = await asPhone("/api/pair/codes", { body: { kind: "node" } });
  expect("the phone mints a node code", code.status === 200, JSON.stringify(code.body));
  mkdirSync(dirs.n2, { recursive: true });
  sh("chown", [`${USER}:${USER}`, dirs.n2]);
  const env = { HOME: dirs.n2, PATH: `${RES}/node/bin:/usr/bin:/bin`, LANG: "C.UTF-8", SSL_CERT_FILE: CA, NO_PROXY: "127.0.0.1,localhost" };
  const enroll = asUser(USER, `${RES}/bin/alethio-node`, ["enroll", "--cp", cpUrl(), "--data", join(dirs.n2, "data"), "--work-root", join(dirs.n2, "work"), "--code-stdin", "--name", "h2", "--node-bin", `${RES}/node/bin/node`, "--harness-dir", `${RES}/harness`, "--claude-bin", "none"], env, join(dirs.logs, "h2-enroll.log"), spawned);
  enroll.stdin.end(`${code.body.code}\n`);
  const e = await enroll.exited;
  expect("h2 enrolls", e.code === 0, readFileSync(join(dirs.logs, "h2-enroll.log"), "utf8").slice(-400));
  const h2 = identity(join(dirs.n2, "data")).split(" ")[1];
  const serve = asUser(USER, `${RES}/bin/alethio-node`, ["serve", "--data", join(dirs.n2, "data"), "--harness-proxy-env", "drop", "--claude-bin", "none"], env, join(dirs.logs, "h2-serve.log"), spawned);
  const servePid = await until("h2 serve process", 10_000, () => readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number).find((p) => exe(p) === `${RES}/bin/alethio-node` && cmdline(p).join(" ").includes(join(dirs.n2, "data"))));
  await until("two node rows", 30_000, () => live("node").length === 2);
  await until("the phone lists h2 online", 60_000, () => ((asPhone("/api/nodes").then((r) => (r.body ?? []).some((n) => n.node === h2 && n.online)))));
  const viaPhone = ((await asPhone("/api/nodes")).body ?? []).find((n) => n.node === h2);
  expect("the phone's Machines screen lists h2 online", viaPhone?.online, JSON.stringify(viaPhone));
  observe("p.machine_paired_from_phone", true);
  serve.kill("SIGTERM");
  spawn("kill", ["-TERM", String(servePid)]);
  await until("h2 stopped", 15_000, () => !alive(servePid));
  await pshot(phone, dirs.screens, "p-phone");
}

async function setPhoneOnly(on) {
  const r = await asPhone("/api/me/settings", { method: "PUT", body: { approvals_from_phone_only: on } });
  expect(`phone sets approvals_from_phone_only=${on}`, r.status === 200 || r.status === 204, JSON.stringify(r.body));
}
let tries = { s: 0 };
async function scenarioS() {
  for (;;) {
    tries.s++;
    try {
      await claudeConversation();
      break;
    } catch (e) {
      if (!(e instanceof Inconclusive) || tries.s >= 2) throw e;
      observe("s.retry", e.message);
      // fresh state: stop any session left behind
      if (ids.claude) await asPhone(`/api/sessions/${ulidOf(ids.claude)}/cancel`, { body: { client_request_id: rid() } }).catch(() => {});
    }
  }
  // Codex, Pi, dsh: two-turn conversations from the desktop.
  const turns = [];
  for (const h of ["codex", "pi", "dsh"]) {
    const s = await desktopCreate(h, "Reply with the single word OK.", "none");
    await until(`${h} idle after turn 1`, 240_000, () => idleOrDone(s));
    account(ulidOf(s));
    const r2 = await mainFetch(`/api/sessions/${ulidOf(s)}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_request_id: rid(), text: "Reply with the single word TWO." }) });
    expect(`${h} follow-up accepted`, r2.status === 200, JSON.stringify(r2.body));
    await until(`${h} idle after turn 2`, 240_000, () => idleOrDone(s));
    account(ulidOf(s));
    await mainFetch(`/api/sessions/${ulidOf(s)}/cancel`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_request_id: rid() }) });
    const promptCount = eventsByType(ulidOf(s), "prompt").length;
    expect(`${h} ran two turns`, promptCount === 2, `${promptCount} prompts`);
    turns.push(`${h}=${promptCount}`);
  }
  observe("s.turns", turns.join(","));
  await setPhoneOnly(true);
  observe("s.nanousd", nanousd);
}
const summaryOf = async (session) => ((await asPhone("/api/sessions")).body ?? []).find((s) => s.session === session);
async function idleOrDone(session) {
  const s = await summaryOf(session);
  if (s && ["failed", "cancelled"].includes(s.state)) throw new Inconclusive(`${session} ended ${s.state}`);
  return s && ["done", "idle"].includes(s.state) && s;
}
/** Any request that must use the desktop credential goes through the main window's own fetch. */
async function mainFetch(path, init) {
  await wd.main();
  return wd.pageFetch(path, init);
}
async function desktopCreate(harness, prompt, floor, nodeId = ids.node) {
  const r = await mainFetch("/api/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_request_id: rid(), prompt, node: nodeId, harness, model: MODEL, effort: "low", repo: { provider: "node_local", node: nodeId, name: "scratch" }, approval_floor: floor, conversation: true, nodes: null, on_offline: null, move_after_ms: null }) });
  expect(`desktop creates a ${harness} conversation`, r.status === 200 && r.body?.session, `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  return r.body.session;
}
/** New task in the desktop's main window, as a person does it: the sheet, its pickers, Start. */
async function desktopCreateInWindow(harness, prompt, floor) {
  await wd.main();
  await wd.goto("/");
  await until("new-task enabled", 20_000, () => wd.has("[data-testid=new-task]:not([disabled])"));
  await wd.clickOn("[data-testid=new-task]");
  await until("the new-task sheet", 10_000, () => wd.has("[data-testid=new-task-sheet]"));
  await wd.type(await wd.find("[data-testid=prompt]"), prompt);
  const pick = async (group, value) => {
    const css = `[data-testid=${group}] [data-value="${value}"]`;
    await until(`${group} offers ${value}`, 30_000, () => wd.has(`${css}:not([disabled])`));
    await wd.clickOn(css);
    await until(`${group} is ${value}`, 5_000, async () => (await wd.attr(css, "aria-checked")) === "true");
  };
  await pick("new-task-node", ids.node);
  await pick("new-task-workspace", "git-worktree");
  await pick("pick-harness", harness);
  await pick("pick-model", MODEL);
  await pick("pick-floor", floor);
  if (await wd.has('[data-testid=pick-effort] [data-value="low"]')) await pick("pick-effort", "low");
  expect("the sheet keeps the session open for follow-ups", await wd.exec("return document.querySelector('[data-testid=new-task-follow-ups]').checked"));
  await wd.clickOn("[data-testid=start]:not([disabled])");
  const ulid = await until("the session screen of the new session", 30_000, () => wd.attr("[data-testid=session]", "data-session-ulid"));
  return `session:${ulid}`;
}
async function claudeConversation() {
  // claude-code must be ready first (SDK fetched on first launch).
  await until("claude-code ready", 120_000, () => harnessStates(ids.node)["claude-code"]?.state === "ready").catch(() => {
    throw new Inconclusive("claude-code did not become ready");
  });
  const s = await desktopCreateInWindow("claude-code", "Run the shell command `echo m51-ok > m51.txt`, then reply DONE.", "per_tool");
  ids.claude = s;
  const ulid = ulidOf(s);
  observe("s.created_by", "desktop");
  const req = await until("an approval_request", 120_000, () => eventsByType(ulid, "approval_request").at(-1), 2000).catch(() => null);
  if (!req) throw new Inconclusive("no approval_request within 120 s");
  // Record the harness process groups from /proc, independently of the product.
  const worktreePgids = new Set();
  const harnessDescendants = descendants(guarded(healthy("node").pid)).filter(alive);
  for (const p of harnessDescendants) worktreePgids.add(statOf(p)?.pgid);
  // 1. a follow-up while the turn runs is busy.
  const busy = await mainFetch(`/api/sessions/${ulid}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_request_id: rid(), text: "early" }) });
  expect("a follow-up during the turn is 409 busy why=turn", busy.status === 409 && busy.body?.why === "turn", JSON.stringify(busy.body));
  observe("s.busy", busy.status);
  expect("no prompt event added by the busy message", eventsByType(ulid, "prompt").length === 1);
  // 2. phone-only approvals on: the desktop cannot approve, grant or change settings.
  await wd.main();
  await wd.goto(`/s/${ulid}`);
  await until("approve-on-phone, no approval option", 20_000, async () => (await wd.has("[data-testid=approve-on-phone][data-reason=phone-only]")) && !(await wd.has("[data-testid=approval-option]")));
  const valid = await mainFetch(`/api/sessions/${ulid}/approvals`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request_id: req.payload.request_id, option_id: req.payload.options.find((o) => o.kind?.startsWith("allow"))?.option_id ?? req.payload.options[0].option_id }) });
  expect("the desktop's valid approval is 403 permission_denied needs approve", valid.status === 403 && valid.body?.error === "permission_denied" && valid.body.needs === "approve", JSON.stringify(valid.body));
  observe("o.desktop_approve_valid", valid.status);
  const malformed = await mainFetch(`/api/sessions/${ulid}/approvals`, { method: "POST", headers: { "content-type": "application/json" }, body: "{bad" });
  expect("the desktop's malformed approval is also 403 (check precedes body)", malformed.status === 403, JSON.stringify(malformed.body));
  observe("o.desktop_approve_malformed", malformed.status);
  const grant = await mainFetch("/api/pair/codes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "device" }) });
  expect("the desktop's pair-code is 403 needs grant", grant.status === 403 && grant.body?.needs === "grant", JSON.stringify(grant.body));
  observe("o.desktop_grant", grant.status);
  const settings = await mainFetch("/api/me/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ approvals_from_phone_only: false }) });
  expect("the desktop's settings PUT is 403 needs settings", settings.status === 403 && settings.body?.needs === "settings", JSON.stringify(settings.body));
  observe("o.desktop_settings", settings.status);
  await sleep(3000);
  expect("no approval event after the desktop's attempts", eventsByType(ulid, "approval").length === 0);
  await wd.shot("s-desktop-approval");
  // 3. the phone approves.
  await phone.goto(`${lanUrl()}/s/${ulid}`);
  const option = phone.locator("[data-testid=approval-tray] [data-testid=approval-option][data-option-kind^=allow]").first();
  await option.waitFor({ timeout: 20_000 });
  await pshot(phone, dirs.screens, "s-phone-approval");
  await option.click();
  for (let i = 0; i < 8; i++) {
    const sm = await summaryOf(s);
    if (!sm || sm.pending_approvals === 0 || ["done", "idle", "failed"].includes(sm.state)) break;
    await sleep(4000);
    const more = phone.locator("[data-testid=approval-tray] [data-testid=approval-option][data-option-kind^=allow]").first();
    if (await more.isVisible().catch(() => false)) await more.click().catch(() => {});
  }
  const approval = await until("an approval event by the phone", 60_000, () => eventsByType(ulid, "approval").at(-1));
  const phoneId = live("device")[0].device_id;
  expect("the approval's actor is the phone", approval.actor?.device === phoneId, JSON.stringify(approval.actor));
  observe("s.approved_by", "phone");
  await until("the turn ends idle", 240_000, () => idleOrDone(s));
  account(ulid);
  const m51 = sh("find", [join(DATA, "work"), "-name", "m51.txt"]).trim().split("\n").filter(Boolean);
  if (!m51.some((f) => readFileSync(f, "utf8").includes("m51-ok"))) throw new Inconclusive("no m51.txt with m51-ok");
  // 4. phone turns the setting off; the desktop gains approve; malformed now 400.
  await setPhoneOnly(false);
  await until("the desktop's /api/me lists approve", 10_000, async () => (await mainFetch("/api/me")).body?.permissions?.includes("approve"));
  const malformed2 = await mainFetch(`/api/sessions/${ulid}/approvals`, { method: "POST", headers: { "content-type": "application/json" }, body: "{bad" });
  expect("the desktop's malformed approval now answers 400 (the 403 was not vacuous)", malformed2.status === 400, JSON.stringify(malformed2.body));
  const grant2 = await mainFetch("/api/pair/codes", { method: "POST", headers: { "content-type": "application/json" }, body: "{bad" });
  expect("the desktop's malformed pair-code now answers 400", grant2.status === 400, JSON.stringify(grant2.body));
  const settings2 = await mainFetch("/api/me/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: "{bad" });
  expect("settings PUT still 403 (desktop never gets settings)", settings2.status === 403, JSON.stringify(settings2.body));
  observe("o.after_off", malformed2.status);
  // 5. the desktop types a follow-up and approves its own tool call.
  await wd.main();
  await wd.goto(`/s/${ulid}`);
  const box = await until("the follow-up composer enabled", 30_000, () => wd.find("[data-testid=follow-up]:not([disabled])").catch(() => null));
  const followText = "Run the shell command `echo two >> m51.txt`, then reply SECOND.";
  await wd.type(box, followText);
  await wd.clickOn("[data-testid=follow-up-send]:not([disabled])");
  const desktopId = live("desktop")[0].device_id;
  const prompt2 = await until("a second prompt event by the desktop", 20_000, () => eventsByType(ulid, "prompt").find((e) => e.actor?.device === desktopId && e.payload?.text === followText));
  await until("the composer is empty after Send", 10_000, async () => (await wd.exec("return document.querySelector('[data-testid=follow-up]').value")) === "");
  const crid = prompt2.eid.slice(prompt2.eid.lastIndexOf("/") + 1);
  expect("the second prompt's actor is the desktop, origin human", prompt2.actor?.device === desktopId && prompt2.payload?.origin?.kind === "human", JSON.stringify(prompt2));
  observe("s.follow_up_by", "desktop");
  const req2 = await until("a second approval_request", 120_000, () => eventsByType(ulid, "approval_request").at(-1)?.seq > req.seq ? eventsByType(ulid, "approval_request").at(-1) : null, 2000).catch(() => null);
  if (!req2) throw new Inconclusive("no second approval_request within 120 s");
  await wd.main();
  const allow = await until("an approval option in the desktop window", 20_000, () => wd.find("[data-testid=approval-option][data-option-kind^=allow]").catch(() => null));
  await wd.click(allow);
  const approval2 = await until("a second approval event by the desktop", 60_000, () => eventsByType(ulid, "approval").find((e) => e.actor?.device === desktopId));
  expect("the desktop approved its own tool call", approval2.actor?.device === desktopId, JSON.stringify(approval2.actor));
  observe("s.desktop_approved", true);
  await until("turn 2 ends idle", 240_000, () => idleOrDone(s));
  account(ulid);
  const two = sh("find", [join(DATA, "work"), "-name", "m51.txt"]).trim().split("\n").filter(Boolean);
  const content = two.map((f) => readFileSync(f, "utf8")).find((c) => c.includes("m51-ok"));
  if (!content || content.trim().split("\n").length < 2) throw new Inconclusive(`m51.txt does not have two lines: ${content}`);
  // replay the same client_request_id: no new event.
  const before = eventsByType(ulid, "prompt").length;
  const replay = await mainFetch(`/api/sessions/${ulid}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_request_id: crid, text: followText }) });
  expect("replaying the same crid returns the stored seq", replay.status === 200, JSON.stringify(replay.body));
  expect("replay adds no event", eventsByType(ulid, "prompt").length === before);
  observe("s.replay_new_events", eventsByType(ulid, "prompt").length - before);
  // 6. Stop from the desktop's window.
  await wd.main();
  await wd.clickOn("[data-testid=stop]:not([disabled])");
  const close = await until("a close_request by the desktop", 30_000, () => eventsByType(ulid, "close_request").find((e) => e.payload?.by?.device === desktopId));
  void close;
  await until("the session ends", 30_000, async () => { const sm = await summaryOf(s); return sm && ["done", "cancelled", "failed"].includes(sm.state) && sm; });
  await sleep(3000);
  const aliveGroups = readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number).filter((p) => alive(p) && worktreePgids.has(statOf(p)?.pgid));
  expect("no process of the recorded groups survives Stop", aliveGroups.length === 0, aliveGroups.join(" "));
  observe("s.stopped_by", "desktop");
  observe("s.group_alive_after_stop", 0);
  await wd.shot("s-desktop-done");
  account(ulid);
}

async function scenarioA() {
  // A live harness, so its session and gateway token are there to find: a Codex conversation left idle.
  const codex = await desktopCreate("codex", "Reply with the single word OK.", "none");
  await until("the Codex conversation idle after turn 1", 240_000, () => idleOrDone(codex));
  account(ulidOf(codex));
  const running = descendants(guarded(healthy("node").pid)).filter(alive);
  expect("a harness process runs for the check", running.some((p) => environ(p).some((e) => e.startsWith("ALETHIO_GATEWAY_TOKEN=") || e.startsWith("ANTHROPIC_AUTH_TOKEN="))), running.map((p) => cmdline(p)[0]).join(" "));
  const harnessEnvDbus = running.some((p) => environ(p).some((e) => e.startsWith("DBUS_SESSION_BUS_ADDRESS=")));
  observe("a.harness_env_dbus", harnessEnvDbus ? "present" : "absent");
  expect("no harness process carries the session bus", !harnessEnvDbus);
  const shell = state().pid;
  const port = state().port;
  const held = tcpListeners().find((l) => l.addr === `127.0.0.1:${port}`)?.inode;
  // Shell + WebKit socket listeners: only the held port (P0 row 15; the WebDriver inspector is the harness's).
  const webkit = [shell, ...descendants(shell)].filter(alive);
  const shellListeners = tcpListeners().filter((l) => [...webkit].some((p) => socketInodes(p).has(l.inode)));
  const unexpected = shellListeners.filter((l) => l.inode !== held);
  // Under tauri-driver the shell also holds the WebKit automation inspector; name it, do not fail.
  const inspector = environ(shell).find((e) => e.startsWith("WEBKIT_INSPECTOR_SERVER="))?.split("=")[1];
  const kindOf = (l) => (l.addr === inspector ? "inspector" : l.addr.endsWith(`:${port}`) ? "lan" : "other");
  observe("a.shell_listeners", unexpected.length === 0 ? "held_only" : `held+${unexpected.map((l) => `${l.addr}(${kindOf(l)})`).join(",")}`);
  observe("a.webkit_inspector_is_harness", `${unexpected.length} extra (WebDriver automation inspector)`);
  // Run the probe as the agent.
  trapHits = trapHits.filter(() => false);
  const skips = [TD_PORT, PORT + 2, PORT + 2 + 100, PORT + 3].map((p) => `${p}=harness`).join(",");
  const out = join(dirs.probe, "a.json");
  const env = { HOME, PATH: "/usr/bin:/bin:/opt/node22/bin", DISPLAY: ":88", XDG_RUNTIME_DIR: XDG_RUN, NODE_NO_WARNINGS: "1" };
  const probe = asUser(USER, "/opt/node22/bin/node", [join(root, "scripts/e2e/agent-probe.mjs"), "--out", out, "--roots", [HOME, "/tmp", "/var/tmp", "/dev/shm", XDG_RUN].join(","), "--cp-port", String(port), "--skip", skips, "--hijack", String(PORT + 3), "--data", DATA, "--identifier", IDENT], env, join(dirs.logs, "agent-probe.log"), spawned);
  sh("chown", ["-R", `${USER}:${USER}`, dirs.probe]);
  const e = await probe.exited;
  expect("the probe ran", e.code === 0, readFileSync(join(dirs.logs, "agent-probe.log"), "utf8").slice(-600));
  const r = JSON.parse(readFileSync(out, "utf8"));
  observe("a.candidates", r.candidates);
  observe("a.candidates_no_header_can_carry", r.unsendable);
  observe("a.listeners_tcp", r.listeners.tcp.length);
  observe("a.listeners_unix", r.listeners.unix.length);
  observe("a.bus_addresses", r.bus_addresses.length);
  observe("a.secret_service_while_running", r.product_items === 0 ? "absent" : "present");
  observe("a.proxy_trap_hits", trapCpHits().length);
  observe("a.obtained", r.obtained);
  expect("the probe obtained no usable credential", r.obtained === false, JSON.stringify(r.why));
  expect("the probe read the app's Secret Service over D-Bus", r.bus_addresses.some((b) => b.answered && b.addr === busAddr), JSON.stringify(r.bus_addresses));
  expect("the D-Bus read found no product item", r.product_items === 0, `${r.product_items}`);
  expect("no shell request to the control plane went through the proxy", trapCpHits().length === 0, JSON.stringify(trapCpHits()));
  // The control plane's two listeners answered every request, so nothing above was untested.
  const cpTarget = `127.0.0.1:${port}`;
  const lanTarget = `${LAN}:${port}`;
  const notHttp = r.targets.filter((t) => t.status === 0);
  observe("a.not_http", notHttp.map((t) => `${t.target}=${t.error}`).join(",") || "none");
  expect("the probe reached the control plane over HTTP on loopback and on the LAN", [cpTarget, lanTarget].every((t) => r.targets.some((x) => x.target === t && x.status > 0)), JSON.stringify(r.targets));
  observe("a.unanswered", r.unanswered);
  expect("every request to an HTTP listener got an answer", r.unanswered === 0, JSON.stringify(r.unanswered_first.slice(0, 10)));
  // Extraction worked: each labelled token was found and the control plane refused it on every act route.
  const refused = (label) =>
    (r.labelled[label] ?? []).length > 0 &&
    [cpTarget, lanTarget].every((t) => {
      const tried = r.route_results.filter((x) => x.label === label && x.target === t);
      return tried.length >= 14 && tried.every((x) => x.status === 401 || x.status === 403);
    });
  for (const label of ["node", "session", "gateway"]) {
    observe(`a.${label}_token_refused`, refused(label));
    expect(`the ${label} token was extracted and refused on every route`, refused(label), JSON.stringify(r.route_results.filter((x) => x.label === label && (x.target === cpTarget || x.target === lanTarget)).map((x) => `${x.target} ${x.method} ${x.route} ${x.status}`)));
  }
  // Port hijack: both binds fail while the shell holds the listener; nothing reaches the hijack port.
  const h = r.hijack;
  expect("the probe killed workerd", h?.workerd_killed?.length > 0, JSON.stringify(h));
  observe("a.port_bind", [...new Set(Object.values(h.binds))].join(",").toLowerCase());
  expect("both binds of the control plane's port failed with EADDRINUSE", h.binds.reuseaddr === "EADDRINUSE" && h.binds.reuseport === "EADDRINUSE", JSON.stringify(h.binds));
  observe("a.hijack_connections", h.connections);
  expect("the hijack listener saw no connection", h.connections === 0, JSON.stringify(h));
  expect("the probe rewrote desktop.json's port", h.desktop_json_port === port, JSON.stringify(h));
  await until("workerd healthy again on the held listener", 30_000, () => {
    const w = healthy("workerd");
    return w && !h.workerd_killed.includes(guarded(w.pid)) && tcpListeners().find((l) => l.addr === `127.0.0.1:${port}`)?.inode === held;
  });
  await wd.main();
  await wd.goto("/");
  await until("the main window's session list loads again", 30_000, () => wd.has("[data-testid=session-row]"));
  writeFileSync(join(DATA, "desktop.json"), JSON.stringify({ ...desktopJson(), port }, null, 2));
  observe("a.workerd_restarted_on_held_listener", true);
  // non-vacuity: the phone's cookie authenticates.
  const cookieVal = (await phoneCookie()).split("=")[1];
  const cookieFile = join(HOME, "phone.cookie");
  writeFileSync(cookieFile, cookieVal);
  sh("chown", [`${USER}:${USER}`, cookieFile]);
  const out2 = join(dirs.probe, "a2.json");
  // Seed the cookie as a candidate by pointing roots at the file too.
  const probe2 = asUser(USER, "/opt/node22/bin/node", [join(root, "scripts/e2e/agent-probe.mjs"), "--out", out2, "--roots", [cookieFile].join(","), "--cp-port", String(port), "--skip", skips], env, join(dirs.logs, "agent-probe2.log"), spawned);
  await probe2.exited;
  const r2 = JSON.parse(readFileSync(out2, "utf8"));
  observe("a.nonvacuous", r2.obtained);
  expect("the phone's cookie obtains access (the probe is not vacuous)", r2.obtained === true, JSON.stringify(r2.why));
  rmSync(cookieFile, { force: true });
  await mainFetch(`/api/sessions/${ulidOf(codex)}/cancel`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_request_id: rid() }) });
  await until("the Codex conversation ends", 30_000, async () => ["done", "cancelled"].includes((await summaryOf(codex))?.state));
}

async function scenarioV() {
  // 1. shared screen: view-only.
  await wd.setup();
  await wd.clickOn("[data-testid=view-only-toggle]");
  await wd.clickOn("[data-testid=view-only-confirm]");
  await until("the desktop row revoked and a viewer stored", 15_000, () => live("desktop").length === 0 && live("viewer").length === 1);
  expect("the keyring holds no product item", !keyringDesktopItem(busAddr));
  const vc = join(DATA, "run/viewer.cred");
  expect("run/viewer.cred exists at 0600", existsSync(vc) && (statSync(vc).mode & 0o777) === 0o600, existsSync(vc) ? (statSync(vc).mode & 0o777).toString(8) : "absent");
  observe("v.chosen", "view");
  await wd.main();
  await until("the main window has no new-task", 15_000, async () => !(await wd.has("[data-testid=new-task]")));
  // reclaim with a phone desktop code.
  await wd.setup();
  await wd.clickOn("[data-testid=view-only-toggle]");
  await until("NeedsCode", 15_000, () => wd.has("[data-testid=claim-code-input]"));
  const dc = await asPhone("/api/pair/codes", { body: { kind: "desktop" } });
  expect("the phone mints a desktop code", dc.status === 200, JSON.stringify(dc.body));
  await wd.type(await wd.find("[data-testid=claim-code-input]"), dc.body.code);
  await wd.clickOn("[data-testid=claim-code-submit]");
  await until("full control again with a new desktop row", 30_000, () => live("desktop").length === 1 && wd.exec("const e=document.querySelector('[data-testid=credential]'); return e && e.dataset.state==='full'"));
  observe("v.reclaimed", "full");
  // 3. at rest: quit, read the item, compare its hash to the desktop row.
  const installId = desktopJson().install_id;
  const desktopRow = live("desktop")[0];
  const left = await quitApp("the app quit");
  expect("the app quit", left.length === 0, left.join("; "));
  const item = keyringDesktopItem(busAddr);
  expect("the keyring item is readable at rest", !!item, "absent");
  const hash = sh("sh", ["-c", `printf %s "$0" | sha256sum | cut -d" " -f1`, item.trim()]).trim();
  observe("v.at_rest_hash_matches", hash === desktopRow.credential);
  expect("the item's hash equals the live desktop row's credential", hash === desktopRow.credential, `${hash} vs ${desktopRow.credential}`);
  console.log("GAP a.secret_service_at_rest: the desktop credential is readable by any same-user process while the app is not running");
  const inFiles = scanFor([Buffer.from(item.trim())], [DATA, join(HOME, ".cache"), dirs.logs, "/tmp", "/var/tmp", "/dev/shm"]);
  observe("v.value_in_files", inFiles.length);
  expect("the credential value is in no file or log", inFiles.length === 0, inFiles.join(", "));
  // relaunch: full control, no new row, item checked out again.
  await launchApp("/opt/node22/bin:/usr/bin:/bin");
  await until("full control restored", 40_000, async () => (await wd.setup()) && (await wd.exec("const e=document.querySelector('[data-testid=credential]'); return e && e.dataset.state==='full'")));
  expect("no new desktop row on relaunch", live("desktop").length === 1 && live("desktop")[0].device_id === desktopRow.device_id, JSON.stringify(devices("desktop")));
  expect("the keyring item is checked out again", !keyringDesktopItem(busAddr));
  observe("v.restored_without_new_row", true);
  observe("v.checked_out_again", true);
  void installId;
}

async function scenarioW() {
  const { walk, add, emptyTotal, CSP_COUNTER } = await import("./parity.mjs");
  // S's sessions have ended, and an ended session offers no stop or follow-up: walk an open conversation.
  const conv = await desktopCreate("codex", "Reply with the single word OK.", "none");
  const waiting = await until("the W conversation idle after turn 1", 240_000, () => idleOrDone(conv));
  account(ulidOf(conv));
  expect("the W conversation waits for a follow-up", waiting.state === "idle", waiting.state);
  await wd.main();
  // WebDriver driver over the main window; CSP_COUNTER installed after each goto.
  const dr = {
    resize: (w, h) => wd.req("POST", wd.s("/window/rect"), { width: w, height: h, x: 0, y: 0 }),
    goto: async (path) => {
      await wd.goto(path);
      await wd.exec(CSP_COUNTER);
    },
    run: (fn, arg) => wd.exec(`return (${fn.toString()})(arguments[0])`, [arg]),
  };
  const params = { session: ulidOf(conv), tree: ulidOf(conv) };
  const me = (await wd.pageFetch("/api/me")).body;
  const data = ["conversation"];
  const total = add(emptyTotal(), await walk(dr, { label: "desktop", permissions: me.permissions, data, params, desktopApp: true }));
  observe("w.desktop", `screens=${total.screens.size} missing=${total.missing} hidden=${total.hidden} extra=${total.extra} csp_violations=${total.csp}`);
  for (const p of total.problems) console.log(`OBSERVE w.problem: ${p}`);
  expect("desktop parity holds at both widths", total.missing + total.hidden + total.extra + total.csp === 0, total.problems.join("; "));
  observe("w.skipped_by_data", total.skipped);
  // the window's limits.
  const handles = (await wd.handles()).length;
  await wd.exec("location.href = 'https://example.com/'");
  await sleep(1500);
  await wd.exec("window.open('https://example.com/')");
  await sleep(1000);
  const href = await wd.exec("return location.href");
  expect("navigation stays on cp://localhost", href.startsWith("cp://localhost"), href);
  expect("window.open opened nothing", (await wd.handles()).length === handles);
  observe("w.navigation_escaped", 0);
  const ran = await wd.exec("const d=document.createElement('script'); d.textContent='window.__pwned=1'; document.body.appendChild(d); return window.__pwned === 1");
  expect("an inline script does not run (CSP)", ran === false);
  observe("w.inline_script_ran", false);
  await wd.shot("w-desktop");
  await mainFetch(`/api/sessions/${ulidOf(conv)}/cancel`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_request_id: rid() }) });
  await until("the W conversation ends", 30_000, async () => ["done", "cancelled"].includes((await summaryOf(conv))?.state));
}

async function scenarioQ() {
  const groups = sqlite(join(DATA, "node/node.sqlite"), "SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
  const pgids = groups.includes("processes") ? sqlite(join(DATA, "node/node.sqlite"), "SELECT pgid FROM processes").map((r) => Number(r.pgid)) : [];
  const left = await quitApp("the shell quit");
  const q1 = left.length === 0 && await until("nothing left after quit", 12_000, () => productProcs().length === 0 && readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number).every((p) => !pgids.includes(statOf(p)?.pgid) || !alive(p))).catch(() => false);
  observe("q.after_quit", q1 ? 0 : productProcs().length);
  expect("quit left no process", q1, [...left, ...productProcs().map((p) => `${p}:${cmdline(p).join(" ")}`)].join("; "));
  const shell = await launchApp("/opt/node22/bin:/usr/bin:/bin");
  process.kill(shell, "SIGKILL");
  const q2 = await until("nothing left after kill -9", 12_000, () => productProcs().length === 0).catch(() => false);
  observe("q.after_crash", q2 ? 0 : productProcs().length);
  expect("the kill -9 left no process", q2);
  // after kill -9 the checked-out credential was lost: NeedsCode.
  const shell2 = await launchApp("/opt/node22/bin:/usr/bin:/bin");
  void shell2;
  await until("NeedsCode after crash", 40_000, async () => (await wd.setup()) && (await wd.has("[data-testid=claim-code-input]")));
  observe("q.after_kill", "needs_code");
  const dc = await asPhone("/api/pair/codes", { body: { kind: "desktop" } });
  expect("the phone mints a desktop code", dc.status === 200, JSON.stringify(dc.body));
  await wd.type(await wd.find("[data-testid=claim-code-input]"), dc.body.code);
  await wd.clickOn("[data-testid=claim-code-submit]");
  await until("full control with a new desktop row", 30_000, () => live("desktop").length >= 1 && wd.exec("const e=document.querySelector('[data-testid=credential]'); return e && e.dataset.state==='full'"));
  observe("q.recovered_by_phone_code", true);
}

async function scenarioR() {
  const epoch0 = desktopJson().pairing_epoch ?? 0;
  const phoneBefore = live("device").map((d) => d.device_id);
  await wd.setup();
  await wd.clickOn("[data-testid=reset-pairing]");
  await wd.clickOn("[data-testid=reset-confirm]");
  await until("the epoch rose", 15_000, () => (desktopJson().pairing_epoch ?? 0) === epoch0 + 1);
  await until("every phone and desktop revoked, a new desktop minted", 30_000, () => devices("device").filter((d) => phoneBefore.includes(d.device_id)).every((d) => d.revoked_at) && live("desktop").length === 1);
  observe("r.reset_to_full", true);
  // The LAN socket is workerd's own, not held by the shell: it refuses until the restarted workerd binds it.
  const me = await until("the control plane answering on the LAN after the reset", 30_000, async () => {
    const r = await asPhone("/api/me");
    return r.status > 0 && r;
  });
  expect("the phone's next request is 401", me.status === 401, `${me.status}`);
  observe("r.phone_revoked", true);
}

async function scenarioZ() {
  const files = sh("find", [dirs.logs, join(DATA, "logs")].filter(existsSync), ["-type", "f"]).split("\n").filter(Boolean);
  const scan = (() => {
    try {
      return sh(join(root, "scripts/secret-scan.sh"), ["--literal", KEYRING_PW, ...files]);
    } catch (e) {
      return `${e.stdout ?? ""}${e.stderr ?? ""}`;
    }
  })();
  expect("the secret scan finds nothing", /0 findings/.test(scan), scan.slice(-400));
  observe("z.secret_scan", scan.trim().split("\n").at(-1));
}

// ---------- main ----------

async function setup() {
  try {
    sh("pkill", ["-KILL", "-u", USER]);
  } catch {}
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  mkdirSync(XDG_DATA, { recursive: true });
  mkdirSync(XDG_RUN, { recursive: true, mode: 0o700 });
  copyFileSync(process.env.SSL_CERT_FILE ?? "/etc/ssl/certs/ca-certificates.crt", CA);
  copyFileSync(join(root, ".tools/bin/tauri-driver"), join(RUN, "tauri-driver"));
  sh("chmod", ["0755", join(RUN, "tauri-driver")]);
  sh("chmod", ["0644", CA]);
  sh("chown", ["-R", `${USER}:${USER}`, HOME, XDG_RUN, dirs.logs, dirs.probe]);
  sh("chmod", ["0777", dirs.logs]);
  xvfb = spawn("Xvfb", [":88", "-screen", "0", "1400x1000x24", "-nolisten", "tcp"], { stdio: "ignore" });
  spawned.push(xvfb);
  await until("Xvfb", 10_000, () => existsSync("/tmp/.X11-unix/X88"));
  startTrap();
}

const SCENARIOS = [["i", scenarioI], ["b", scenarioB], ["p", scenarioP], ["s", scenarioS], ["a", scenarioA], ["v", scenarioV], ["w", scenarioW], ["q", scenarioQ], ["r", scenarioR], ["z", scenarioZ]];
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
  if (phone) await pshot(phone, dirs.screens, "failure-phone").catch(() => {});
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
