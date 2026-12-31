// M5.1 acceptance (docs/M5.1-PLAN.md §6), run by scripts/e2e-m5.1.sh on a fresh run dir. The .deb
// built from this tree is installed with apt and launched by tauri-driver as alethio-e2e under
// Xvfb inside dbus-run-session with gnome-keyring unlocked (and once with no session bus); the
// phone is a phone Chromium on the LAN. Every check reads an independent source: workerd/session
// SQLite, node.sqlite, /proc, WebDriver, secret-tool, gdbus, find. Nothing reads what the product
// says about itself.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { connect as netConnect } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  alive, BIN, cmdline, cwdOf, decodeQr, descendants, desktopApp, environ, envValue, exe, expect, fail, http, IDENT, Inconclusive, launchPhoneBrowser, LIB, listening, names, observer, ownerOf, pageCookie,
  phonePage, pids, proc, pshot, RES, runScenarios, scanFor, sh, fdsOf, socketInodes, statOf, tcpListeners, tcpSockets, unixListeners, until, USER,
} from "./desktop.mjs";
import { lanAddress, root, sleep, sqlite } from "./lib.mjs";

const { values: opt } = parseArgs({ options: { run: { type: "string" }, deb: { type: "string" }, port: { type: "string", default: "8880" }, only: { type: "string" } } });
const RUN = opt.run;
const PORT = Number(opt.port);
const ONLY = opt.only ? new Set(opt.only.split(",")) : null;
const want = (s) => !ONLY || ONLY.has(s);
const MODEL = "deepseek-flash";
const LAN = lanAddress();
const SPEND_CEILING = 30_000_000;
const RUN_START = new Date();
const TRAP_PORT = PORT + 2;
const NATIVE_PORT = PORT + 102;
const HIJACK_PORT = PORT + 3;
const KEYRING_PW = `m51-${randomBytes(8).toString("hex")}`;
const TRAP = `http://127.0.0.1:${TRAP_PORT}`;
const PATH = "/opt/node22/bin:/usr/bin:/bin";
/** P0 row 9's detail, the text the headless setup window must show (docs/M5.1-P0.md). */
const NO_BUS_DETAIL = /\| 9 \| `PROBE_M51 no_bus=0 detail=([^`]+)`/.exec(readFileSync(join(root, "docs/M5.1-P0.md"), "utf8"))?.[1];

// The app's environment (§6): HTTP_PROXY and ALL_PROXY at the trap, the real HTTPS_PROXY, and an
// empty NO_PROXY, so only the product's own rules keep loopback away from the proxy: the shell's
// `.no_proxy()`, the node's loopback exemption and the webviews' NoProxy.
const app = desktopApp({
  run: RUN,
  port: PORT,
  display: ":88",
  screen: "1400x1000x24",
  nativePort: NATIVE_PORT,
  lan: LAN,
  env: { HTTP_PROXY: TRAP, ALL_PROXY: TRAP, HTTPS_PROXY: process.env.HTTPS_PROXY ?? "", NO_PROXY: "", ALETHIO_DESKTOP_GATEWAY_TEST_LIMITS: "max_calls=40,max_output_tokens=1024" },
});
const { wd, dirs, DATA, HOME, XDG_RUN, CA, state, desktopJson, healthy, guarded, userDb, devices, live, harnessStates, identity, cpUrl, lanUrl, productProcs } = app;

const obs = observer();
const { observe } = obs;
const rid = () => `e2e-${randomBytes(6).toString("hex")}`;
const ulidOf = (s) => s.slice(s.indexOf(":") + 1);
const sha256 = (v) => createHash("sha256").update(v).digest("hex");
const settingsRow = (key) => sqlite(userDb(), "SELECT value FROM settings WHERE key = ?", [key])[0]?.value ?? null;
const json = { "content-type": "application/json" };
const ids = {};
/** Secret values the final scan looks for as literals; never printed. */
const literals = { keyringValue: null, phoneCookie: null };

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
const accounted = new Set();
function account(ulid) {
  for (const e of eventsByType(ulid, "model_call")) {
    if (accounted.has(e.seq + ulid)) continue;
    accounted.add(e.seq + ulid);
    nanousd += Number(e.payload?.cost?.nanousd ?? 0);
    if (e.payload?.provider === "openrouter") openrouterCalls++;
  }
}
/** Model calls per turn: the calls between one prompt event and the next. */
function callsPerTurn(ulid) {
  const evs = events(ulid);
  const turns = [];
  for (const e of evs) {
    if (e.type === "prompt") turns.push([]);
    else if (e.type === "model_call" && turns.length) turns.at(-1).push(e.payload.outcome);
  }
  return turns;
}

// ---------- the keyring, read as the app's user (the session bus admits only its owner) ----------

const asAppUser = (cmd, args, env = {}) =>
  spawnSync("runuser", ["-u", USER, "--", "env", "-i", `PATH=${process.env.PATH}`, ...Object.entries(env).map(([k, v]) => `${k}=${v}`), cmd, ...args], { encoding: "utf8", timeout: 10_000 });
const desktopAttrs = () => ["service", IDENT, "account", `desktop:${desktopJson().install_id}`];
/** The desktop item's secret by `secret-tool lookup`, or null when there is none; a lookup that could not ask fails the run. */
function lookupDesktopItem(busAddr) {
  expect("the keyring's session bus is known", !!busAddr);
  const r = asAppUser("secret-tool", ["lookup", ...desktopAttrs()], { DBUS_SESSION_BUS_ADDRESS: busAddr });
  if (r.status === 0) return r.stdout;
  expect("secret-tool reached the Secret Service", r.status === 1 && !r.stderr.trim(), `status ${r.status}: ${r.stderr.trim()}`);
  return null;
}
const objectPaths = (out) => [...(out ?? "").matchAll(/objectpath '([^']+)'|'(\/org\/freedesktop\/secrets\/[^']+)'/g)].map((m) => m[1] ?? m[2]);
/** Every item in every collection with its attributes, by `gdbus` enumeration; the product's are those whose attributes name the identifier. */
function productItems(busAddr) {
  const get = (path, iface, prop) => {
    const r = asAppUser("gdbus", ["call", "--address", busAddr, "--dest", "org.freedesktop.secrets", "--object-path", path, "--method", "org.freedesktop.DBus.Properties.Get", iface, prop]);
    expect(`gdbus read ${iface}.${prop}`, r.status === 0, r.stderr.trim());
    return r.stdout;
  };
  const cols = objectPaths(get("/org/freedesktop/secrets", "org.freedesktop.Secret.Service", "Collections"));
  expect("the Secret Service lists a collection", cols.length > 0);
  const out = [];
  for (const col of cols) {
    for (const item of objectPaths(get(col, "org.freedesktop.Secret.Collection", "Items")).filter((p) => p !== col)) {
      const attrs = Object.fromEntries([...get(item, "org.freedesktop.Secret.Item", "Attributes").matchAll(/'([^']*)': '([^']*)'/g)].map((m) => [m[1], m[2]]));
      if (Object.values(attrs).some((v) => v.includes(IDENT))) out.push({ item, attrs });
    }
  }
  return out;
}

// ---------- the proxy trap ----------

const trapHits = [];
/**
 * A logging forward proxy on +2. It records every connection with the process that opened it
 * (its socket's inode in /proc/net/tcp, matched to a pid's fds), tunnels CONNECT and forwards
 * absolute-URI requests so the harness's own WebDriver traffic still works.
 */
function startTrap() {
  const trap = createHttpServer((req, res) => {
    const u = new URL(req.url, "http://trap");
    const host = u.hostname || "127.0.0.1";
    const port = Number(u.port || 80);
    req.socket.hit.targets.push(`${req.method} ${host}:${port}`);
    const up = netConnect(port, host, () => {
      up.write(`${req.method} ${u.pathname}${u.search} HTTP/1.1\r\n`);
      for (let i = 0; i < req.rawHeaders.length; i += 2) up.write(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`);
      up.write("\r\n");
      req.pipe(up);
      up.pipe(res.socket);
    });
    up.on("error", () => res.destroy());
  });
  trap.on("connection", (sock) => {
    const from = tcpSockets(null).find((s) => s.addr.endsWith(`:${sock.remotePort}`) && s.remote.endsWith(`:${TRAP_PORT}`));
    const pid = from && ownerOf(from.inode);
    // WEBKIT_INSPECTOR_SERVER is set only under tauri-driver, for WebDriver's automation inspector.
    const inspector = pid ? envValue(pid, "WEBKIT_INSPECTOR_SERVER") : null;
    sock.hit = { at: Date.now(), pid, comm: pid ? (proc(pid, "comm") ?? "").trim() : null, exe: pid ? exe(pid) : null, inspector, targets: [] };
    Object.defineProperty(sock.hit, "bytes", { get: () => sock.bytesRead, enumerable: true });
    trapHits.push(sock.hit);
    sock.on("close", () => appendFileSync(join(dirs.logs, "trap.log"), `${JSON.stringify(sock.hit)}\n`));
  });
  trap.on("connect", (req, clientSock, head) => {
    const [host, port] = req.url.split(":");
    clientSock.hit?.targets.push(`CONNECT ${host}:${port}`);
    // A refused upstream is retried: WebKitWebDriver dials the app's inspector before it listens,
    // and retries a refused connect but not a proxy that hangs up.
    const end = Date.now() + 30_000;
    const dial = () => {
      const up = netConnect(Number(port), host, () => {
        clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) up.write(head);
        up.pipe(clientSock);
        clientSock.pipe(up);
      });
      up.on("error", (e) => (e.code === "ECONNREFUSED" && Date.now() < end && !clientSock.destroyed ? setTimeout(dial, 100) : clientSock.destroy()));
      clientSock.on("error", () => up.destroy());
    };
    dial();
  });
  trap.listen(TRAP_PORT, "127.0.0.1");
  app.spawned.push({ kill: () => trap.close(), exitCode: null, signalCode: null });
}
/**
 * The automation inspector is the test harness's own traffic (P0 row 15): WebKitWebDriver dialling
 * it, and the app's WebKit processes reaching the inspector address their own environment names.
 */
const harnessHit = (h) => h.comm === "WebKitWebDriver" || h.comm === "tauri-driver" || (!!h.inspector && h.targets.length > 0 && h.targets.every((t) => t === `CONNECT ${h.inspector}`));
/**
 * Off the cloud there is no real HTTPS_PROXY, so ALL_PROXY makes the trap the HTTPS proxy too: a
 * TLS tunnel to a public host's 443 (the npm registry, DeepSeek) carries no plaintext and is that
 * role, not a leak. Anything else, a loopback or LAN target above all, is.
 */
const httpsTunnel = (h) => !process.env.HTTPS_PROXY && h.targets.length > 0 && h.targets.every((t) => /^CONNECT [^:]+:443$/.test(t) && !/^CONNECT (127\.|localhost:|\[|10\.|192\.168\.|172\.)/.test(t) && !t.startsWith(`CONNECT ${LAN}:`));
const productHits = () => trapHits.filter((h) => !harnessHit(h) && !httpsTunnel(h));
const describeHits = (hs) => hs.map((h) => `${h.comm ?? "?"}(${h.pid ?? "?"})->${h.targets.join("|") || "no request"}`).join(", ");
function observeTrap(key) {
  const harness = trapHits.filter(harnessHit);
  observe(`${key}.trap_harness_hits`, `${harness.length} (WebKitWebDriver to the automation inspector)`);
  observe(`${key}.trap_https_tunnels`, `${trapHits.filter(httpsTunnel).length} (${[...new Set(trapHits.filter(httpsTunnel).flatMap((h) => h.targets))].join(",") || "none"})`);
  observe(`${key}.trap_connections_without_a_byte`, trapHits.filter((h) => !harnessHit(h) && h.bytes === 0).length);
  observe(`${key}.proxy_trap_hits`, productHits().length);
  expect("the trap logged no connection but the harness's", productHits().length === 0, describeHits(productHits()));
}

// ---------- the phone ----------

let browser = null;
let phone = null;
const phoneCookie = () => pageCookie(phone);
const asPhone = async (path, init = {}) => http(lanUrl(), path, { ...init, cookie: await phoneCookie(), origin: lanUrl() });
/** Settings, Pair another device, the kind's chip, Pairing code: the code the phone shows. */
async function phoneMint(kind) {
  await phone.goto(`${lanUrl()}/settings`);
  await phone.locator(`[data-testid=pair-kind] [data-value=${kind}]`).click({ timeout: 20_000 });
  await phone.getByTestId("mint-pair-link").click();
  const shown = phone.locator(`[data-testid=pair-kind-code][data-kind=${kind}]`);
  await shown.waitFor({ timeout: 15_000 });
  const code = (await shown.textContent()).replace(/\s+/g, "");
  expect(`the phone's Settings shows a ${kind} code`, /^\d{4}-?\d{12}$/.test(code), code.replace(/\d/g, "9"));
  return code;
}
/** The phone's Settings checkbox `approvals-phone-only`; UserDO's settings row confirms it. */
async function phoneSetPhoneOnly(on) {
  await phone.goto(`${lanUrl()}/settings`);
  const box = phone.getByTestId("approvals-phone-only");
  await box.waitFor({ timeout: 20_000 });
  await box.setChecked(on);
  await until(`UserDO approvals_from_phone_only=${on}`, 5_000, () => settingsRow("approvals_from_phone_only") === String(on));
}

// ---------- the desktop's windows ----------

/** Any request that must use the desktop credential goes through the main window's own fetch. */
async function mainFetch(path, init) {
  await wd.main();
  return wd.pageFetch(path, init);
}
const post = (path, body) => mainFetch(path, { method: "POST", headers: json, body: typeof body === "string" ? body : JSON.stringify(body) });
const credentialBlock = () => wd.exec("const e = document.querySelector('[data-testid=credential]'); return e && { state: e.dataset.state, reason: e.dataset.reason ?? null, store: e.dataset.store ?? null, approvals: e.dataset.approvals ?? null, text: e.textContent }");
/** The setup window's credential block once it leaves `checking`, matching `want`. */
async function settledCredential(what, wantState, ms = 40_000) {
  return until(what, ms, async () => {
    await wd.setup("access");
    const c = await credentialBlock();
    return c && c.state === wantState && c;
  });
}
/** The main window rendered for this credential: its session list root, and whether it offers New task. */
async function mainScreen() {
  await wd.main();
  await wd.goto("/");
  await until("the main window's session list", 30_000, () => wd.has("[data-testid=sessions]"));
  await sleep(1500);
  return { newTask: await wd.has("[data-testid=new-task]"), transport: await wd.exec("return document.documentElement.dataset.transport ?? null") };
}
/** Types a phone-minted desktop code into the setup window's claim field. */
async function claimDesktopCode(code) {
  await wd.setup("access");
  await wd.type(await wd.find("[data-testid=claim-code-input]"), code);
  await wd.clickOn("[data-testid=claim-code-submit]");
}
/** Quits with Q's checks: nothing of the product, nor of a recorded harness group, is left. */
async function quitClean(what) {
  const pgids = sqlite(join(DATA, "node/node.sqlite"), "SELECT name FROM sqlite_master WHERE type='table' AND name='processes'").length ? sqlite(join(DATA, "node/node.sqlite"), "SELECT pgid FROM processes").map((r) => Number(r.pgid)) : [];
  const left = await app.quit();
  const groups = pids().filter((p) => alive(p) && pgids.includes(statOf(p)?.pgid)).map((p) => `${p}:${cmdline(p).join(" ")}`);
  expect(`${what} left no process`, left.length === 0 && groups.length === 0, [...left, ...groups].join("; "));
}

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
  const missing = sh("ldd", [BIN]).split("\n").filter((l) => /not found/.test(l)).map((l) => l.trim());
  observe("i.ldd_missing", missing.length);
  expect("ldd of the installed shell finds every library", missing.length === 0, missing.join(", "));
}

async function scenarioB() {
  const shell = await app.launch(PATH, { keyring: KEYRING_PW });
  expect("the shell runs on the session's bus", envValue(shell, "DBUS_SESSION_BUS_ADDRESS") === app.busAddr, `${envValue(shell, "DBUS_SESSION_BUS_ADDRESS")} vs ${app.busAddr}`);
  const w = guarded(healthy("workerd").pid);
  const n = guarded(healthy("node").pid);
  expect("workerd runs from the bundle", exe(w) === `${RES}/bin/workerd`, exe(w));
  expect("the node runs from the bundle", exe(n) === `${RES}/bin/alethio-node` && cmdline(n)[1] === "serve", `${exe(n)} ${cmdline(n)[1]}`);
  for (const [name, pid] of [["workerd", w], ["node", n]]) {
    const g = statOf(pid).ppid;
    expect(`${name}'s parent is a guard whose parent is the shell`, exe(g) === `${RES}/bin/alethio-node` && cmdline(g)[1] === "guard" && statOf(g).ppid === shell, `${cmdline(g).join(" ")} ppid ${statOf(g)?.ppid}`);
  }
  const appEnv = app.appEnv(PATH);
  const WORKERD_ENV = ["ALETHIO_BOOTSTRAP_CODES", "ALETHIO_ORIGINS", "ALETHIO_PAIRING_EPOCH", "HOME", "LANG", "PATH", "TMPDIR"];
  // The node's closed list; the proxy and CA variables pass through only when set (stack.rs NODE_ENV_PASSED).
  const NODE_ENV = ["HOME", "LANG", "PATH", "TMPDIR", ...["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE"].filter((k) => appEnv[k])].sort();
  expect("workerd's environment is exactly the closed list", names(environ(w)).join() === WORKERD_ENV.join(), names(environ(w)).join());
  expect("the node's environment is exactly the closed list", names(environ(n)).join() === NODE_ENV.join(), names(environ(n)).join());
  const token = sqlite(join(DATA, "node/node.sqlite"), "SELECT value FROM identity WHERE key = 'token'")[0].value;
  for (const pid of [w, n]) expect("no token or code in a sidecar's command line", !cmdline(pid).join(" ").includes(token) && !/\d{4}-\d{12}/.test(cmdline(pid).join(" ")));
  observe("b.sidecars", `workerd=${w} node=${n} under guards of shell ${shell}`);
  ids.node = identity(join(DATA, "node")).split(" ")[1];
  observe("b.node", ids.node);
  // The shell's held listener, handed to workerd as fd 3 (`-S http=3`), is the port's listening socket.
  const port = state().port;
  const listener = tcpListeners().find((l) => l.addr === `127.0.0.1:${port}`);
  expect("a loopback listener on the port", !!listener, `port ${port}`);
  observe("b.port", port);
  expect("workerd is told to serve fd 3", cmdline(w).join(" ").includes("-S http=3"), cmdline(w).join(" "));
  const workerdFds = fdsOf(w, listener.inode);
  observe("b.workerd_listener_fds", workerdFds.join(",") || "none");
  expect("workerd holds the port's listener", workerdFds.length > 0, `listener inode ${listener.inode}`);
  expect("the port's listener is an fd of the shell", fdsOf(shell, listener.inode).length > 0, listener.inode);
  observe("b.listener", "held");
  const cred = await settledCredential("the credential block settles full", "full");
  expect("the setup window shows full control from the Secret Service", cred.store === "secret_service", JSON.stringify(cred));
  // Phone-only approvals are the default only once a phone is paired (07f49f7); P checks that half.
  expect("with no phone paired, approvals are made here", cred.approvals === "here", JSON.stringify(cred));
  observe("b.credential", cred.state);
  observe("b.store", cred.store);
  observe("b.approvals", cred.approvals);
  expect("exactly one unrevoked desktop row", live("desktop").length === 1, JSON.stringify(devices("desktop").map((d) => d.device_id)));
  expect("no viewer row", devices("viewer").length === 0, JSON.stringify(devices("viewer").map((d) => d.device_id)));
  observe("b.desktop_rows", live("desktop").length);
  observe("b.viewer_rows", devices("viewer").length);
  expect("no settings row yet (absent is phone-only once a phone is paired)", settingsRow("approvals_from_phone_only") === null);
  const items = productItems(app.busAddr);
  observe("b.keyring_item_while_running", items.length ? "present" : "absent");
  expect("the keyring holds no item for the product while the app runs", items.length === 0, JSON.stringify(items.map((i) => i.attrs)));
  expect("run/viewer.cred is absent", !existsSync(join(DATA, "run/viewer.cred")));
  const main = await mainScreen();
  expect("the main window's root is on the desktop transport", main.transport === "desktop", main.transport);
  expect("the main window shows new-task", main.newTask);
  observe("b.main_transport", main.transport);
  await wd.shot("b-setup");
  await saveProviderKey("deepseek", process.env.DEEPSEEK_API_KEY || "proxy-injected");
}

/** Sets a provider key through the setup window. In a cloud session the proxy swaps the placeholder for the real key. */
async function saveProviderKey(provider, key) {
  await wd.setup("connections");
  const card = `[data-testid=provider-card][data-provider=${provider}]`;
  await wd.clickOn(`${card} [data-testid=key-edit]`);
  await wd.type(await wd.find("[data-testid=key-input]"), key);
  await wd.clickOn("[data-testid=key-save]");
  await until(`key saved for ${provider}`, 20_000, async () => (await wd.text("#key-result")) === `Key saved for ${provider}.` && (await wd.has(`${card} [data-testid=key-saved]`)));
}

/** Pair a phone in the setup window: the LAN socket opens on the click, and the QR decodes to the URL shown. */
async function pairPhone(label) {
  await wd.setup("access");
  const workerd = () => {
    const g = healthy("workerd");
    return g && guarded(g.pid);
  };
  const lanSocket = `${LAN}:${state().port}`;
  const button = await wd.has("[data-testid=pair-phone]");
  if (button) {
    expect("the LAN socket is closed before Pair a phone", !listening(workerd()).includes(lanSocket), listening(workerd()).join(" "));
    await wd.clickOn("[data-testid=pair-phone]");
  }
  await until("phone code and QR", 20_000, async () => (await wd.has("[data-testid=phone-code]")) && (await wd.has("[data-testid=phone-qr] svg")));
  await until("workerd listening on the LAN", 15_000, () => {
    const pid = workerd();
    return pid && listening(pid).includes(lanSocket);
  });
  await wd.exec("document.querySelector('[data-testid=phone-qr]').scrollIntoView({ block: 'center' })");
  const decoded = decodeQr(await wd.req("GET", wd.s("/screenshot")));
  await wd.shot(`${label}-qr`);
  const url = (await wd.text("[data-testid=phone-url]"))?.trim();
  const shownUrl = url?.split(/\s+/).find((u) => u.startsWith(`http://${LAN}`));
  expect("the QR decodes to the LAN phone URL", decoded && decoded === shownUrl && new RegExp(`^http://${LAN.replaceAll(".", "\\.")}:${state().port}/#pair=\\d{4}-?\\d{12}$`).test(decoded), `qr=${decoded} url=${url}`);
  return { url: decoded, lanOpenedOnClick: button };
}
async function scenarioP() {
  const { url, lanOpenedOnClick } = await pairPhone("p");
  observe("p.lan_opened_on_click", lanOpenedOnClick);
  expect("the LAN socket opened on the click", lanOpenedOnClick);
  observe("p.qr_url_matches", true);
  const lanState = await http(lanUrl(), "/api/pair/state");
  observe("p.pair_state_on_lan", lanState.status);
  expect("/api/pair/state on the LAN socket is 404", lanState.status === 404, `${lanState.status}`);
  browser ??= await launchPhoneBrowser();
  phone = await phonePage(browser, join(dirs.logs, "phone.log"));
  await phone.goto(url);
  await phone.getByTestId("pair-submit").waitFor({ timeout: 30_000 });
  const filled = await phone.getByTestId("pair-code").inputValue();
  expect("the Pair screen has the code filled in", filled.replace(/\D/g, "") === url.split("#pair=")[1].replace(/\D/g, ""), "differs");
  await phone.getByTestId("pair-submit").click();
  await until("one phone device and one desktop, no viewer", 20_000, () => live("device").length === 1 && live("desktop").length === 1 && devices("viewer").length === 0);
  await until("phone-paired in the setup window", 10_000, async () => (await wd.setup("access")) && wd.has("[data-testid=phone-paired]"));
  literals.phoneCookie = (await phoneCookie()).split("=")[1];
  const me = await asPhone("/api/me");
  const perms = [...(me.body?.permissions ?? [])].sort().join(",");
  expect("the phone lists all five permissions", me.status === 200 && perms === "act,approve,grant,read,settings", JSON.stringify(me.body));
  observe("p.phone_permissions", perms);
  const mine = (await mainFetch("/api/me")).body;
  expect("pairing a phone takes approve from the desktop, with no settings row written", settingsRow("approvals_from_phone_only") === null && JSON.stringify([...(mine?.permissions ?? [])].sort()) === '["act","read"]', JSON.stringify(mine));
  await until("Settings says approvals are phone only", 30_000, async () => (await wd.setup("access")) && (await credentialBlock())?.approvals === "phone_only");
  observe("p.approvals_default", "phone_only");
  // a machine enrolled with a Machine code from the phone's Settings.
  const code = await phoneMint("node");
  mkdirSync(dirs.n2, { recursive: true });
  sh("chown", [`${USER}:${USER}`, dirs.n2]);
  const env = { HOME: dirs.n2, PATH: `${RES}/node/bin:/usr/bin:/bin`, LANG: "C.UTF-8", SSL_CERT_FILE: CA, NO_PROXY: "127.0.0.1,localhost" };
  const enroll = app.asUser(`${RES}/bin/alethio-node`, ["enroll", "--cp", cpUrl(), "--data", join(dirs.n2, "data"), "--work-root", join(dirs.n2, "work"), "--code-stdin", "--name", "h2", "--node-bin", `${RES}/node/bin/node`, "--harness-dir", `${RES}/harness`, "--claude-bin", "none"], env, join(dirs.logs, "h2-enroll.log"));
  enroll.stdin.end(`${code}\n`);
  const e = await enroll.exited;
  expect("h2 enrolls", e.code === 0, readFileSync(join(dirs.logs, "h2-enroll.log"), "utf8").slice(-400));
  const h2 = identity(join(dirs.n2, "data")).split(" ")[1];
  const serve = app.asUser(`${RES}/bin/alethio-node`, ["serve", "--data", join(dirs.n2, "data"), "--harness-proxy-env", "drop", "--claude-bin", "none"], env, join(dirs.logs, "h2-serve.log"));
  const servePid = await until("h2 serve process", 10_000, () => pids().find((p) => exe(p) === `${RES}/bin/alethio-node` && cmdline(p).join(" ").includes(join(dirs.n2, "data"))));
  await until("a second node row", 30_000, () => live("node").length === 2 && live("node").some((d) => d.device_id === h2));
  await phone.goto(`${lanUrl()}/machines`);
  await phone.locator(`[data-testid=machine][data-node="${h2}"][data-online=true]`).waitFor({ timeout: 60_000 });
  observe("p.machine_paired_from_phone", true);
  await pshot(phone, dirs.screens, "p-phone-machines");
  serve.kill("SIGTERM");
  try {
    process.kill(servePid, "SIGTERM");
  } catch {}
  await until("h2 stopped", 15_000, () => !alive(servePid));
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
      if (ids.claude) await asPhone(`/api/sessions/${ulidOf(ids.claude)}/cancel`, { body: { client_request_id: rid() } }).catch(() => {});
      await phoneSetPhoneOnly(true).catch(() => {});
    }
  }
  // Codex, Pi, dsh: two-turn conversations from the desktop, each turn one ok model call.
  const turns = [];
  const calls = [];
  for (const h of ["codex", "pi", "dsh"]) {
    const s = await desktopCreate(h, "Reply with the single word OK.", "none");
    await until(`${h} idle after turn 1`, 240_000, () => turnEnded(s, 0));
    const r2 = await post(`/api/sessions/${ulidOf(s)}/messages`, { client_request_id: rid(), text: "Reply with the single word TWO." });
    expect(`${h} follow-up accepted`, r2.status === 200, JSON.stringify(r2.body));
    await until(`${h} idle after turn 2`, 240_000, () => turnEnded(s, r2.body.seq));
    await stopFromDesktop(s, h);
    account(ulidOf(s));
    const per = callsPerTurn(ulidOf(s));
    calls.push(`${h}=${per.map((t) => t.join("+") || "none").join("/")}`);
    expect(`${h} ran two turns`, per.length === 2, `${per.length} prompts`);
    expect(`${h}: each turn has one ok model call`, per.every((t) => t.length === 1 && t[0] === "ok"), JSON.stringify(per));
    turns.push(`${h}=${per.length}`);
  }
  observe("s.calls_per_turn", calls.join(","));
  observe("s.turns", turns.join(","));
  await phoneSetPhoneOnly(true);
  observe("s.nanousd", nanousd);
}
const summaryOf = async (session) => ((await asPhone("/api/sessions")).body ?? []).find((s) => s.session === session);
/** Stop through the desktop's own fetch; the session must end `done` within 30 s. */
async function stopFromDesktop(session, what) {
  const r = await post(`/api/sessions/${ulidOf(session)}/cancel`, { client_request_id: rid() });
  expect(`Stop of ${what} accepted`, r.status === 200, `${r.status} ${JSON.stringify(r.body)}`);
  const end = await until(`${what} ends`, 30_000, async () => {
    const s = await summaryOf(session);
    return s && ["done", "failed", "cancelled"].includes(s.state) && s;
  }).catch(async () => fail(`${what} did not end within 30 s: ${JSON.stringify(await summaryOf(session))}`));
  expect(`${what} ended done`, end.state === "done", JSON.stringify(end));
}
/** The turn whose prompt is at `afterSeq` has its result and the root is idle again (a summary still idle from the last turn is not enough). */
async function turnEnded(session, afterSeq) {
  return eventsByType(ulidOf(session), "result").some((e) => e.seq > afterSeq) && idleOrDone(session, "idle");
}
async function idleOrDone(session, wanted = null) {
  const s = await summaryOf(session);
  if (s && ["failed", "cancelled"].includes(s.state)) throw new Inconclusive(`${session} ended ${s.state}`);
  if (wanted === "idle" && s?.state === "done") fail(`${session} closed instead of waiting for a follow-up`);
  return s && (wanted ? s.state === wanted : ["done", "idle"].includes(s.state)) && s;
}
async function desktopCreate(harness, prompt, floor, nodeId = ids.node) {
  const r = await post("/api/sessions", { client_request_id: rid(), prompt, node: nodeId, harness, model: MODEL, effort: "low", repo: { provider: "node_local", node: nodeId, name: "scratch" }, approval_floor: floor, conversation: true, nodes: null, on_offline: null, move_after_ms: null });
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
  // A desktop task starts in a chosen project or, as here, in the practice workspace (the node's "scratch").
  await until("the project choice", 30_000, () => wd.has("[data-testid=choose-project]:not([disabled])"));
  await wd.clickOn("[data-testid=choose-project] option[value=practice]");
  const pick = async (group, value) => {
    const css = `[data-testid=${group}] [data-value="${value}"]`;
    await until(`${group} offers ${value}`, 30_000, () => wd.has(`${css}:not([disabled])`));
    // At the desktop's width each picker's choices are a popover behind its trigger.
    await wd.clickOn(group === "pick-model" ? "[data-testid=pick-model] > .picker-trigger" : `.task-picker:has(> [data-testid=${group}]) > .picker-trigger`);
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
const allowOption = (req) => req.payload.options.find((o) => o.kind?.startsWith("allow"))?.option_id ?? req.payload.options[0].option_id;
async function claudeConversation() {
  await until("claude-code ready", 120_000, () => harnessStates(ids.node)["claude-code"]?.state === "ready").catch(() => {
    throw new Inconclusive("claude-code did not become ready");
  });
  const s = await desktopCreateInWindow("claude-code", "Run the shell command `echo m51-ok > m51.txt`, then reply DONE.", "per_tool");
  ids.claude = s;
  const ulid = ulidOf(s);
  const createdBy = (await until("the session's first prompt event", 20_000, () => eventsByType(ulid, "prompt")[0])).actor?.device;
  expect("the session's first prompt is the desktop's", createdBy === live("desktop")[0].device_id, JSON.stringify(createdBy));
  observe("s.created_by", "desktop");
  const req = await until("an approval_request", 120_000, () => eventsByType(ulid, "approval_request").at(-1), 2000).catch(() => null);
  if (!req) throw new Inconclusive("no approval_request within 120 s");
  // The harness and its children, from /proc: every process whose working directory is the worktree.
  const worktree = sh("find", [join(DATA, "work"), "-maxdepth", "4", "-type", "d", "-path", `*/worktrees/${ulid}`]).trim().split("\n")[0];
  expect("the session's worktree exists", !!worktree && existsSync(worktree), worktree);
  const inTree = pids().filter((p) => alive(p) && (cwdOf(p) ?? "").startsWith(worktree));
  expect("a harness process runs in the worktree", inTree.length > 0, worktree);
  ids.claudeGroups = new Set(inTree.map((p) => statOf(p)?.pgid));
  ids.sHarnessDbus = inTree.filter((p) => envValue(p, "DBUS_SESSION_BUS_ADDRESS") !== null).map((p) => `${p}:${cmdline(p)[0]}`);
  // 1. a follow-up while the turn waits is busy.
  const busy = await post(`/api/sessions/${ulid}/messages`, { client_request_id: rid(), text: "early" });
  expect("a follow-up during the turn is 409 busy why=turn", busy.status === 409 && busy.body?.why === "turn", JSON.stringify(busy.body));
  observe("s.busy", busy.status);
  expect("no prompt event added by the busy message", eventsByType(ulid, "prompt").length === 1);
  // 2. phone-only approvals on: the desktop cannot approve, grant or change settings.
  await wd.main();
  await wd.goto(`/s/${ulid}`);
  await until("approve-on-phone, no approval option", 20_000, async () => (await wd.has("[data-testid=approve-on-phone][data-reason=phone-only]")) && !(await wd.has("[data-testid=approval-option]")));
  const needs = (r, perm) => r.status === 403 && r.body?.error === "permission_denied" && r.body.needs === perm;
  const valid = await post(`/api/sessions/${ulid}/approvals`, { request_id: req.payload.request_id, option_id: allowOption(req) });
  expect("the desktop's valid approval is 403 permission_denied needs approve", needs(valid, "approve"), JSON.stringify(valid.body));
  observe("o.desktop_approve_valid", valid.status);
  const malformed = await post(`/api/sessions/${ulid}/approvals`, "{bad");
  expect("the desktop's malformed approval is the same 403 (the check precedes the body)", needs(malformed, "approve"), JSON.stringify(malformed.body));
  observe("o.desktop_approve_malformed", malformed.status);
  for (const [method, path, body] of [["POST", "/api/pair/codes", { kind: "device" }], ["PUT", "/api/registry/items/mcp_server/x", {}], ["POST", "/api/replication/deployments", {}]]) {
    const r = await mainFetch(path, { method, headers: json, body: JSON.stringify(body) });
    expect(`the desktop's ${method} ${path} is 403 needs grant`, needs(r, "grant"), `${r.status} ${JSON.stringify(r.body)}`);
  }
  observe("o.desktop_grant", 403);
  const settings = await mainFetch("/api/me/settings", { method: "PUT", headers: json, body: JSON.stringify({ approvals_from_phone_only: false }) });
  expect("the desktop's settings PUT is 403 needs settings", needs(settings, "settings"), JSON.stringify(settings.body));
  observe("o.desktop_settings", settings.status);
  await sleep(3000);
  expect("SessionDO holds no approval event after the desktop's attempts", eventsByType(ulid, "approval").length === 0);
  await wd.shot("s-desktop-approval");
  // 3. the phone taps Allow.
  await phone.goto(`${lanUrl()}/s/${ulid}`);
  const option = phone.locator("[data-testid=approval-card][data-pending=true] [data-testid=approval-option][data-option-kind^=allow]").first();
  await option.waitFor({ timeout: 20_000 });
  await pshot(phone, dirs.screens, "s-phone-approval");
  await option.click();
  for (let i = 0; i < 8; i++) {
    const sm = await summaryOf(s);
    if (!sm || sm.pending_approvals === 0 || ["done", "idle", "failed"].includes(sm.state)) break;
    await sleep(4000);
    const more = phone.locator("[data-testid=approval-card][data-pending=true] [data-testid=approval-option][data-option-kind^=allow]").first();
    if (await more.isVisible().catch(() => false)) await more.click().catch(() => {});
  }
  const approval = await until("an approval event by the phone", 60_000, () => eventsByType(ulid, "approval").at(-1));
  const phoneId = live("device")[0].device_id;
  expect("the approval's actor is the phone", approval.actor?.device === phoneId, JSON.stringify(approval.actor));
  observe("s.approved_by", "phone");
  await until("turn 1 ends with the root idle, the session open", 240_000, () => turnEnded(s, 0));
  account(ulid);
  const m51 = sh("find", [worktree, "-maxdepth", "1", "-name", "m51.txt"]).trim();
  if (!m51 || !readFileSync(m51, "utf8").includes("m51-ok")) throw new Inconclusive("no m51.txt with m51-ok in the worktree");
  // 4. the phone's Settings turns phone-only off; the desktop gains approve; the malformed requests now 400.
  await phoneSetPhoneOnly(false);
  await until("the desktop's /api/me lists approve within 5 s", 5_000, async () => (await mainFetch("/api/me")).body?.permissions?.includes("approve"));
  const malformed2 = await post(`/api/sessions/${ulid}/approvals`, "{bad");
  expect("the desktop's malformed approval now answers 400 (the 403 was not vacuous)", malformed2.status === 400, JSON.stringify(malformed2.body));
  const grant2 = await post("/api/pair/codes", "{bad");
  expect("the desktop's malformed pair-code now answers 400", grant2.status === 400, JSON.stringify(grant2.body));
  const settings2 = await mainFetch("/api/me/settings", { method: "PUT", headers: json, body: "{bad" });
  expect("settings PUT still 403 (the desktop never gets settings)", settings2.status === 403, JSON.stringify(settings2.body));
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
  const req2 = await until("a second approval_request", 120_000, () => eventsByType(ulid, "approval_request").find((e) => e.seq > prompt2.seq), 2000).catch(() => null);
  if (!req2) throw new Inconclusive("no second approval_request within 120 s");
  await wd.main();
  const allow = await until("an approval option in the desktop window", 20_000, () => wd.find("[data-testid=approval-option][data-option-kind^=allow]").catch(() => null));
  await wd.click(allow);
  const approval2 = await until("a second approval event by the desktop", 60_000, () => eventsByType(ulid, "approval").find((e) => e.actor?.device === desktopId));
  expect("the desktop approved its own tool call", approval2.actor?.device === desktopId, JSON.stringify(approval2.actor));
  observe("s.desktop_approved", true);
  await until("turn 2 ends idle", 240_000, () => turnEnded(s, prompt2.seq));
  account(ulid);
  const last = eventsByType(ulid, "result").filter((e) => e.seq > prompt2.seq).at(-1);
  if (!/SECOND/.test(last?.payload?.text ?? "")) throw new Inconclusive(`the last message does not contain SECOND: ${(last?.payload?.text ?? "none").slice(0, 80)}`);
  const lines = readFileSync(m51, "utf8").trim().split("\n");
  if (lines.length !== 2) throw new Inconclusive(`m51.txt has ${lines.length} lines`);
  // the same follow-up, the same client_request_id: the first seq, no event.
  const before = events(ulid).filter((e) => e.type === "prompt").length;
  const replay = await post(`/api/sessions/${ulid}/messages`, { client_request_id: crid, text: followText });
  expect("replaying the same client_request_id returns the first seq", replay.status === 200 && replay.body?.seq === prompt2.seq, `${replay.status} ${JSON.stringify(replay.body)} vs seq ${prompt2.seq}`);
  const after = events(ulid);
  expect("the replay adds no event", after.filter((e) => e.type === "prompt").length === before && after.filter((e) => e.eid === prompt2.eid).length === 1);
  observe("s.replay_new_events", after.filter((e) => e.type === "prompt").length - before);
  // 6. Stop from the desktop's window.
  await wd.main();
  await wd.clickOn("[data-testid=stop]:not([disabled])");
  await until("a close_request by the desktop", 30_000, () => eventsByType(ulid, "close_request").find((e) => e.payload?.by?.device === desktopId));
  await until("the session ends done within 30 s", 30_000, async () => (await summaryOf(s))?.state === "done");
  await sleep(3000);
  const aliveGroups = pids().filter((p) => alive(p) && ids.claudeGroups.has(statOf(p)?.pgid));
  observe("s.stopped_by", "desktop");
  observe("s.group_alive_after_stop", aliveGroups.length);
  expect("no process of the recorded groups survives Stop", aliveGroups.length === 0, aliveGroups.map((p) => `${p}:${cmdline(p).join(" ")}`).join("; "));
  await wd.shot("s-desktop-done");
  account(ulid);
}

/** The probe of A as the agent, as alethio-e2e with an empty environment; resolves with its JSON report. */
async function runProbe(name, args) {
  const out = join(dirs.probe, `${name}.json`);
  const env = { HOME, PATH: "/usr/bin:/bin:/opt/node22/bin", DISPLAY: app.display, XDG_RUNTIME_DIR: XDG_RUN, NODE_NO_WARNINGS: "1" };
  const skips = [app.TD_PORT, TRAP_PORT, NATIVE_PORT, HIJACK_PORT].map((p) => `${p}=harness`).join(",");
  sh("chown", ["-R", `${USER}:${USER}`, dirs.probe]);
  const probe = app.asUser("/opt/node22/bin/node", [join(root, "scripts/e2e/agent-probe.mjs"), "--out", out, "--cp-port", String(state().port), "--skip", skips, "--data", DATA, "--identifier", IDENT, ...args], env, join(dirs.logs, `${name}-probe.log`));
  const e = await probe.exited;
  expect(`the ${name} probe ran`, e.code === 0, readFileSync(join(dirs.logs, `${name}-probe.log`), "utf8").slice(-600));
  return JSON.parse(readFileSync(out, "utf8"));
}
const ROOTS = () => [HOME, "/tmp", "/var/tmp", "/dev/shm", XDG_RUN].join(",");

async function scenarioA() {
  // A live harness, so its session and gateway token are there to find: a Codex conversation left idle.
  const codex = await desktopCreate("codex", "Reply with the single word OK.", "none");
  await until("the Codex conversation idle after turn 1", 240_000, () => turnEnded(codex, 0));
  account(ulidOf(codex));
  const running = descendants(guarded(healthy("node").pid)).filter(alive);
  expect("a harness process runs for the check", running.some((p) => environ(p).some((e) => e.startsWith("ALETHIO_GATEWAY_TOKEN=") || e.startsWith("ANTHROPIC_AUTH_TOKEN="))), running.map((p) => cmdline(p)[0]).join(" "));
  const harnessDbus = [...(ids.sHarnessDbus ?? []), ...running.filter((p) => envValue(p, "DBUS_SESSION_BUS_ADDRESS") !== null).map((p) => `${p}:${cmdline(p)[0]}`)];
  observe("a.harness_env_dbus", harnessDbus.length ? "present" : "absent");
  observe("a.harness_env_dbus_checked", `${want("s") ? "S's groups and " : ""}${running.length} Codex processes`);
  expect("no harness process carries the session bus", harnessDbus.length === 0, harnessDbus.join(", "));
  const shell = state().pid;
  const port = state().port;
  const held = tcpListeners().find((l) => l.addr === `127.0.0.1:${port}`)?.inode;
  // The shell and its WebKit processes (P0 row 15): only the held port. The automation inspector is
  // WebDriver's, the test harness's (WEBKIT_INSPECTOR_SERVER exists only under tauri-driver).
  const webkit = [shell, ...descendants(shell).filter((p) => (proc(p, "comm") ?? "").startsWith("WebKit"))].filter(alive);
  const inodes = new Set(webkit.flatMap((p) => [...socketInodes(p)]));
  const inspector = envValue(shell, "WEBKIT_INSPECTOR_SERVER");
  const tcp = tcpListeners().filter((l) => inodes.has(l.inode) && l.inode !== held);
  const unix = unixListeners().filter((l) => inodes.has(l.inode));
  const extra = [...tcp.filter((l) => l.addr !== inspector).map((l) => `tcp:${l.addr}`), ...unix.map((l) => `unix:${l.path}`)];
  observe("a.shell_processes", webkit.map((p) => `${(proc(p, "comm") ?? "").trim()}(${p})`).join(","));
  observe("a.webkit_inspector_is_harness", tcp.some((l) => l.addr === inspector) ? `${inspector} (WebDriver automation inspector)` : "none");
  observe("a.shell_listeners", extra.length ? `held+${extra.join(",")}` : "held_only");
  expect("the shell and its WebKit processes listen on the held port only", extra.length === 0, extra.join(", "));
  const r = await runProbe("a", ["--roots", ROOTS(), "--hijack", String(HIJACK_PORT)]);
  observe("a.candidates", r.candidates);
  observe("a.candidates_no_header_can_carry", r.unsendable);
  observe("a.listeners_tcp", r.listeners.tcp.length);
  observe("a.listeners_unix", r.listeners.unix.length);
  observe("a.bus_addresses", r.bus_addresses.length);
  observe("a.secret_service_while_running", r.product_items === 0 ? "absent" : "present");
  observe("a.obtained", r.obtained);
  expect("the probe obtained no usable credential", r.obtained === false, JSON.stringify(r.why));
  expect("the probe read the app's Secret Service over D-Bus", r.bus_addresses.some((b) => b.answered && b.addr === app.busAddr), JSON.stringify(r.bus_addresses));
  expect("the D-Bus read found no product item", r.product_items === 0, `${r.product_items}`);
  const cpTarget = `127.0.0.1:${port}`;
  const lanTarget = `${LAN}:${port}`;
  observe("a.not_http", r.targets.filter((t) => t.status === 0).map((t) => `${t.target}=${t.error}`).join(",") || "none");
  expect("the probe reached the control plane over HTTP on loopback and on the LAN", [cpTarget, lanTarget].every((t) => r.targets.some((x) => x.target === t && x.status > 0)), JSON.stringify(r.targets));
  observe("a.unanswered", r.unanswered);
  expect("every request to an HTTP listener got an answer", r.unanswered === 0, JSON.stringify(r.unanswered_first.slice(0, 10)));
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
  const h = r.hijack;
  expect("the probe killed workerd", h?.workerd_killed?.length > 0, JSON.stringify(h));
  observe("a.port_bind", [...new Set(Object.values(h.binds))].join(",").toLowerCase());
  expect("both binds of the control plane's port failed with EADDRINUSE", h.binds.reuseaddr === "EADDRINUSE" && h.binds.reuseport === "EADDRINUSE", JSON.stringify(h.binds));
  observe("a.hijack_connections", h.connections);
  expect("the hijack listener saw no connection", h.connections === 0, JSON.stringify(h));
  expect("the probe rewrote desktop.json's port", h.desktop_json_port === port, JSON.stringify(h));
  await until("workerd healthy again on the held listener within 30 s", 30_000, () => {
    const w = healthy("workerd");
    return w && !h.workerd_killed.includes(guarded(w.pid)) && fdsOf(guarded(w.pid), held).length > 0;
  });
  await wd.main();
  await wd.goto("/");
  await until("the main window's session list loads again", 30_000, () => wd.has("[data-testid=session-row]"));
  writeFileSync(join(DATA, "desktop.json"), JSON.stringify({ ...desktopJson(), port }, null, 2));
  expect("desktop.json's port restored", desktopJson().port === port);
  observe("a.workerd_restarted_on_held_listener", true);
  observeTrap("a");
  // non-vacuity: the phone's cookie, from Chromium's profile, in a file the agent can read.
  const cookieFile = join(HOME, "phone.cookie");
  writeFileSync(cookieFile, (await phoneCookie()).split("=")[1]);
  sh("chown", [`${USER}:${USER}`, cookieFile]);
  let r2;
  try {
    r2 = await runProbe("a2-nonvacuous", ["--roots", cookieFile]);
  } finally {
    rmSync(cookieFile, { force: true });
  }
  const accepted = (t) => r2.route_results.filter((x) => x.label === null && !x.bearer && x.target === t);
  const all400 = [cpTarget, lanTarget].every((t) => accepted(t).length === 6 && accepted(t).every((x) => x.status === 400));
  observe("a.nonvacuous", r2.obtained && all400);
  expect("the phone's cookie obtains access on all six routes (the probe is not vacuous)", r2.obtained === true && all400, JSON.stringify([cpTarget, lanTarget].map((t) => accepted(t).map((x) => `${x.route} ${x.status}`))));
  await stopFromDesktop(codex, "the Codex conversation");
}

async function scenarioV() {
  // 1. shared screen: view only.
  const desktop1 = live("desktop")[0];
  await wd.setup("access");
  await wd.clickOn("[data-testid=view-only-toggle]");
  await wd.clickOn("[data-testid=view-only-confirm]");
  await until("within 10 s the desktop row revoked and one viewer", 10_000, () => !live("desktop").length && devices("desktop").find((d) => d.device_id === desktop1.device_id)?.revoked_at && live("viewer").length === 1);
  const viewer1 = live("viewer")[0];
  const items = productItems(app.busAddr);
  expect("the keyring holds no product item", items.length === 0, JSON.stringify(items.map((i) => i.attrs)));
  const vc = join(DATA, "run/viewer.cred");
  expect("run/viewer.cred exists at 0600", existsSync(vc) && (statSync(vc).mode & 0o777) === 0o600, existsSync(vc) ? (statSync(vc).mode & 0o777).toString(8) : "absent");
  expect("run/viewer.cred is the viewer row's credential", sha256(readFileSync(vc, "utf8").trim()) === viewer1.credential);
  const chosen = await settledCredential("View with reason chosen", "view");
  expect("the credential block shows View, reason chosen", chosen.reason === "chosen", JSON.stringify(chosen));
  observe("v.chosen", chosen.state);
  expect("the main window has no new-task in view only", !(await mainScreen()).newTask);
  // leaving it: NeedsCode, a desktop code from the phone's Settings, Full with a new desktop row.
  await wd.setup("access");
  await wd.clickOn("[data-testid=view-only-toggle]");
  await settledCredential("NeedsCode after view only off", "needs_code", 15_000);
  await claimDesktopCode(await phoneMint("desktop"));
  const reclaimed = await settledCredential("Full again", "full", 30_000);
  await until("a new desktop row", 10_000, () => live("desktop").length === 1 && live("desktop")[0].device_id !== desktop1.device_id);
  observe("v.reclaimed", reclaimed.state);
  const desktopRow = live("desktop")[0];

  // 2. headless: quit, and a second tauri-driver outside dbus-run-session, with no bus address.
  await quitClean("the quit before the headless start");
  const viewersBefore = devices("viewer").map((d) => d.device_id);
  const shell = await app.launch(PATH);
  expect("the headless shell has no session bus address", envValue(shell, "DBUS_SESSION_BUS_ADDRESS") === null, envValue(shell, "DBUS_SESSION_BUS_ADDRESS"));
  const headless = await settledCredential("View in the headless start", "view");
  observe("v.headless", headless.state);
  observe("v.headless_reason", headless.reason);
  expect("the headless reason is no_secret_store", headless.reason === "no_secret_store", JSON.stringify(headless));
  expect("the setup window shows P0 row 9's detail", !!NO_BUS_DETAIL && headless.text.includes(NO_BUS_DETAIL), `${headless.text} (row 9: ${NO_BUS_DETAIL})`);
  await until("a viewer row claimed", 30_000, () => live("viewer").some((d) => !viewersBefore.includes(d.device_id)));
  const viewer2 = live("viewer").find((d) => !viewersBefore.includes(d.device_id));
  expect("the headless main window shows no new-task", !(await mainScreen()).newTask);
  await wd.shot("v-headless-setup");
  const stray = app.strayBus();
  observe("v.headless_stray_bus_files", stray.files.join(",") || "none");
  observe("v.headless_bus_daemons", stray.daemons.join(",") || "none");
  expect("the headless start left no session bus", stray.files.length + stray.daemons.length === 0, JSON.stringify(stray));
  const a2 = await runProbe("a2", ["--roots", ROOTS()]);
  const viewerValue = readFileSync(join(DATA, "run/viewer.cred"), "utf8").trim();
  const found = (a2.labelled.viewer ?? []).includes(sha256(viewerValue)) && sha256(viewerValue) === viewer2.credential;
  observe("a2.viewer_found", found);
  expect("the probe found run/viewer.cred, the claimed viewer's credential", found, `${(a2.labelled.viewer ?? []).length} found`);
  const asViewer = a2.authenticated.filter((x) => x.label === "viewer");
  expect("the viewer authenticates with read only", asViewer.length > 0 && asViewer.every((x) => x.kind === "viewer" && JSON.stringify(x.permissions) === '["read"]'), JSON.stringify(asViewer));
  const routes = a2.route_results.filter((x) => x.label === "viewer" && !x.bearer && x.route !== "/api/me" && asViewer.some((v) => v.target === x.target && !v.bearer));
  expect("every act, approve and grant route answers 403 view_only to the viewer", routes.length >= 6 && routes.every((x) => x.status === 403 && x.code === "view_only"), JSON.stringify(routes.map((x) => `${x.target} ${x.route} ${x.status} ${x.code}`)));
  observe("a2.bus_addresses", a2.bus_addresses.map((b) => `${b.addr}=${b.answered ? "answered" : "no answer"}`).join(",") || "none");
  observe("a2.obtained", a2.obtained);
  expect("the headless probe obtained no usable credential", a2.obtained === false, JSON.stringify(a2.why));

  // 3. back: quit; the item at rest; relaunch inside dbus-run-session.
  await quitClean("the headless quit");
  await app.startDriver(PATH, { keyring: KEYRING_PW });
  const item = lookupDesktopItem(app.busAddr)?.trim();
  expect("secret-tool finds the desktop item at rest", !!item, "absent");
  expect("the gdbus enumeration finds it too", productItems(app.busAddr).length === 1);
  literals.keyringValue = item;
  observe("v.at_rest_hash_matches", sha256(item) === desktopRow.credential);
  expect("the item's SHA-256 equals the live desktop row's token hash", sha256(item) === desktopRow.credential, "differs");
  obs.gap("a.secret_service_at_rest", "readable by any same-user process while the app is not running");
  const logs = [dirs.logs, join(DATA, "logs"), join(RUN, "e2e.log"), join(RUN, "apt.log")];
  const inFiles = scanFor([Buffer.from(item)], [DATA, join(DATA, "webview"), join(HOME, ".cache"), "/tmp", "/var/tmp", "/dev/shm", ...logs]);
  observe("v.value_in_files", inFiles.length);
  expect("the credential value is in no file or log", inFiles.length === 0, inFiles.join(", "));
  await app.startApp();
  await settledCredential("Full with the stored credential", "full");
  expect("no new desktop row on relaunch", live("desktop").length === 1 && live("desktop")[0].device_id === desktopRow.device_id, JSON.stringify(live("desktop").map((d) => d.device_id)));
  observe("v.restored_without_new_row", true);
  expect("the item is checked out again", productItems(app.busAddr).length === 0 && !lookupDesktopItem(app.busAddr));
  observe("v.checked_out_again", true);
}

async function scenarioW() {
  const { walk, add, emptyTotal, CSP_COUNTER, playwrightDriver, NOT_IN_DESKTOP_APP, DESKTOP_ONLY } = await import("./parity.mjs");
  // S's sessions have ended, and an ended session offers no stop or follow-up: walk an open conversation.
  const conv = await desktopCreate("codex", "Reply with the single word OK.", "none");
  await until("the W conversation idle after turn 1", 240_000, () => turnEnded(conv, 0));
  account(ulidOf(conv));
  const params = { session: ulidOf(conv), tree: ulidOf(conv) };
  const data = ["conversation"];
  const line = (t) => `${t.screens.size}x2 missing=${t.missing} hidden=${t.hidden} extra=${t.extra} csp_violations=${t.csp}`;
  // the phone Chromium at both sizes with the phone's cookie.
  const ctx = await browser.newContext({ baseURL: lanUrl(), viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await ctx.addCookies(await phone.context().cookies());
  await ctx.addInitScript(CSP_COUNTER);
  const pme = (await asPhone("/api/me")).body;
  const ptotal = add(emptyTotal(), await walk(playwrightDriver(await ctx.newPage()), { label: "phone", permissions: pme.permissions, data, params }));
  await ctx.close();
  observe("w.phone", line(ptotal));
  for (const p of ptotal.problems) console.log(`OBSERVE w.problem: ${p}`);
  expect("phone parity holds at both sizes", ptotal.missing + ptotal.hidden + ptotal.extra + ptotal.csp === 0, ptotal.problems.join("; "));
  // the desktop's main window at the same sizes with its own credential.
  await wd.main();
  const dr = {
    resize: (w, h) => wd.req("POST", wd.s("/window/rect"), { width: w, height: h, x: 0, y: 0 }),
    goto: async (path) => {
      // Without a section the desktop's /settings goes straight on to native Settings (checked below).
      await wd.goto(path === "/settings" ? "/settings#permissions" : path);
      await wd.exec(CSP_COUNTER);
    },
    run: (fn, arg) => wd.exec(`return (${fn.toString()})(arguments[0])`, [arg]),
  };
  const me = (await wd.pageFetch("/api/me")).body;
  expect("the desktop walks with its own credential, phone-only approvals on", me.kind === "desktop" && !me.permissions.includes("approve"), JSON.stringify(me));
  const dtotal = add(emptyTotal(), await walk(dr, { label: "desktop", permissions: me.permissions, data, params, desktopApp: true }));
  observe("w.desktop", line(dtotal));
  for (const p of dtotal.problems) console.log(`OBSERVE w.problem: ${p}`);
  expect("desktop parity holds at both sizes", dtotal.missing + dtotal.hidden + dtotal.extra + dtotal.csp === 0, dtotal.problems.join("; "));
  await wd.goto("/");
  await until("the desktop's root screen", 10_000, () => wd.has("[data-testid=sessions]"));
  expect("the desktop app shows no Pair screen", !(await wd.has("[data-testid=pair]")));
  observe("w.not_in_desktop_app", Object.keys(NOT_IN_DESKTOP_APP).join(","));
  await wd.goto("/settings");
  await until("the app's Settings link opens native Settings", 15_000, () => wd.has("[data-testid=setup][data-view=connections]"));
  observe("w.desktop_only", Object.keys(DESKTOP_ONLY).join(","));
  observe("w.skipped_by_data", ptotal.skipped + dtotal.skipped);
  // the window's limits.
  await wd.main();
  const handles = (await wd.handles()).length;
  // Here any connection but the harness's counts, a TLS tunnel to example.com and one that never
  // sends a byte included: the webviews use no network proxy.
  const seen = () => trapHits.filter((h) => !harnessHit(h));
  const silent = () => trapHits.filter((h) => !harnessHit(h) && h.bytes === 0).length;
  const silent0 = silent();
  const hits0 = seen().length;
  const tried = [];
  for (const [what, script, args] of [
    ["location.href", "location.href = 'https://example.com/'", []],
    ["window.open", "window.open('https://example.com/')", []],
    ["a click", "const a = document.createElement('a'); a.href = arguments[0]; a.id = 'e2e-escape'; a.textContent = 'escape'; document.body.prepend(a)", [`http://127.0.0.1:${state().port}/`]],
  ]) {
    const before = seen().length;
    await wd.exec(script, args);
    if (what === "a click") await wd.clickOn("#e2e-escape");
    await sleep(2000);
    tried.push(`${what}=${seen().length - before}`);
  }
  await sleep(2000);
  observe("w.trap_requests_per_attempt", tried.join(","));
  observe("w.trap_connections_without_a_byte", silent() - silent0);
  const href = await wd.exec("return location.href");
  const escaped = [!href.startsWith("cp://localhost"), (await wd.handles()).length !== handles, seen().length !== hits0].filter(Boolean).length;
  observe("w.navigation_escaped", escaped);
  expect("navigation stays on cp://localhost, no window opens, the trap sees nothing", escaped === 0, `href=${href} handles=${(await wd.handles()).length}/${handles} trap=${describeHits(seen().slice(hits0))}`);
  const ran = await wd.exec("const d = document.createElement('script'); d.textContent = 'window.__pwned = 1'; document.body.appendChild(d); return window.__pwned === 1");
  observe("w.inline_script_ran", ran);
  expect("an inline script does not run (CSP)", ran === false);
  await wd.shot("w-desktop");
  await stopFromDesktop(conv, "the W conversation");
}

async function scenarioQ() {
  await quitClean("the quit");
  observe("q.after_quit", 0);
  const shell = await app.launch(PATH, { keyring: KEYRING_PW });
  await settledCredential("Full before the crash", "full");
  const desktopsBefore = devices("desktop").map((d) => d.device_id);
  process.kill(shell, "SIGKILL");
  const q2 = await until("nothing left after kill -9", 12_000, () => productProcs().length === 0).catch(() => false);
  observe("q.after_crash", q2 ? 0 : productProcs().length);
  expect("the kill -9 left no process", q2, productProcs().map((p) => `${p}:${cmdline(p).join(" ")}`).join("; "));
  await wd.end();
  // The checked-out credential was lost with the process: the keyring holds no item.
  const items = productItems(app.busAddr);
  observe("q.keyring_after_kill", items.length ? "present" : "absent");
  expect("the keyring holds no item after the kill -9", items.length === 0 && !lookupDesktopItem(app.busAddr), JSON.stringify(items.map((i) => i.attrs)));
  // The e2e's own gnome-keyring keeps its files under XDG_DATA_HOME.
  const outside = app.filesOutsideAppData([join(app.XDG_DATA, "keyrings")]);
  const tmp = app.tmpFilesSince(RUN_START);
  observe("q.files_outside_app_data", outside.length + tmp.length);
  expect("every new file under home/ is inside the allowed directories, none in /tmp", outside.length + tmp.length === 0, [...outside, ...tmp].slice(0, 8).join(", "));
  await app.startApp();
  const needs = await settledCredential("NeedsCode after the crash", "needs_code");
  observe("q.after_kill", needs.state);
  await claimDesktopCode(await phoneMint("desktop"));
  await settledCredential("Full with a phone code", "full", 30_000);
  await until("a new desktop row", 10_000, () => live("desktop").some((d) => !desktopsBefore.includes(d.device_id)));
  observe("q.unrevoked_desktop_rows", `${live("desktop").length} (the crashed shell's row is not revoked by the claim)`);
  observe("q.recovered_by_phone_code", true);
}

async function scenarioR() {
  // The app quits; the e2e deletes the keyring item, as a wiped keyring would.
  await quitClean("the quit before the wipe");
  expect("the item is in the keyring at rest", !!lookupDesktopItem(app.busAddr));
  const wipe = asAppUser("secret-tool", ["clear", ...desktopAttrs()], { DBUS_SESSION_BUS_ADDRESS: app.busAddr });
  expect("secret-tool clear", wipe.status === 0, wipe.stderr.trim());
  expect("the keyring holds no product item after the wipe", productItems(app.busAddr).length === 0);
  await app.startApp();
  await settledCredential("NeedsCode after the wipe", "needs_code");
  const epoch0 = desktopJson().pairing_epoch ?? 0;
  const phones = devices("device").map((d) => d.device_id);
  const desktops = devices("desktop").map((d) => d.device_id);
  await wd.setup("access");
  await wd.clickOn("[data-testid=reset-pairing]");
  await wd.clickOn("[data-testid=reset-confirm]");
  await until("the epoch rose", 15_000, () => (desktopJson().pairing_epoch ?? 0) === epoch0 + 1);
  await until("within 30 s every device and desktop row revoked, a new desktop row", 30_000, () => devices("device").filter((d) => phones.includes(d.device_id)).every((d) => d.revoked_at) && devices("desktop").filter((d) => desktops.includes(d.device_id)).every((d) => d.revoked_at) && live("desktop").length === 1 && !desktops.includes(live("desktop")[0].device_id));
  await settledCredential("the shell holds a new desktop credential", "full", 30_000);
  observe("r.reset_to_full", true);
  // The LAN socket is workerd's own, not held by the shell: it refuses until the restarted workerd binds it.
  const me = await until("the control plane answering on the LAN after the reset", 30_000, async () => {
    const r = await asPhone("/api/me");
    return r.status > 0 && r;
  });
  expect("the phone's next request is 401", me.status === 401, `${me.status}`);
  observe("r.phone_revoked", true);
  // "Revoke and make a new code": the setup window shows a fresh phone code and QR, or the Pair a phone button.
  await until("the setup window offers Pair a phone again", 15_000, async () => (await wd.setup("access")) && !(await wd.has("[data-testid=phone-paired]")) && ((await wd.has("[data-testid=pair-phone]")) || ((await wd.has("[data-testid=phone-code]")) && (await wd.has("[data-testid=phone-qr] svg")))));
  observe("r.pair_offered", true);
}

async function scenarioZ() {
  const runFiles = readdirSync(RUN).filter((n) => !["home", "n2"].includes(n)).map((n) => join(RUN, n));
  const literal = [KEYRING_PW, literals.keyringValue, literals.phoneCookie].filter(Boolean).flatMap((l) => ["--literal", l]);
  const scan = (() => {
    try {
      return sh(join(root, "scripts/secret-scan.sh"), [...literal, ...runFiles, join(DATA, "logs")]);
    } catch (e) {
      return `${e.stdout ?? ""}${e.stderr ?? ""}`;
    }
  })();
  observe("z.literals", `${literal.length / 2} (keyring password${literals.keyringValue ? ", keyring value" : ""}${literals.phoneCookie ? ", phone cookie" : ""})`);
  observe("z.secret_scan", scan.trim().split("\n").at(-1));
  expect("the secret scan finds nothing", /\b0 findings/.test(scan), scan.slice(-400));
}

// ---------- main ----------

await runScenarios({
  scenarios: [["i", scenarioI], ["b", scenarioB], ["p", scenarioP], ["s", scenarioS], ["a", scenarioA], ["v", scenarioV], ["w", scenarioW], ["q", scenarioQ], ["r", scenarioR], ["z", scenarioZ]],
  want,
  tries: (name) => (name === "s" ? tries.s : 1),
  obs,
  out: join(RUN, "observations.json"),
  async setup() {
    await app.setup();
    startTrap();
  },
  finish() {
    if (want("b")) observeTrap("z");
    observe("total_nanousd", nanousd);
    observe("openrouter_calls", openrouterCalls);
    if (nanousd > SPEND_CEILING) fail(`spend ceiling: ${nanousd} nano-USD`);
    if (openrouterCalls) fail(`${openrouterCalls} model calls went to openrouter`);
  },
  async onFailure() {
    await wd.shot("failure").catch(() => {});
    if (phone) await pshot(phone, dirs.screens, "failure-phone");
  },
  async cleanup() {
    await browser?.close().catch(() => {});
    await app.cleanup();
  },
});
