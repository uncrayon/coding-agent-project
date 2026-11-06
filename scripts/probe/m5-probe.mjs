#!/usr/bin/env node
// P0 of docs/M5-PLAN.md §5, Linux half: the sixteen [P0] facts settled by running the thing in this
// container. Results are cached per part in .probe/m5/results/<part>.json; --fresh <part,...>
// reruns a part, --only <part,...> runs just those. Builds go into .probe/m5/ and are deleted by
// the `cleanup` part at the end. The macOS half is scripts/ci-mac.sh --probe, which calls this
// script with --doc --mac <dir> to fold the runner's results into docs/M5-P0.md.
//
//   node scripts/probe/m5-probe.mjs --all [--fresh tauri,webview] [--only claude]
//   node scripts/probe/m5-probe.mjs --doc [--mac .probe/m5/ci/<id>]
//
// Budget: at most 4 deepseek-flash turns (row 6 spends one), no OpenRouter call.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { inflateSync } from "node:zlib";
import { parseArgs } from "node:util";
import { MODEL, Rpc, codexToml, root, sleep, startLine } from "./m3-lib.mjs";
import { WebDriver } from "./m5/wd.mjs";
import { evaluate, macRows } from "./m5/outcomes.mjs";

const { values: opt } = parseArgs({
  options: {
    all: { type: "boolean", default: false },
    doc: { type: "boolean", default: false },
    mac: { type: "string", default: "" },
    fresh: { type: "string", default: "" },
    only: { type: "string", default: "" },
  },
});
if (!opt.all && !opt.doc) {
  console.error("usage: m5-probe.mjs --all [--fresh <part,...>] [--only <part,...>] | --doc [--mac <dir>]");
  process.exit(2);
}

const base = join(root, ".probe/m5");
const resultsDir = join(base, "results");
const logs = join(base, "logs");
mkdirSync(resultsDir, { recursive: true });
mkdirSync(logs, { recursive: true });
const fresh = new Set(opt.fresh.split(",").filter(Boolean));
const only = new Set(opt.only.split(",").filter(Boolean));
const TURN_BUDGET = 4;
const USER = "alethio-e2e";
const TOOLS = JSON.parse(readFileSync(join(root, "scripts/e2e/tools.json"), "utf8"));
const TBIN = join(base, "tools/bin");
const TAURI = join(base, "cli/node_modules/.bin/tauri");
const HELLO = join(root, "scripts/probe/m5/tauri-hello");
const HELLO_TARGET = join(base, "target-hello");
const HELLO_ID = "dev.alethio.probe.hello";
const NODE_LINUX = { version: "v22.23.4", file: "node-v22.23.4-linux-x64.tar.xz", sha256: "1805bcd35e6815559bd2eb97db438d3fdb0eb3a5e6a977b7c1badca76337e9ce" };
const SDK = { package: "@anthropic-ai/claude-agent-sdk", version: "0.3.316" };
const CLAUDE_CLI = "/opt/node22/bin/claude";
const PATHX = `${TBIN}:${process.env.PATH}`;
let turns = 0;
const rnd = (n = 4) => randomBytes(n).toString("hex");
const df = () => Number(execFileSync("df", ["-B1", "--output=avail", "/"], { encoding: "utf8" }).split("\n")[1]) / 1e9;
const du = (p) => (existsSync(p) ? Number(execFileSync("du", ["-sb", p], { encoding: "utf8" }).split(/\s/)[0]) / 1e9 : 0);
const gb = (n) => Math.round(n * 100) / 100;
const tail = (s, n = 1500) => String(s ?? "").slice(-n);
const sh = (cmd, args, o = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 256 << 20, timeout: o.timeout ?? 1_800_000, cwd: o.cwd ?? root, env: o.env ?? { ...process.env, PATH: PATHX }, input: o.input });
  return { code: r.status, signal: r.signal, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
const timed = (cmd, args, o) => {
  const t0 = Date.now();
  const r = sh(cmd, args, o);
  return { ...r, ms: Date.now() - t0 };
};

async function cached(part, fn) {
  const file = join(resultsDir, `${part}.json`);
  if (only.size && !only.has(part)) return existsSync(file) ? { ...JSON.parse(readFileSync(file, "utf8")), cached: true } : { part, skipped: true };
  if (existsSync(file) && !fresh.has(part)) return { ...JSON.parse(readFileSync(file, "utf8")), cached: true };
  const before = turns;
  console.error(`[m5-probe] ${part}`);
  let r;
  try {
    r = { part, at: new Date().toISOString(), ...(await fn()) };
  } catch (e) {
    r = { part, at: new Date().toISOString(), error: String(e?.stack ?? e).slice(0, 3000) };
  }
  r.turns_spent = turns - before;
  writeFileSync(file, JSON.stringify(r, null, 2));
  return r;
}
const load = (part) => {
  const f = join(resultsDir, `${part}.json`);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
};

// ---------- the non-root user ----------

function ensureUser() {
  if (sh("id", ["-u", USER]).code !== 0) execFileSync("useradd", ["-m", "-s", "/bin/bash", USER]);
  return { uid: Number(sh("id", ["-u", USER]).out), home: `/home/${USER}` };
}
/** A fresh directory owned by the e2e user. */
function userDir(path) {
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
  execFileSync("chown", ["-R", `${USER}:${USER}`, path]);
  return path;
}
/** Runs `cmd` as the e2e user with exactly `env` (runuser adds HOME, SHELL, USER, LOGNAME; HOME is set back by `env`). */
function spawnAs(cmd, args, env, o = {}) {
  return spawn("/usr/sbin/runuser", ["-u", USER, "--", "env", `HOME=${env.HOME}`, cmd, ...args], { env, stdio: o.stdio ?? ["pipe", "pipe", "pipe"], detached: true, cwd: o.cwd ?? "/" });
}
function shAs(cmd, args, env, o = {}) {
  const r = spawnSync("/usr/sbin/runuser", ["-u", USER, "--", "env", `HOME=${env.HOME}`, cmd, ...args], { env, encoding: "utf8", timeout: o.timeout ?? 120_000, cwd: o.cwd ?? "/", maxBuffer: 64 << 20 });
  return { code: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}
const killTree = (child) => {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {}
};
const proxyEnv = () => Object.fromEntries(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
function userCa() {
  const dir = "/tmp/alethio-p0";
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o755);
  const ca = join(dir, "ca-bundle.crt");
  cpSync(process.env.SSL_CERT_FILE ?? "/etc/ssl/certs/ca-certificates.crt", ca);
  chmodSync(ca, 0o644);
  return ca;
}

// ---------- row 0: tools ----------

async function tools() {
  const apt = TOOLS.apt.map((p) => ({ ...p, installed: sh("dpkg-query", ["-W", "-f=${Version}", p.package]).out }));
  const missing = apt.filter((p) => p.installed !== p.version);
  if (missing.length) execFileSync("apt-get", ["install", "-y", "--no-install-recommends", ...missing.map((p) => `${p.package}=${p.version}`)], { stdio: "ignore", env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" } });
  for (const [bin, spec] of [["tauri-driver", "tauri-driver@2.1.0"], ["cargo-zigbuild", "cargo-zigbuild@0.24.0"]]) {
    if (!existsSync(join(TBIN, bin))) execFileSync("cargo", ["install", "--locked", "--root", join(base, "tools"), spec], { stdio: "ignore" });
  }
  const venv = join(base, "tools/zigvenv");
  if (!existsSync(join(venv, "bin/python"))) {
    execFileSync("python3", ["-m", "venv", venv]);
    execFileSync(join(venv, "bin/pip"), ["install", "-q", "ziglang==0.17.0"]);
  }
  if (!existsSync(join(TBIN, "zig"))) writeFileSync(join(TBIN, "zig"), `#!/bin/sh\nexec ${join(venv, "bin/python")} -m ziglang "$@"\n`, { mode: 0o755 });
  if (!existsSync(TAURI)) {
    mkdirSync(join(base, "cli"), { recursive: true });
    writeFileSync(join(base, "cli/package.json"), '{"private":true}');
    execFileSync("npm", ["install", "--no-audit", "--no-fund", "@tauri-apps/cli@2.12.4"], { cwd: join(base, "cli"), stdio: "ignore" });
  }
  execFileSync("rustup", ["target", "add", ...TOOLS.rustup_targets], { stdio: "ignore" });
  return {
    apt: apt.map((p) => `${p.package}=${sh("dpkg-query", ["-W", "-f=${Version}", p.package]).out}`),
    tauri_driver: sh(join(TBIN, "tauri-driver"), ["--help"]).out.split("\n")[0] || "installed",
    cargo_zigbuild: sh(join(TBIN, "cargo-zigbuild"), ["-V"]).out,
    zig: sh(join(TBIN, "zig"), ["version"]).out,
    tauri_cli: sh(TAURI, ["-V"]).out,
    webkit_driver: sh("WebKitWebDriver", ["--version"]).out,
    rustup_targets: sh("rustup", ["target", "list", "--installed"]).out.split("\n"),
  };
}

// ---------- row 1: Tauri build, .deb, config merge ----------

const helloBuild = (extra, env = {}) => timed(TAURI, ["build", "--bundles", "deb", ...extra, "--", "--locked"], { cwd: HELLO, env: { ...process.env, PATH: PATHX, CARGO_TARGET_DIR: HELLO_TARGET, ...env } });
const debOf = (name) => join(HELLO_TARGET, `release/bundle/deb/${name}_0.1.0_amd64.deb`);
function helloLine(bin, env = {}) {
  const r = sh("xvfb-run", ["-a", bin], { env: { ...process.env, PROBE_EXIT_AFTER_MS: "1500", ...env }, timeout: 30_000 });
  return r.out.split("\n").find((l) => l.startsWith("HELLO")) ?? null;
}

async function tauri() {
  rmSync(HELLO_TARGET, { recursive: true, force: true });
  const free0 = df();
  const cold = helloBuild([]);
  writeFileSync(join(logs, "tauri-cold.log"), `${cold.out}\n${cold.err}`);
  if (cold.code !== 0) return { build: "fail", err: tail(cold.err) };
  const target_gb = gb(du(HELLO_TARGET));
  const deb = debOf("tauri-hello");
  const r = { build: "ok", cold_ms: cold.ms, target_gb, disk_used_gb: gb(free0 - df()), deb: "ok", deb_mb: Math.round(statSync(deb).size / 1e5) / 10, deb_package: sh("dpkg-deb", ["-f", deb, "Package"]).out, deb_files: sh("dpkg-deb", ["-c", deb]).out.split("\n").map((l) => l.split(/\s+/).at(-1)) };
  r.hello_default = helloLine(join(HELLO_TARGET, "release/tauri-hello"));
  const merge = { productName: "probe-merged", identifier: "dev.alethio.probe.merged" };
  const envB = helloBuild([], { TAURI_CONFIG: JSON.stringify(merge) });
  r.env_merge = { ms: envB.ms, code: envB.code, deb_package: existsSync(debOf("probe-merged")) ? "probe-merged" : sh("dpkg-deb", ["-f", deb, "Package"]).out, hello: helloLine(join(HELLO_TARGET, "release/tauri-hello")) };
  rmSync(join(HELLO_TARGET, "release/bundle"), { recursive: true, force: true });
  const confFile = join(base, "tauri.product.json");
  writeFileSync(confFile, JSON.stringify(merge));
  const fileB = helloBuild(["--config", confFile]);
  r.file_merge = { ms: fileB.ms, code: fileB.code, deb_package: existsSync(debOf("probe-merged")) ? sh("dpkg-deb", ["-f", debOf("probe-merged"), "Package"]).out : null, hello: helloLine(join(HELLO_TARGET, "release/probe-merged")) ?? helloLine(join(HELLO_TARGET, "release/tauri-hello")) };
  rmSync(join(HELLO_TARGET, "release/bundle"), { recursive: true, force: true });
  const again = helloBuild([]);
  r.rebuild_default_ms = again.ms;
  r.hello_after = helloLine(join(HELLO_TARGET, "release/tauri-hello"));
  r.conf_merge = r.env_merge.deb_package === "probe-merged" && /dev.alethio.probe.merged/.test(r.env_merge.hello ?? "") ? "env" : r.file_merge.deb_package === "probe-merged" && /dev.alethio.probe.merged/.test(r.file_merge.hello ?? "") ? "file" : "none";
  r.deb_path = relative(root, deb);
  return r;
}

// ---------- rows 2 to 5: WebKitGTK under Xvfb, cookie, data dirs, IPC ----------

/** Counts distinct byte values in a PNG's inflated image data: a blank frame has a handful. */
function pngVariety(b64) {
  const buf = Buffer.from(b64, "base64");
  const parts = [];
  for (let o = 8; o < buf.length; ) {
    const len = buf.readUInt32BE(o);
    const type = buf.toString("latin1", o + 4, o + 8);
    if (type === "IDAT") parts.push(buf.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const seen = new Set();
  for (let i = 0; i < raw.length; i += 7) seen.add(raw[i]);
  return { bytes: buf.length, distinct: seen.size };
}
function listFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => !d.isDirectory()).map((d) => join(d.parentPath ?? d.path, d.name));
}

async function webview() {
  const tr = load("tauri");
  if (!tr?.deb_path) throw new Error("run the tauri part first");
  const u = ensureUser();
  execFileSync("apt-get", ["install", "-y", "--reinstall", join(root, tr.deb_path)], { stdio: "ignore", env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" } });
  const app = "/usr/bin/tauri-hello";
  const home = userDir(join(u.home, `p0-${rnd()}`));
  const xdg = { XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"), XDG_CONFIG_HOME: join(home, ".config") };
  const dataDir = join(xdg.XDG_DATA_HOME, HELLO_ID, "webview");
  const stamp = join("/tmp", `alethio-p0-stamp-${rnd()}`);
  writeFileSync(stamp, "");
  const homeBefore = new Set(listFiles(home));
  const pageLog = join(base, "logs/pages.jsonl");
  const server = await startLine(process.execPath, [join(root, "scripts/probe/m5/page-server.mjs"), "--log", pageLog], { ...process.env }, /LISTENING (\d+)/);
  const port = server.port;
  const display = ":87";
  const xvfb = spawnAs("Xvfb", [display, "-screen", "0", "1280x1024x24", "-nolisten", "tcp"], { HOME: home, PATH: "/usr/bin:/bin" }, { stdio: "ignore" });
  await sleep(1500);
  const out = { display, port, home: home.replace(u.home, "~"), data_dir: relative(home, dataDir) };
  const ENV_SETS = [[], ["WEBKIT_DISABLE_DMABUF_RENDERER=1"], ["WEBKIT_DISABLE_DMABUF_RENDERER=1", "LIBGL_ALWAYS_SOFTWARE=1"], ["WEBKIT_DISABLE_DMABUF_RENDERER=1", "LIBGL_ALWAYS_SOFTWARE=1", "WEBKIT_DISABLE_COMPOSITING_MODE=1"]];
  let driverPort = 4600;
  const startDriver = async (extraEnv) => {
    const p = driverPort++;
    const env = { HOME: home, PATH: "/usr/bin:/bin", DISPLAY: display, LANG: "C.UTF-8", ...xdg, PROBE_PORT: String(port), PROBE_DATA_DIR: dataDir, ...extraEnv };
    const child = spawnAs(join(TBIN, "tauri-driver"), ["--port", String(p), "--native-port", String(p + 100), "--native-driver", "/usr/bin/WebKitWebDriver"], env, { stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    child.stdout.on("data", (d) => (log += d));
    child.stderr.on("data", (d) => (log += d));
    const wd = new WebDriver(`http://127.0.0.1:${p}`);
    await wd.until(async () => (await fetch(`http://127.0.0.1:${p}/status`)).ok, 15_000);
    return { child, wd, log: () => log };
  };
  const classify = async (wd) => {
    const map = {};
    await wd.until(async () => (await wd.handles()).length >= 3, 15_000);
    for (const h of await wd.handles()) {
      await wd.switchTo(h);
      const [proto, search] = await wd.exec("return [location.protocol, location.search]");
      map[proto === "http:" ? "remote" : search === "?w=2" ? "uncapable" : "local"] = h;
    }
    return map;
  };
  const invokeIn = async (wd, handle, cmd = "ping") => {
    await wd.switchTo(handle);
    return wd.execAsync(
      `const done = arguments[arguments.length - 1]; const i = window.__TAURI_INTERNALS__;
       if (!i || typeof i.invoke !== "function") return done("absent");
       i.invoke(${JSON.stringify(cmd)}).then((v) => done("ok:" + v), (e) => done("err:" + String(e && (e.message || e))));
       setTimeout(() => done("timeout"), 5000);`,
    );
  };
  const remoteDone = async (wd, handle) => {
    await wd.switchTo(handle);
    return wd.until(async () => {
      const st = await wd.exec("const o = document.getElementById('out'); return o && o.dataset.state === 'done' ? { before: o.dataset.before, after: o.dataset.after, ipc: o.dataset.ipc } : null");
      return st;
    }, 20_000);
  };
  const cleanups = [];
  try {
    // Row 2: render and drive, trying the environment sets in order.
    let session = null;
    for (const set of ENV_SETS) {
      const extra = Object.fromEntries(set.map((kv) => kv.split("=")));
      const d = await startDriver(extra);
      try {
        await d.wd.start(app);
        const wins = await classify(d.wd);
        await d.wd.switchTo(wins.local);
        const field = await d.wd.find("#field");
        await d.wd.type(field, "abc");
        await d.wd.click(await d.wd.find("#btn"));
        const text = await d.wd.text(await d.wd.find("#out"));
        const where = await d.wd.attr(await d.wd.find("#out"), "data-where");
        const two = await d.wd.exec("return 1 + 1");
        const shot = pngVariety(await d.wd.screenshot());
        writeFileSync(join(logs, `webview-${set.length}.png`), Buffer.from(await d.wd.screenshot(), "base64"));
        const rendered = text === "clicked:abc" && two === 2 && shot.distinct > 8;
        out.render = { env: set, windows: Object.keys(wins), text, where, script: two, screenshot: shot, rendered };
        if (rendered) {
          session = d;
          break;
        }
        await d.wd.quit();
      } catch (e) {
        out.render = { env: set, error: String(e.message ?? e).slice(0, 400), log: tail(d.log(), 600) };
        await d.wd.quit();
      }
      killTree(d.child);
    }
    if (!session) return { ...out, webkit_xvfb: "fail" };
    out.webkit_xvfb = "ok";
    const envSet = Object.fromEntries(out.render.env.map((kv) => kv.split("=")));
    out.webkit_env = out.render.env;
    // Row 3 and row 5 (normal capability), first launch.
    const wins = await classify(session.wd);
    out.cookie = { ip: { first: await remoteDone(session.wd, wins.remote) } };
    out.ipc_remote_internals = out.cookie.ip.first.ipc;
    out.ipc = { normal: { local: await invokeIn(session.wd, wins.local), uncapable: await invokeIn(session.wd, wins.uncapable), remote: await invokeIn(session.wd, wins.remote) } };
    await session.wd.switchTo(wins.local);
    out.local_origin = await session.wd.exec("return location.origin");
    await session.wd.exec(`location.href = "http://127.0.0.1:${port}/nav"`);
    await sleep(1500);
    out.ipc.normal.navigated = await invokeIn(session.wd, wins.local);
    await session.wd.quit();
    killTree(session.child);
    // Row 3, second launch: is the cookie kept, and where.
    const d2 = await startDriver(envSet);
    await d2.wd.start(app);
    out.cookie.ip.second = await remoteDone(d2.wd, (await classify(d2.wd)).remote);
    await d2.wd.quit();
    killTree(d2.child);
    // The same on localhost.
    for (const k of [0, 1]) {
      const d = await startDriver({ ...envSet, PROBE_HOST: "localhost" });
      await d.wd.start(app);
      out.cookie.localhost ??= {};
      out.cookie.localhost[k ? "second" : "first"] = await remoteDone(d.wd, (await classify(d.wd)).remote);
      await d.wd.quit();
      killTree(d.child);
    }
    const files = listFiles(dataDir);
    out.cookie.store_files = files.map((f) => relative(home, f));
    // WebKitGTK writes the Mozilla cookies.txt text format here; values are masked.
    out.cookie.stores = files.filter((f) => /\/cookies(\.sqlite)?$/.test(f)).map((f) => ({
      path: relative(home, f),
      format: sh("file", ["-b", f]).out,
      rows: readFileSync(f, "utf8").split("\n").filter((l) => l.trim() && !/^# /.test(l)).map((l) => {
        const [host, , path, secure, , name, , samesite] = l.split("\t");
        return { host: host.replace(/^#HttpOnly_/, ""), http_only: host.startsWith("#HttpOnly_"), path, secure, name, samesite };
      }),
    }));
    // Row 5 with the capability widened: only the guard refuses; with the guard off, the control.
    for (const [name, extra] of [["guard_only", { PROBE_WIDEN: "1" }], ["control", { PROBE_WIDEN: "1", PROBE_NO_GUARD: "1" }]]) {
      const d = await startDriver({ ...envSet, ...extra });
      await d.wd.start(app);
      const wsx = await classify(d.wd);
      const res = {};
      for (const k of ["local", "uncapable", "remote"]) res[k] = await invokeIn(d.wd, wsx[k]);
      await d.wd.switchTo(wsx.local);
      await d.wd.exec(`location.href = "http://127.0.0.1:${port}/nav"`);
      await sleep(1500);
      res.navigated = await invokeIn(d.wd, wsx.local);
      out.ipc[name] = res;
      await d.wd.quit();
      killTree(d.child);
    }
    // Row 4: every new file under $HOME, and new files elsewhere owned by the user.
    await sleep(1000);
    const added = listFiles(home).filter((f) => !homeBefore.has(f)).map((f) => relative(home, f));
    const allowed = [relative(home, join(xdg.XDG_DATA_HOME, HELLO_ID)), relative(home, join(xdg.XDG_CACHE_HOME, HELLO_ID))];
    out.dirs = {
      allowed,
      outside_allowed: added.filter((f) => !allowed.some((a) => f === a || f.startsWith(`${a}/`))),
      top: [...new Set(added.map((f) => f.split("/").slice(0, 3).join("/")))],
      tmp_owned: sh("find", ["/tmp", "/var/tmp", "-xdev", "-newer", stamp, "-user", USER]).out.split("\n").filter(Boolean),
      count: added.length,
    };
  } finally {
    for (const c of cleanups) c();
    killTree(xvfb);
    server.child.kill();
    rmSync(stamp, { force: true });
    sh("apt-get", ["remove", "-y", "tauri-hello"], { env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" } });
  }
  return out;
}

// ---------- row 6: Claude Code from a fetched SDK ----------

function lockIntegrity(pkg, version) {
  const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
  const m = new RegExp(`\\n  '${pkg.replace("/", "\\/")}@${version.replaceAll(".", "\\.")}':\\n    resolution: \\{integrity: (sha512-[A-Za-z0-9+/=]+)\\}`).exec(lock);
  if (!m) throw new Error(`no integrity for ${pkg}@${version} in pnpm-lock.yaml`);
  return m[1];
}
const deployTree = (h, dir) => {
  rmSync(dir, { recursive: true, force: true });
  const r = sh("pnpm", ["--filter", `@alethio/harness-${h}`, "deploy", "--legacy", "--prod", dir]);
  if (r.code !== 0) throw new Error(`deploy ${h}: ${tail(r.err)}`);
  return dir;
};
/** Removes every @anthropic-ai/claude-agent-sdk* package (the SDK and its platform packages); returns the SDK's slot. */
function stripSdk(tree) {
  const pnpmDir = join(tree, "node_modules/.pnpm");
  const adapterSlot = readdirSync(pnpmDir).find((d) => d.startsWith("@agentclientprotocol+claude-agent-acp@"));
  const link = join(pnpmDir, adapterSlot, "node_modules/@anthropic-ai/claude-agent-sdk");
  const target = join(join(link, ".."), readlinkSync(link));
  const removed = [];
  for (const d of readdirSync(pnpmDir).filter((d) => /^@anthropic-ai\+claude-agent-sdk-/.test(d))) {
    rmSync(join(pnpmDir, d), { recursive: true, force: true });
    removed.push(`.pnpm/${d}`);
  }
  const sdkScope = join(target, "..");
  for (const d of readdirSync(sdkScope).filter((d) => d.startsWith("claude-agent-sdk"))) {
    rmSync(join(sdkScope, d), { recursive: true, force: true });
    removed.push(relative(tree, join(sdkScope, d)));
  }
  const leftovers = sh("find", [tree, "(", "-path", "*@anthropic-ai/claude-agent-sdk*", "-o", "-name", "claude", "-o", "-name", "cli.js", ")", "-not", "-type", "l"]).out.split("\n").filter(Boolean).map((p) => relative(tree, p));
  const licence = sh("grep", ["-rlF", "--include=*", "© Anthropic PBC. All rights reserved", tree]).out.split("\n").filter(Boolean).map((p) => relative(tree, p));
  return { sdk_dir: relative(tree, target), removed, leftovers, licence_hits: licence };
}
async function fetchSdk(destDir) {
  const integrity = lockIntegrity(SDK.package, SDK.version);
  const url = `https://registry.npmjs.org/${SDK.package}/-/claude-agent-sdk-${SDK.version}.tgz`;
  const tgz = join(base, `claude-agent-sdk-${SDK.version}.tgz`);
  const t0 = Date.now();
  execFileSync("curl", ["-fsSL", "-o", tgz, url]);
  const got = `sha512-${createHash("sha512").update(readFileSync(tgz)).digest("base64")}`;
  if (got !== integrity) throw new Error(`integrity mismatch: ${got} != ${integrity}`);
  mkdirSync(destDir, { recursive: true });
  execFileSync("tar", ["-xzf", tgz, "-C", destDir, "--strip-components=1"]);
  return { url, integrity, ms: Date.now() - t0, bytes: statSync(tgz).size };
}
function claudeEnv(home, local, extra = {}) {
  return {
    PATH: `/opt/node22/bin:/usr/bin:/bin`,
    LANG: "C.UTF-8",
    HOME: home,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    ANTHROPIC_BASE_URL: `${local}/anthropic`,
    ANTHROPIC_AUTH_TOKEN: `p0-${rnd(8)}`,
    ANTHROPIC_MODEL: MODEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL: MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL: MODEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: MODEL,
    ANTHROPIC_SMALL_FAST_MODEL: MODEL,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    TERM: "dumb",
    ...extra,
  };
}
/** pids whose exe is the Claude Code CLI, read from /proc. */
function claudePids() {
  const real = sh("readlink", ["-f", CLAUDE_CLI]).out;
  return readdirSync("/proc").filter((d) => /^\d+$/.test(d)).filter((pid) => {
    try {
      return readlinkSync(`/proc/${pid}/exe`) === real;
    } catch {
      return false;
    }
  });
}
async function acpSession(entry, env, cwd, { prompt = null, meta = null } = {}) {
  const child = spawn(process.execPath, entry, { env, cwd, stdio: ["pipe", "pipe", "pipe"], detached: true });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const rpc = new Rpc(child, join(logs, `acp-${rnd()}.jsonl`));
  rpc.handlers["session/request_permission"] = async (p) => ({ outcome: { outcome: "selected", optionId: p.options.find((o) => o.kind?.startsWith("allow"))?.optionId ?? p.options[0].optionId } });
  const text = [];
  rpc.listeners.push((m) => {
    const u = m.params?.update;
    if (m.method === "session/update" && u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text.push(u.content.text);
  });
  const r = { };
  const before = new Set(claudePids());
  const seen = new Set();
  const watch = setInterval(() => {
    for (const p of claudePids()) if (!before.has(p)) seen.add(p);
  }, 100);
  try {
    r.initialize = await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60_000).then((v) => ({ ok: true, agent: v.agentInfo ?? null }), (e) => ({ ok: false, error: e.message }));
    const t0 = Date.now();
    r.session_new = await rpc.request("session/new", { cwd, mcpServers: [], ...(meta ? { _meta: meta } : {}) }, 90_000).then((v) => ({ ok: true, id: v.sessionId, ms: Date.now() - t0 }), (e) => ({ ok: false, error: e.message, data: e.rpc?.data ?? null }));
    await sleep(1500);
    r.cli_during_session_new = seen.size;
    if (prompt && r.session_new.ok) {
      turns++;
      if (turns > TURN_BUDGET) throw new Error("turn budget exceeded");
      r.prompt = await rpc.request("session/prompt", { sessionId: r.session_new.id, prompt: [{ type: "text", text: prompt }] }, 180_000).then((v) => ({ ok: true, stop: v.stopReason, text: text.join("").trim().slice(0, 80) }), (e) => ({ ok: false, error: e.message.slice(0, 400) }));
    }
  } finally {
    clearInterval(watch);
    r.cli_seen = seen.size;
    r.stderr = tail(err, 600);
    killTree(child);
  }
  return r;
}
const CLAUDE_ENTRY = (tree) => [join(tree, "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js")];
const CLAUDE_META = { claudeCode: { options: { strictMcpConfig: true, effort: "low" } } };

async function claude() {
  const tree = deployTree("claude-code", join(base, "trees/claude-code"));
  const strip = stripSdk(tree);
  const base_mb = Math.round(du(tree) * 1000);
  const fetched = await fetchSdk(join(tree, strip.sdk_dir));
  const manifest = JSON.parse(readFileSync(join(tree, strip.sdk_dir, "manifest.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(tree, strip.sdk_dir, "package.json"), "utf8"));
  const cliVersion = sh(CLAUDE_CLI, ["--version"]).out;
  const proxyLog = join(logs, "claude-proxy.jsonl");
  const proxy = await startLine(process.execPath, [join(root, "scripts/probe/record-proxy.mjs"), "--log", proxyLog], { ...process.env, NODE_USE_ENV_PROXY: "1", NODE_NO_WARNINGS: "1" }, /LISTENING (\d+)/);
  const local = `http://127.0.0.1:${proxy.port}`;
  const cwd = join(base, "claude-work");
  rmSync(cwd, { recursive: true, force: true });
  mkdirSync(cwd, { recursive: true });
  const home = join(base, "claude-home");
  let withExec, unset;
  try {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    withExec = await acpSession(CLAUDE_ENTRY(tree), claudeEnv(home, local, { CLAUDE_CODE_EXECUTABLE: CLAUDE_CLI }), cwd, { prompt: "Reply with the single word OK.", meta: CLAUDE_META });
    rmSync(home, { recursive: true, force: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    unset = await acpSession(CLAUDE_ENTRY(tree), claudeEnv(home, local), cwd, { meta: CLAUDE_META });
    if (unset.session_new.ok) {
      // session/new may defer the CLI; a prompt is where a missing executable must surface. No model call can happen without a CLI.
      const again = await acpSession(CLAUDE_ENTRY(tree), claudeEnv(home, local), cwd, { meta: CLAUDE_META, prompt: "Reply with the single word OK." });
      turns--;
      unset.prompt = again.prompt;
      unset.cli_seen_prompt = again.cli_seen;
    }
  } finally {
    proxy.child.kill();
  }
  const calls = existsSync(proxyLog) ? readFileSync(proxyLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const unsetError = [unset.session_new.error, unset.prompt?.error, JSON.stringify(unset.session_new.data ?? "")].filter(Boolean).join(" | ");
  return {
    tree: relative(root, tree),
    strip,
    base_mb,
    fetched,
    sdk_version: pkg.version,
    floor: manifest.version,
    claude_code_version_field: pkg.claudeCodeVersion,
    ceiling: `${Number(manifest.version.split(".")[0]) + 1}.0.0`,
    cli_version: cliVersion,
    with_exec: withExec,
    unset,
    unset_result: unset.session_new.ok && unset.prompt?.ok ? "succeeds" : "fails",
    unset_error: unsetError.slice(0, 600),
    unset_names_executable: /executable|claude|not found|ENOENT|native binary/i.test(unsetError),
    model_calls: calls.filter((c) => c.method === "POST").map((c) => ({ path: c.path, status: c.status ?? c.upstream_status ?? null, model: c.model ?? null })),
    session_new_spawns_cli: withExec.cli_during_session_new > 0 ? "yes" : "no",
  };
}

// ---------- row 7: read-only trees as the e2e user ----------

async function nodeRuntime() {
  const dir = join(base, "node-runtime");
  const tarball = join(base, NODE_LINUX.file);
  if (!existsSync(tarball)) execFileSync("curl", ["-fsSL", "-o", tarball, `https://nodejs.org/dist/${NODE_LINUX.version}/${NODE_LINUX.file}`]);
  const sha = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  if (sha !== NODE_LINUX.sha256) throw new Error(`node tarball ${sha} != ${NODE_LINUX.sha256}`);
  if (!existsSync(join(dir, "bin/node"))) {
    mkdirSync(dir, { recursive: true });
    execFileSync("tar", ["-xJf", tarball, "-C", dir, "--strip-components=1"]);
  }
  return { dir, bin: join(dir, "bin/node"), sha256: sha };
}
const ENTRY = {
  codex: (t) => [join(t, "node_modules/@agentclientprotocol/codex-acp/dist/index.js")],
  pi: (t) => [join(t, "node_modules/pi-acp/dist/index.js")],
  dsh: (t) => [join(t, "node_modules/@deepseek-ai/dsh/lib/bin.js"), "--profile", "acp"],
  "claude-code": CLAUDE_ENTRY,
};
function harnessEnv(h, t, home, nodeDir, local) {
  const env = { PATH: `${nodeDir}/bin:/usr/bin:/bin`, HOME: home, LANG: "C.UTF-8", TMPDIR: join(home, "tmp"), NO_PROXY: "127.0.0.1,localhost" };
  if (h === "codex") Object.assign(env, { CODEX_HOME: join(home, ".codex"), ALETHIO_GATEWAY_TOKEN: "p0", NO_BROWSER: "1", INITIAL_AGENT_MODE: "workspace-write" });
  if (h === "dsh") Object.assign(env, { DSH_HOME: join(home, ".dsh"), DSH_AGENTS_HOME: join(home, ".agents"), DSH_TELEMETRY_DISABLED: "1", DEEPSEEK_BASE_URL: `${local}/anthropic`, DEEPSEEK_API_KEY: "p0" });
  if (h === "pi") Object.assign(env, { PI_ACP_PI_COMMAND: join(t, "node_modules/.bin/pi"), ALETHIO_GATEWAY_TOKEN: "p0" });
  if (h === "claude-code") Object.assign(env, claudeEnv(home, local, { CLAUDE_CODE_EXECUTABLE: CLAUDE_CLI, PATH: env.PATH }));
  return env;
}
function homeFiles(h, home, local, cwd) {
  const files = { codex: [[".codex/config.toml", codexToml({ local, effort: "low" })]], pi: [[".pi/agent/models.json", JSON.stringify({ providers: { alethio: { baseUrl: `${local}/openai/v1`, api: "openai-responses", apiKey: "$ALETHIO_GATEWAY_TOKEN", models: [{ id: MODEL, name: MODEL, reasoning: true, contextWindow: 128000, maxTokens: 8192 }] } } })], [".pi/agent/settings.json", JSON.stringify({ defaultProvider: "alethio", defaultModel: MODEL, quietStartup: true, skills: [join(cwd, ".agents/skills")] })]], dsh: [], "claude-code": [] }[h];
  for (const d of [".codex", ".dsh", ".agents", ".pi/agent", ".claude", "tmp"]) mkdirSync(join(home, d), { recursive: true });
  for (const [rel, text] of files) writeFileSync(join(home, rel), text);
}
/** initialize and session/new of one harness, run as the e2e user, with the probe client in this process. */
async function userAcp(h, tree, nodeDir, local, label) {
  const u = ensureUser();
  const home = join(u.home, `p0-${label}-${h}`);
  rmSync(home, { recursive: true, force: true });
  const cwd = join(home, "work");
  mkdirSync(cwd, { recursive: true });
  homeFiles(h, home, local, cwd);
  execFileSync("chown", ["-R", `${USER}:${USER}`, home]);
  const env = harnessEnv(h, tree, home, nodeDir, local);
  const child = spawnAs(join(nodeDir, "bin/node"), ENTRY[h](tree), env, { cwd });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const rpc = new Rpc(child, join(logs, `acp-${label}-${h}.jsonl`));
  const t0 = Date.now();
  const r = {};
  try {
    r.initialize = await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60_000).then(() => ({ ok: true, ms: Date.now() - t0 }), (e) => ({ ok: false, error: e.message }));
    if (r.initialize.ok) {
      const t1 = Date.now();
      r.session_new = await rpc.request("session/new", { cwd, mcpServers: [], ...(h === "claude-code" ? { _meta: CLAUDE_META } : {}) }, 90_000).then(() => ({ ok: true, ms: Date.now() - t1 }), (e) => ({ ok: false, error: e.message.slice(0, 400) }));
    }
  } finally {
    r.stderr = r.session_new?.ok ? null : tail(err, 500);
    killTree(child);
  }
  return r;
}

async function readonly() {
  const node = await nodeRuntime();
  const claudeTree = join(base, "trees/claude-code");
  if (!existsSync(join(claudeTree, load("claude")?.strip?.sdk_dir ?? "missing", "package.json"))) throw new Error("run the claude part first (it assembles trees/claude-code)");
  for (const h of ["codex", "pi", "dsh"]) if (!existsSync(join(base, `trees/${h}/node_modules`))) deployTree(h, join(base, `trees/${h}`));
  const ro = "/opt/alethio-p0-trees";
  rmSync(ro, { recursive: true, force: true });
  mkdirSync(ro, { recursive: true });
  const proxy = await startLine(process.execPath, [join(root, "scripts/probe/record-proxy.mjs"), "--log", join(logs, "readonly-proxy.jsonl"), "--dry"], { ...process.env, NODE_NO_WARNINGS: "1" }, /LISTENING (\d+)/);
  const local = `http://127.0.0.1:${proxy.port}`;
  const out = { node_runtime: node.sha256, trees: {}, writable_copy_writes: {} };
  try {
    for (const h of ["codex", "pi", "dsh", "claude-code"]) {
      const t = join(ro, h);
      cpSync(join(base, `trees/${h}`), t, { recursive: true, verbatimSymlinks: true });
      execFileSync("chown", ["-R", "root:root", t]);
      execFileSync("chmod", ["-R", "a-w", t]);
      out.trees[h] = await userAcp(h, t, node.dir, local, "ro");
      const w = join(ensureUser().home, `p0-rw-${h}`);
      rmSync(w, { recursive: true, force: true });
      cpSync(join(base, `trees/${h}`), w, { recursive: true, verbatimSymlinks: true });
      execFileSync("chown", ["-R", `${USER}:${USER}`, w]);
      const stamp = join(w, ".p0-stamp");
      writeFileSync(stamp, "");
      await sleep(1100);
      await userAcp(h, w, node.dir, local, "rw");
      out.writable_copy_writes[h] = sh("find", [w, "-newer", stamp, "-not", "-type", "d"]).out.split("\n").filter(Boolean).map((p) => relative(w, p));
      rmSync(w, { recursive: true, force: true });
    }
  } finally {
    proxy.child.kill();
    execFileSync("chmod", ["-R", "u+w", ro]);
    rmSync(ro, { recursive: true, force: true });
  }
  out.ok = Object.entries(out.trees).filter(([, v]) => v.initialize?.ok && v.session_new?.ok).map(([k]) => k);
  return out;
}

// ---------- row 8: egress for the e2e user ----------

async function egress() {
  const u = ensureUser();
  const ca = userCa();
  const env = { HOME: u.home, PATH: "/usr/bin:/bin", ...proxyEnv(), SSL_CERT_FILE: ca, CURL_CA_BUNDLE: ca };
  const code = (args) => shAs("curl", ["-sS", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "60", ...args], env).out;
  return {
    ca: ca,
    deepseek: code(["-H", "Authorization: Bearer proxy-injected", "https://api.deepseek.com/models"]),
    registry: code(["-I", `https://registry.npmjs.org/${SDK.package}/-/claude-agent-sdk-${SDK.version}.tgz`]),
    nodejs_org: code(["-I", `https://nodejs.org/dist/${NODE_LINUX.version}/SHASUMS256.txt`]),
    openrouter_key: process.env.OPENROUTER_API_KEY ? "present" : "absent",
  };
}

// ---------- row 9: cold start ----------

async function initAll(nodeDir, trees, local) {
  const t0 = Date.now();
  const res = await Promise.all(Object.entries(trees).map(async ([h, t]) => [h, await userAcp(h, t, nodeDir, local, "cold")]));
  return { wall_ms: Date.now() - t0, each: Object.fromEntries(res.map(([h, r]) => [h, r.initialize?.ok ? r.initialize.ms : `fail:${r.initialize?.error}`])) };
}
async function cold() {
  const node = await nodeRuntime();
  const trees = Object.fromEntries(["codex", "pi", "dsh", "claude-code"].map((h) => [h, join(base, `trees/${h}`)]));
  let allowed = false;
  let error = null;
  try {
    writeFileSync("/proc/sys/vm/drop_caches", "3");
    allowed = true;
  } catch (e) {
    error = e.code ?? e.message;
  }
  const proxy = await startLine(process.execPath, [join(root, "scripts/probe/record-proxy.mjs"), "--log", join(logs, "cold-proxy.jsonl"), "--dry"], { ...process.env, NODE_NO_WARNINGS: "1" }, /LISTENING (\d+)/);
  const local = `http://127.0.0.1:${proxy.port}`;
  try {
    for (const t of Object.values(trees)) execFileSync("chmod", ["-R", "a+rX", t]);
    const out = { drop_caches: allowed ? "allowed" : `refused:${error}` };
    if (allowed) {
      writeFileSync("/proc/sys/vm/drop_caches", "3");
      out.cold = await initAll(node.dir, trees, local);
    }
    out.warm = await initAll(node.dir, trees, local);
    const slowest = allowed ? Math.max(...Object.values(out.cold.each).filter((v) => typeof v === "number")) : null;
    out.first_timeout_ms = allowed ? Math.max(30_000, 3 * slowest) : 30_000;
    return out;
  } finally {
    proxy.child.kill();
  }
}

// ---------- row 10: cargo zigbuild of the node for macOS ----------

/** A throwaway copy of the workspace with the one Linux-only call gated and libproc added for macOS, as U0's split will. */
function nodeMacCopy() {
  const dir = join(base, "node-mac");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const p of ["Cargo.toml", "Cargo.lock", "apps/node", "packages/protocol/rust", "packages/protocol/data"]) cpSync(join(root, p), join(dir, p), { recursive: true, filter: (s) => !s.includes("/node_modules") && !s.includes("/harness/") });
  const proc = join(dir, "apps/node/src/process.rs");
  const src = readFileSync(proc, "utf8");
  const gated = src.replace(/(\n\s*)(nix::sys::prctl::set_pdeathsig\(Signal::SIGKILL\)\.map_err\(std::io::Error::from\)\?;)/, "$1#[cfg(target_os = \"linux\")]$1$2");
  writeFileSync(proc, gated);
  const toml = join(dir, "apps/node/Cargo.toml");
  writeFileSync(toml, `${readFileSync(toml, "utf8")}\n[target.'cfg(target_os = "macos")'.dependencies]\nlibproc = "=0.14.11"\nnix = { workspace = true, features = ["process", "signal", "event"] }\n`);
  const lp = join(base, "libproc-check/libproc");
  writeFileSync(join(dir, "Cargo.toml"), `${readFileSync(join(dir, "Cargo.toml"), "utf8").replace('exclude = ["spikes"]', "exclude = []")}\n[patch.crates-io]\nlibproc = { path = ${JSON.stringify(lp)} }\n`);
  return { dir, gated: gated !== src };
}
/** libproc's lib includes bindings its build script makes only on a macOS host; this copy uses the crate's own pre-generated docs.rs bindings instead. */
function libprocDocsrs() {
  const L = sh("sh", ["-c", "ls -d $HOME/.cargo/registry/src/*/libproc-0.14.11 | head -1"]).out;
  const dir = join(base, "libproc-check/libproc");
  rmSync(dir, { recursive: true, force: true });
  cpSync(L, dir, { recursive: true });
  const lib = join(dir, "src/lib.rs");
  writeFileSync(lib, readFileSync(lib, "utf8").replace("    #[cfg(not(docsrs))]\n    include!(concat!", "    #[cfg(any())]\n    include!(concat!").replace('    #[cfg(docsrs)]\n    include!("../docs_rs', '    include!("../docs_rs'));
  return dir;
}

async function zigbuild() {
  if (!existsSync(join(root, "target"))) mkdirSync(join(root, "target"));
  sh("cargo", ["fetch", "--manifest-path", join(root, "scripts/probe/m5/peer-probe/Cargo.toml")]);
  libprocDocsrs();
  const copy = nodeMacCopy();
  const out = { copy_gated_prctl: copy.gated, targets: {} };
  for (const t of ["aarch64-apple-darwin", "x86_64-apple-darwin"]) {
    const free0 = df();
    const b = timed(join(TBIN, "cargo-zigbuild"), ["zigbuild", "--release", "-p", "alethio-node", "--target", t], { cwd: copy.dir, env: { ...process.env, PATH: PATHX, CARGO_TARGET_DIR: join(base, "target-node-mac") } });
    writeFileSync(join(logs, `zigbuild-${t}.log`), `${b.out}\n${b.err}`);
    const bin = join(base, `target-node-mac/${t}/release/alethio-node`);
    const r = { code: b.code, ms: b.ms, disk_gb: gb(free0 - df()), linked: existsSync(bin), file: existsSync(bin) ? sh("file", ["-b", bin]).out : null, errors: (b.err.match(/^(error|warning: unused)[^\n]*$/gm) ?? []).slice(0, 6), link_error: /linking with|ld\.lld|undefined symbol|framework/i.test(b.err) ? tail(b.err.split("\n").filter((l) => /error|undefined|framework/i.test(l)).join("\n"), 600) : null };
    if (!r.linked) {
      const c = timed(join(TBIN, "cargo-zigbuild"), ["check", "--release", "-p", "alethio-node", "--target", t], { cwd: copy.dir, env: { ...process.env, PATH: PATHX, CARGO_TARGET_DIR: join(base, "target-node-mac") } });
      r.check = { code: c.code, ms: c.ms, errors: (c.err.match(/^error[^\n]*$/gm) ?? []).slice(0, 6) };
    }
    out.targets[t] = r;
    rmSync(join(base, `target-node-mac/${t}`), { recursive: true, force: true });
  }
  rmSync(join(base, "target-node-mac"), { recursive: true, force: true });
  const all = Object.values(out.targets);
  out.zigbuild = all.every((r) => r.linked) ? "link" : all.every((r) => r.linked || r.check?.code === 0) ? "check" : "fail";
  return out;
}

// ---------- rows 11 and 16: the desktop crate for macOS and Windows ----------

async function crossCheck(target, label) {
  const tdir = join(base, `target-hello-${label}`);
  const plain = timed("cargo", ["check", "--locked", "--target", target], { cwd: HELLO, env: { ...process.env, CARGO_TARGET_DIR: tdir } });
  const zig = plain.code === 0 ? null : timed(join(TBIN, "cargo-zigbuild"), ["check", "--locked", "--target", target], { cwd: HELLO, env: { ...process.env, PATH: PATHX, CARGO_TARGET_DIR: tdir } });
  const firstError = (s) => [(s.match(/^error[^\n]*/m) ?? [""])[0], (s.match(/panicked at[^\n]*\n[^\n]*/) ?? [""])[0].replace(/\s+/g, " ")].filter(Boolean).join(": ").slice(0, 600);
  rmSync(tdir, { recursive: true, force: true });
  return { target, plain: { code: plain.code, ms: plain.ms, error: plain.code ? firstError(plain.err) : null }, zigbuild: zig && { code: zig.code, ms: zig.ms, error: zig.code ? firstError(zig.err) : null }, result: plain.code === 0 ? "ok" : zig?.code === 0 ? "ok-zigbuild" : "fail" };
}
const maccheck = () => crossCheck("aarch64-apple-darwin", "mac");
const windows = () => crossCheck("x86_64-pc-windows-gnu", "win");

// ---------- row 12: CDP safe-area override ----------

async function safearea() {
  const { chromium } = await import(join(root, "node_modules/playwright/index.mjs"));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.setContent(`<meta name="viewport" content="width=device-width, viewport-fit=cover"><div id="b" style="position:fixed;top:0;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)">x</div>`);
    const cdp = await page.context().newCDPSession(page);
    let error = null;
    try {
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 47, bottom: 34, left: 0, right: 0 } });
    } catch (e) {
      error = e.message;
    }
    const pad = await page.evaluate(() => {
      const s = getComputedStyle(document.getElementById("b"));
      return [s.paddingTop, s.paddingBottom];
    });
    return { version: browser.version(), error, padding: pad, safe_area_cdp: !error && pad[0] === "47px" && pad[1] === "34px" ? "yes" : "no" };
  } finally {
    await browser.close();
  }
}

// ---------- row 13: workerd's LAN socket ----------

async function lan() {
  const addr = sh("hostname", ["-I"]).out.split(/\s+/)[0];
  const bin = join(root, "apps/control-plane/node_modules/workerd/bin/workerd");
  const data = join(base, "lan-cp");
  rmSync(data, { recursive: true, force: true });
  mkdirSync(data, { recursive: true });
  const port = 8871;
  const lanPort = 8872;
  const p = spawn(bin, ["serve", join(root, "apps/control-plane/workerd.capnp"), "-s", `http=127.0.0.1:${port}`, "-s", `lan=${addr}:${lanPort}`, "-d", `do-disk=${data}`], { env: { PATH: "/usr/bin:/bin", ALETHIO_ORIGINS: `http://127.0.0.1:${port},http://${addr}:${lanPort}`, ALETHIO_BOOTSTRAP_CODES: "" }, stdio: ["ignore", "ignore", "pipe"] });
  try {
    let ok = false;
    for (let i = 0; i < 40 && !ok; i++) {
      await sleep(250);
      ok = sh("curl", ["-s", "--noproxy", "*", `http://${addr}:${lanPort}/healthz`]).out.length > 0;
    }
    const curl = sh("curl", ["-s", "--noproxy", "*", "-o", "/dev/null", "-w", "%{http_code}", `http://${addr}:${lanPort}/healthz`]).out;
    const pairState = sh("curl", ["-s", "--noproxy", "*", "-o", "/dev/null", "-w", "%{http_code}", `http://${addr}:${lanPort}/api/me`]).out;
    const { chromium } = await import(join(root, "node_modules/playwright/index.mjs"));
    const browser = await chromium.launch({ env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k))) });
    let chrome;
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const res = await page.goto(`http://${addr}:${lanPort}/`, { timeout: 20_000 });
      chrome = { status: res?.status() ?? null, title: await page.title() };
    } finally {
      await browser.close();
    }
    return { address: addr, curl_healthz: curl, me_on_lan: pairState, chromium: chrome, lan_socket: curl === "200" && chrome.status === 200 ? "ok" : "fail" };
  } finally {
    p.kill("SIGKILL");
    rmSync(data, { recursive: true, force: true });
  }
}

// ---------- row 15: libproc and kqueue API names ----------

async function libproc() {
  const pp = join(root, "scripts/probe/m5/peer-probe");
  const plain = timed("cargo", ["check", "--locked", "--target", "aarch64-apple-darwin"], { cwd: pp, env: { ...process.env, CARGO_TARGET_DIR: join(base, "target-libproc-plain") } });
  rmSync(join(base, "target-libproc-plain"), { recursive: true, force: true });
  const lp = libprocDocsrs();
  const copy = join(base, "libproc-check/peer-probe");
  rmSync(copy, { recursive: true, force: true });
  cpSync(pp, copy, { recursive: true });
  rmSync(join(copy, "Cargo.lock"), { force: true });
  writeFileSync(join(copy, "Cargo.toml"), `${readFileSync(join(copy, "Cargo.toml"), "utf8")}\n[patch.crates-io]\nlibproc = { path = ${JSON.stringify(lp)} }\n`);
  const docsrs = timed("cargo", ["check", "--target", "aarch64-apple-darwin"], { cwd: copy, env: { ...process.env, CARGO_TARGET_DIR: join(base, "libproc-check/target") } });
  rmSync(join(base, "libproc-check/target"), { recursive: true, force: true });
  const mac = opt.mac ? null : null;
  void mac;
  return {
    plain: { code: plain.code, error: plain.code ? (plain.err.match(/^error[^\n]*/m) ?? [""])[0] : null },
    docsrs_bindings: { code: docsrs.code, error: docsrs.code ? tail(docsrs.err, 800) : null },
    libproc_api: plain.code === 0 ? "check" : "on-mac",
    names: [
      "libproc::processes::pids_by_type(ProcFilter::ByProgramGroup { pgrpid })",
      "libproc::libproc::proc_pid::listpidinfo::<ListFDs>(pid, max)",
      "libproc::libproc::file_info::pidfdinfo::<SocketFDInfo>(pid, fd)",
      "SocketFDInfo.psi.soi_kind == SocketInfoKind::Tcp as i32",
      "psi.soi_proto.pri_tcp.tcpsi_ini.{insi_lport, insi_fport, insi_laddr.ina_46.i46a_addr4.s_addr, insi_faddr…} (network byte order)",
      "nix::sys::event::{Kqueue::new, KEvent::new(pid, EventFilter::EVFILT_PROC, EvFlags::EV_ADD | EV_ONESHOT, FilterFlag::NOTE_EXIT, 0, 0), Kqueue::kevent}",
    ],
  };
}

// ---------- cleanup and disk ----------

async function cleanup() {
  const free0 = df();
  const removed = [];
  for (const p of ["target-hello", "target-hello-mac", "target-hello-win", "target-node-mac", "node-mac", "libproc-check", "trees", "mac", "mac-dry", "claude-work", "claude-home", "lan-cp"]) {
    const f = join(base, p);
    if (existsSync(f)) {
      rmSync(f, { recursive: true, force: true });
      removed.push(p);
    }
  }
  for (const d of readdirSync(`/home/${USER}`).filter((d) => d.startsWith("p0-"))) rmSync(join(`/home/${USER}`, d), { recursive: true, force: true });
  rmSync("/tmp/alethio-p0", { recursive: true, force: true });
  return { removed, freed_gb: gb(df() - free0) };
}

// ---------- main ----------

const PARTS = { tools, tauri, webview, claude, readonly, egress, cold, zigbuild, maccheck, safearea, lan, libproc, windows };
const R = {};
if (opt.all) {
  const disk0 = { free_gb: gb(df()), target_gb: gb(du(join(root, "target"))) };
  for (const [name, fn] of Object.entries(PARTS)) R[name] = await cached(name, fn);
  R.cleanup = await cached("cleanup", cleanup);
  R.disk = { before: load("disk")?.before ?? disk0, after: { free_gb: gb(df()), target_gb: gb(du(join(root, "target"))) } };
  writeFileSync(join(resultsDir, "disk.json"), JSON.stringify(R.disk, null, 2));
} else {
  for (const name of [...Object.keys(PARTS), "cleanup", "disk"]) R[name] = load(name);
}

function macResults() {
  const dirs = [];
  if (opt.mac) dirs.push(opt.mac);
  const ci = join(base, "ci");
  if (existsSync(ci)) for (const d of readdirSync(ci).sort()) if (existsSync(join(ci, d, "probe-arm64"))) dirs.push(join(ci, d));
  const merged = {};
  for (const d of [...new Set(dirs)]) {
    const p = join(d, "probe-arm64");
    if (!existsSync(p)) continue;
    for (const f of readdirSync(p).filter((f) => f.endsWith(".json"))) {
      const v = JSON.parse(readFileSync(join(p, f), "utf8"));
      if (!v.skipped) merged[f.replace(/\.json$/, "")] = { ...v, run: d.split("/").at(-1) };
    }
  }
  const ledger = join(ci, "ledger.tsv");
  merged.ledger = existsSync(ledger) ? readFileSync(ledger, "utf8").split("\n").filter(Boolean).map((l) => l.split(" ")) : [];
  return merged;
}

const M = macResults();
const { lines, rows } = evaluate(R, turns);
const mac = macRows(M);
const all = [...rows, ...mac.rows];
const within = all.filter((r) => !r.stop).length;
lines.push(...mac.lines);
lines.push(`P0 OUTCOMES within plan: ${within}/${all.length}`);
for (const l of lines) console.log(l);
const block = ["<!-- probe:begin -->", "```", ...lines, "```", "<!-- probe:end -->"].join("\n");
const docPath = join(root, "docs/M5-P0.md");
if (existsSync(docPath)) {
  const doc = readFileSync(docPath, "utf8");
  const esc = (v) => String(v ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
  const table = ["<!-- rows:begin -->", "| # | Fact | Inside the plan | Observed |", "|---|---|---|---|", ...all.map((r) => `| ${r.n} | ${esc(r.fact)} | ${r.stop ? "**no, stop**" : "yes"} | ${esc(r.value)} |`), "<!-- rows:end -->"].join("\n");
  let next = doc.replace(/<!-- probe:begin -->[\s\S]*<!-- probe:end -->/, block);
  if (next.includes("<!-- rows:begin -->")) next = next.replace(/<!-- rows:begin -->[\s\S]*<!-- rows:end -->/, table);
  writeFileSync(docPath, next);
}
writeFileSync(join(resultsDir, "summary.json"), JSON.stringify({ lines, rows: all }, null, 2));
if (all.some((r) => r.stop)) {
  for (const r of all.filter((r) => r.stop)) console.log(`STOP row ${r.n} ${r.fact}: ${r.value}`);
  process.exit(1);
}
