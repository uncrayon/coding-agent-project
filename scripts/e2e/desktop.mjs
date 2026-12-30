// What the desktop acceptance runs (e2e-m5, e2e-m5.1) share: verdict plumbing and the scenario
// runner, /proc readers, a plain HTTP client, the W3C WebDriver calls against tauri-driver, the
// installed app (its files, Xvfb, the driver tree, quit and cleanup), the phone Chromium and the
// file scans. Nothing here reads what the product says about itself.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { chromium } from "playwright";
import { root, sleep, sqlite } from "./lib.mjs";

export class Fail extends Error {}
export class Inconclusive extends Error {}
export const fail = (why) => {
  throw new Fail(why);
};
export const expect = (what, ok, detail = "") => {
  if (!ok) fail(`${what}${detail ? `: ${detail}` : ""}`);
};
/** OBSERVE and GAP lines; both land in `results`, and the PASS line counts the gaps. */
export function observer() {
  const results = [];
  let gaps = 0;
  const observe = (k, v) => {
    console.log(`OBSERVE ${k}: ${v}`);
    results.push([k, v]);
  };
  const gap = (k, v) => {
    console.log(`GAP ${k}: ${v}`);
    results.push([`GAP ${k}`, v]);
    gaps++;
  };
  return { results, observe, gap, gaps: () => gaps };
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

/**
 * Runs `scenarios` ([name, fn] in order, those `want` keeps), then `finish`; prints
 * `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>` and exits non-zero unless PASS. A PASS that printed a
 * GAP ends with `(<n> gaps for the user)`.
 */
export async function runScenarios({ scenarios, want, tries = () => 1, setup, finish, onFailure, cleanup, obs, out }) {
  let verdict = "PASS";
  let reason = "every scenario passed";
  try {
    await setup();
    for (const [name, f] of scenarios) {
      if (!want(name)) continue;
      const t = Date.now();
      console.log(`--- scenario ${name.toUpperCase()}`);
      await f();
      obs.observe(`${name}.tries`, tries(name));
      obs.observe(`${name}.ms`, Date.now() - t);
    }
    await finish?.();
  } catch (e) {
    verdict = e instanceof Inconclusive ? "INCONCLUSIVE" : "FAIL";
    reason = e instanceof Fail || e instanceof Inconclusive ? e.message : e.stack.split("\n").slice(0, 3).join(" | ");
    await onFailure?.().catch(() => {});
  } finally {
    await cleanup();
    writeFileSync(out, JSON.stringify(obs.results, null, 1));
  }
  const n = obs.gaps();
  console.log(`VERDICT: ${verdict} ${reason}${verdict === "PASS" && n ? ` (${n} gaps for the user)` : ""}`);
  process.exit(verdict === "PASS" ? 0 : 1);
}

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
export const envValue = (pid, k) => environ(pid).find((e) => e.startsWith(`${k}=`))?.slice(k.length + 1) ?? null;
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
const fdLink = (pid, fd) => {
  try {
    return readlinkSync(`/proc/${pid}/fd/${fd}`);
  } catch {
    return null;
  }
};
/** Socket inodes among `pid`'s open fds. */
export function socketInodes(pid) {
  const out = new Set();
  try {
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      const m = /^socket:\[(\d+)\]$/.exec(fdLink(pid, fd) ?? "");
      if (m) out.add(m[1]);
    }
  } catch {}
  return out;
}
/** The fd numbers of `pid` that are socket `inode`. */
export function fdsOf(pid, inode) {
  try {
    return readdirSync(`/proc/${pid}/fd`).filter((fd) => fdLink(pid, fd) === `socket:[${inode}]`).map(Number);
  } catch {
    return [];
  }
}
const ipOf = (hex) => (hex.length === 8 ? hex.match(/../g).reverse().map((h) => parseInt(h, 16)).join(".") : `[${hex}]`);
/** Every TCP socket in `state` (hex, "0A" is LISTEN): `{ inode, addr, ip, port, remote }`, from /proc/net/tcp{,6}. */
export function tcpSockets(state = "0A") {
  const out = [];
  for (const f of ["tcp", "tcp6"]) {
    for (const l of (proc("net", f) ?? "").split("\n").slice(1)) {
      const c = l.trim().split(/\s+/);
      if (c.length < 10 || (state && c[3] !== state)) continue;
      const [hex, port] = c[1].split(":");
      const [rhex, rport] = c[2].split(":");
      const ip = ipOf(hex);
      out.push({ inode: c[9], ip, port: parseInt(port, 16), addr: `${ip}:${parseInt(port, 16)}`, remote: `${ipOf(rhex)}:${parseInt(rport, 16)}`, v6: f === "tcp6" });
    }
  }
  return out;
}
export const tcpListeners = () => tcpSockets("0A");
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
/** The live process that holds socket `inode`, or null. */
export function ownerOf(inode) {
  for (const p of pids()) if (socketInodes(p).has(inode)) return p;
  return null;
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
  /**
   * Since 07f49f7 the app has one window, which shows either the task app (`cp://`) or the bundled
   * Settings page (`tauri://`). `setup` leaves it on Settings' `page` ("connections", "computer" or
   * "access"), opened from the task app the way the PWA opens it.
   */
  setup(page) {
    return this.show(`Settings ${page}`, async (at) => {
      if (at.bundled) {
        if (at.view === page) return true;
        await this.exec("location.hash = arguments[0]", [page]);
      } else if (at.task && at.ready) {
        await this.pageFetch("/desktop/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ page }) });
      }
      return false;
    });
  }
  /** Leaves the window on the task app, left from Settings by its own "Back to tasks". */
  main() {
    return this.show("the task app", async (at) => {
      if (at.task) return at.ready;
      // First run has no navigation; it is a view of the same page.
      if (at.view === "onboarding") await this.exec("location.hash = 'connections'");
      else if (at.bundled && at.view) await this.clickOn("[data-testid=open-main]");
      return false;
    });
  }
  /** Runs `step` on where the window is until it returns true. A script or click lost to a navigation is retried. */
  async show(what, step) {
    await this.window(() => true);
    return until(what, 30_000, async () =>
      step(
        await this.exec(
          "const bundled = location.protocol === 'tauri:' || location.hostname === 'tauri.localhost';" +
            "return { bundled, task: location.protocol === 'cp:', view: document.querySelector('[data-testid=setup]')?.dataset.view ?? null," +
            "ready: document.readyState === 'complete' && !!document.querySelector('#app > *') }",
        ),
      ),
    );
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

// ---------- the installed app ----------

export const USER = "alethio-e2e";
const product = JSON.parse(readFileSync(join(root, "product.json"), "utf8"));
export const IDENT = product.identifier;
export const LIB = `/usr/lib/${product.name}`;
export const RES = `${LIB}/resources`;
export const BIN = "/usr/bin/alethio-desktop";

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

/**
 * The .deb's app under one run dir: its files and control plane read from disk, Xvfb on
 * `display`, and the app launched by tauri-driver as alethio-e2e (inside `dbus-run-session` with
 * gnome-keyring unlocked when `keyring` is given, else with no session bus). `env` is added to the
 * app's base environment.
 */
export function desktopApp({ run, port, display, screen, nativePort, lan, env: extraEnv }) {
  const HOME = join(run, "home");
  const XDG_DATA = join(HOME, "Application Data");
  const DATA = join(XDG_DATA, IDENT);
  const XDG_RUN = join(run, "xdg-run");
  const CA = join(run, "ca.crt");
  const TD_PORT = port + 1;
  /** The app without a bus address: the driver's is unset again, so the shell's own override is what keeps it off a bus. */
  const NO_BUS_APP = join(run, "alethio-desktop-no-bus");
  /** dbus-run-session's config: the stock session bus, listening in XDG_RUNTIME_DIR instead of /tmp. */
  const BUS_CONF = join(run, "session-bus.conf");
  const dirs = { logs: join(run, "logs"), screens: join(run, "screens"), phone: join(run, "phone"), n2: join(run, "n2"), probe: join(run, "probe") };
  const spawned = [];
  const wd = new WebDriver(`http://127.0.0.1:${TD_PORT}`, BIN, dirs.screens);
  const state = () => JSON.parse(readFileSync(join(DATA, "run/state.json"), "utf8"));
  const sidecar = (n) => state().sidecars.find((s) => s.name === n);
  const userDb = () => {
    const dir = join(DATA, "cp/control-plane-UserDO");
    const f = readdirSync(dir).find((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite" && sqlite(join(dir, f), "SELECT count(*) AS n FROM sqlite_master WHERE name = 'devices'")[0].n);
    if (!f) throw new Error("no UserDO database yet");
    return join(dir, f);
  };
  const devices = (kind) => sqlite(userDb(), "SELECT device_id, kind, name, credential, created_at, last_seen, revoked_at FROM devices WHERE kind = ? ORDER BY created_at", [kind]);
  const nodeRow = (node) => {
    const r = sqlite(userDb(), "SELECT node, caps, online, last_seen FROM nodes WHERE node = ?", [node])[0];
    return r && { ...r, caps: JSON.parse(r.caps) };
  };
  const app = {
    HOME,
    XDG_DATA,
    DATA,
    XDG_RUN,
    CA,
    TD_PORT,
    dirs,
    spawned,
    wd,
    driver: null,
    busAddr: null,
    display,
    state,
    desktopJson: () => JSON.parse(readFileSync(join(DATA, "desktop.json"), "utf8")),
    sidecar,
    healthy: (n) => sidecar(n)?.state.t === "healthy" && sidecar(n),
    guarded: (guardPid) => children(guardPid).find(alive),
    userDb,
    devices,
    live: (kind) => devices(kind).filter((d) => !d.revoked_at),
    nodeRow,
    harnessStates: (node) => Object.fromEntries((nodeRow(node)?.caps.harnesses ?? []).map((h) => [h.id, h])),
    identity: (data) => sh(`${RES}/bin/alethio-node`, ["identity", "--data", data]).trim(),
    cpUrl: () => `http://127.0.0.1:${state().port}`,
    lanUrl: () => `http://${lan}:${state().port}`,
    asUser: (cmd, args, env, log) => asUser(USER, cmd, args, env, log, spawned),
    /** Every live process that belongs to the product: run from the installed bundle or holding this run's home. */
    productProcs: () =>
      pids().filter((p) => {
        if (p === process.pid || !alive(p)) return false;
        const e = exe(p) ?? "";
        if (e.startsWith(LIB) || e === BIN) return true;
        const c = cmdline(p).join(" ");
        return c.includes(HOME) && !/Xvfb|tauri-driver|WebKitWebDriver/.test(c);
      }),
    appEnv: (path) => ({
      HOME,
      PATH: path,
      LANG: "C.UTF-8",
      DISPLAY: display,
      XDG_DATA_HOME: XDG_DATA,
      XDG_CACHE_HOME: join(HOME, ".cache"),
      XDG_CONFIG_HOME: join(HOME, ".config"),
      XDG_RUNTIME_DIR: XDG_RUN,
      SSL_CERT_FILE: CA,
      ALETHIO_DESKTOP_SHOW_SETUP: "1",
      ...extraEnv,
    }),

    /** A fresh run dir for the app's user, tauri-driver and Xvfb. */
    async setup() {
      try {
        sh("pkill", ["-KILL", "-u", USER]);
      } catch {}
      for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
      mkdirSync(XDG_DATA, { recursive: true });
      mkdirSync(XDG_RUN, { recursive: true, mode: 0o700 });
      copyFileSync(process.env.SSL_CERT_FILE ?? "/etc/ssl/certs/ca-certificates.crt", CA);
      copyFileSync(join(root, ".tools/bin/tauri-driver"), join(run, "tauri-driver"));
      sh("chmod", ["0755", join(run, "tauri-driver")]);
      writeFileSync(NO_BUS_APP, `#!/bin/sh\nunset DBUS_SESSION_BUS_ADDRESS\nexec ${BIN} "$@"\n`, { mode: 0o755 });
      // The e2e's own bus is the user's runtime-dir bus, as on a desktop, so /tmp holds no file of
      // ours and any /tmp/dbus-* is a bus something else started.
      const stock = readFileSync("/usr/share/dbus-1/session.conf", "utf8");
      const conf = stock.replace("<listen>unix:tmpdir=/tmp</listen>", `<listen>unix:dir=${XDG_RUN}</listen>`);
      if (conf === stock) throw new Error("session.conf has no <listen>unix:tmpdir=/tmp</listen> to replace");
      writeFileSync(BUS_CONF, conf, { mode: 0o644 });
      sh("chmod", ["0644", CA]);
      sh("chown", ["-R", `${USER}:${USER}`, HOME, XDG_RUN, dirs.logs, dirs.probe]);
      sh("chmod", ["0777", dirs.logs]);
      const xvfb = spawn("Xvfb", [display, "-screen", "0", screen, "-nolisten", "tcp"], { stdio: "ignore" });
      spawned.push(xvfb);
      await until("Xvfb", 10_000, () => existsSync(`/tmp/.X11-unix/X${display.slice(1)}`));
    },

    /**
     * Starts tauri-driver (the app starts with the WebDriver session, `start`). A previous driver's
     * whole tree goes first: a killed dbus-run-session leaves tauri-driver, its bus and the keyring
     * running, and the next launch would reach that old driver. With `keyring`, `busAddr` is the
     * bus dbus-run-session gave tauri-driver, read from its /proc environ.
     */
    async startDriver(path, { keyring } = {}) {
      if (app.driver) {
        const tree = [app.driver.pid, ...descendants(app.driver.pid)];
        const signal = (s) => tree.filter(alive).forEach((p) => {
          try {
            process.kill(p, s);
          } catch {}
        });
        signal("SIGTERM");
        if (!(await until("the previous driver, bus and keyring gone", 10_000, () => tree.every((p) => !alive(p))).catch(() => false))) {
          signal("SIGKILL");
          await until("the previous driver, bus and keyring killed", 5_000, () => tree.every((p) => !alive(p)));
        }
        await app.driver.exited;
      }
      const td = [join(run, "tauri-driver"), "--port", String(TD_PORT), "--native-port", String(nativePort), "--native-driver", "/usr/bin/WebKitWebDriver"];
      const log = join(dirs.logs, "tauri-driver.log");
      if (keyring) {
        // The password arrives on stdin, so no argv or environ ever holds it.
        const inBus = 'read -r pw; printf %s "$pw" | gnome-keyring-daemon --unlock --components=secrets > /dev/null && unset pw && exec "$@" < /dev/null';
        wd.application = BIN;
        app.driver = asUser(USER, "dbus-run-session", [`--config-file=${BUS_CONF}`, "--", "sh", "-c", inBus, "sh", ...td], app.appEnv(path), log, spawned);
        app.driver.stdin.end(`${keyring}\n`);
      } else {
        // WebKitWebDriver is GLib: with DISPLAY set and no bus address it autolaunches a session bus
        // that outlives the run. The app is still started with the variable unset.
        wd.application = NO_BUS_APP;
        app.driver = asUser(USER, td[0], td.slice(1), { ...app.appEnv(path), DBUS_SESSION_BUS_ADDRESS: "disabled:" }, log, spawned);
      }
      await until("tauri-driver listening", 20_000, () => fetch(`http://127.0.0.1:${TD_PORT}/status`).then((r) => r.ok).catch(() => false));
      const tdPid = [app.driver.pid, ...descendants(app.driver.pid)].find((p) => exe(p) === join(run, "tauri-driver"));
      app.busAddr = tdPid ? envValue(tdPid, "DBUS_SESSION_BUS_ADDRESS") : null;
      if (keyring) expect("tauri-driver runs on the session's bus", !!app.busAddr, `pid ${tdPid}`);
    },
    /** The WebDriver session starts the app; resolves with the shell's pid once both sidecars are healthy. */
    async startApp() {
      await wd.start();
      const shell = await until("run/state.json from a live shell", 60_000, () => alive(state().pid) && exe(state().pid) === BIN && state().pid);
      await until("both sidecars healthy", 90_000, () => app.healthy("workerd") && app.healthy("node"));
      return shell;
    },
    async launch(path, opts) {
      await app.startDriver(path, opts);
      return app.startApp();
    },
    /**
     * Quits the app the way its Quit menu does: SIGTERM runs the same begin_quit (signals.rs).
     * Ending the WebDriver session is no quit, since WebKitWebDriver then kills the browser
     * process outright. Resolves with the product processes still alive after `ms`.
     */
    async quit(ms = 20_000) {
      process.kill(state().pid, "SIGTERM");
      await until("the app quit", ms, () => app.productProcs().length === 0).catch(() => {});
      const left = app.productProcs().map((p) => `${p}:${cmdline(p).join(" ")}`);
      await wd.end();
      return left;
    },
    /**
     * Files under the app's home outside its own directories, those of the e2e's own keyring and
     * desktop session, the libraries' caches, and the two files the user's own Claude Code writes
     * when the node asks it `claude auth status` (docs/CLAUDE-PLAN-LOGIN.md §7). Anything else
     * under ~/.claude still counts.
     */
    filesOutsideAppData(allowed = []) {
      const ok = [DATA, join(HOME, ".cache", IDENT), join(HOME, ".cache/mesa_shader_cache"), join(HOME, ".cache/dconf"), join(HOME, ".cache/gstreamer-1.0"), join(HOME, ".local/share/mime"), ...allowed];
      const claudeCli = [/^\.claude\.json$/, /^\.claude\/backups\/\.claude\.json\.backup\.\d+$/];
      return sh("find", [HOME, "-type", "f"])
        .split("\n")
        .filter(Boolean)
        .filter((f) => !ok.some((a) => f.startsWith(`${a}/`)) && !claudeCli.some((re) => re.test(f.slice(HOME.length + 1))));
    },
    /**
     * Files the app's user created in /tmp since `since`. The user's own Claude Code CLI keeps its
     * IPC sockets in /tmp/cc-socks-<uid> whatever TMPDIR says (a socket path has a length limit);
     * only those sockets are let through, and Xvfb's own.
     */
    tmpFilesSince(since) {
      const ccSocks = `/tmp/cc-socks-${sh("id", ["-u", USER]).trim()}`;
      return sh("find", ["/tmp", "-xdev", "-user", USER, "-newermt", since.toISOString()])
        .split("\n")
        .filter((f) => f && !/^\/tmp\/\.X11-unix|^\/tmp\/\.X\d+-lock/.test(f))
        .filter((f) => !(f === ccSocks || (f.startsWith(`${ccSocks}/`) && statSync(f, { throwIfNoEntry: false })?.isSocket())));
    },
    /** Session-bus files of the app's user (`~/.dbus/session-bus/*`, `/tmp/dbus-*`) and its live `dbus-daemon`s. */
    strayBus() {
      const files = spawnSync("find", [HOME, "/tmp", "-maxdepth", "3", "-user", USER, "(", "-path", "*/.dbus/session-bus/*", "-o", "-name", "dbus-*", ")"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
      const daemons = spawnSync("pgrep", ["-a", "-u", USER, "-x", "dbus-daemon"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
      return { files, daemons };
    },
    /** Stops the app, the drivers, the bus, the keyring, Xvfb and everything else the e2e spawned. */
    async cleanup() {
      await wd.end().catch(() => {});
      for (const p of app.productProcs()) {
        try {
          process.kill(p, "SIGKILL");
        } catch {}
      }
      for (const p of spawned) if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
      try {
        sh("pkill", ["-KILL", "-u", USER]);
      } catch {}
    },
  };
  return app;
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
  pg.on("websocket", (ws) => {
    appendFileSync(log, `ws open ${ws.url()}\n`);
    ws.on("socketerror", (e) => appendFileSync(log, `ws error ${e}\n`));
    ws.on("close", () => appendFileSync(log, `ws close ${ws.url()}\n`));
  });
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
