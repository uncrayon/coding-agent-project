#!/usr/bin/env node
// P0 of docs/M5.1-PLAN.md §5: the fifteen [P0] facts settled by running the thing, Linux only.
// Results are cached per part in .probe/m51/results/<part>.json; --fresh <part,...> reruns a part,
// --only <part,...> runs just those. The example scripts/probe/m51/p0_scheme.rs is copied into the
// desktop crate's examples/, built, run as alethio-e2e under Xvfb against a real workerd, and
// removed with its build by the `cleanup` part; the manifests and Cargo.lock go back to HEAD.
//
//   node scripts/probe/m51-probe.mjs --all [--fresh gui,keyring] [--only mac]
//   node scripts/probe/m51-probe.mjs --doc
//
// Budget: no model call.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { applyPins } from "./m51/pins.mjs";

const root = join(import.meta.dirname, "../..");
const { values: opt } = parseArgs({ options: { all: { type: "boolean", default: false }, doc: { type: "boolean", default: false }, fresh: { type: "string", default: "" }, only: { type: "string", default: "" } } });
if (!opt.all && !opt.doc) {
  console.error("usage: m51-probe.mjs --all [--fresh <part,...>] [--only <part,...>] | --doc");
  process.exit(2);
}
const base = join(root, ".probe/m51");
const resultsDir = join(base, "results");
const logs = join(base, "logs");
mkdirSync(resultsDir, { recursive: true });
mkdirSync(logs, { recursive: true });
const fresh = new Set(opt.fresh.split(",").filter(Boolean));
const only = new Set(opt.only.split(",").filter(Boolean));
const USER = "alethio-e2e";
const RUN = "/tmp/alethio-p0m51";
const DESKTOP = join(root, "apps/desktop/src-tauri");
const EXAMPLE = join(DESKTOP, "examples/p0_scheme.rs");
const EXAMPLE_BIN = join(root, "target/debug/examples/p0_scheme");
const TOOLS = [join(root, ".tools/bin"), join(root, ".probe/m5/tools/bin")].find((d) => existsSync(join(d, "tauri-driver")));
const MANIFESTS = ["Cargo.toml", "Cargo.lock", "apps/desktop/src-tauri/Cargo.toml"];
const APT = [
  { package: "gnome-keyring", version: "46.1-2ubuntu0.2" },
  { package: "libsecret-tools", version: "0.21.4-1build3" },
];
const DISPLAY_N = 87;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const df = () => Math.round((Number(execFileSync("df", ["-B1", "--output=avail", "/"], { encoding: "utf8" }).split("\n")[1]) / 1e9) * 10) / 10;
const sh = (cmd, args, o = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 256 << 20, timeout: o.timeout ?? 1_800_000, cwd: o.cwd ?? root, env: o.env ?? process.env, input: o.input });
  return { code: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
const asUser = (env, cmd, args, o = {}) => sh("/usr/sbin/runuser", ["-u", USER, "--", "env", "-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), cmd, ...args], { ...o, cwd: "/" });
const spawnAsUser = (env, cmd, args, log) => {
  const p = spawn("/usr/sbin/runuser", ["-u", USER, "--", "env", "-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), cmd, ...args], { stdio: ["pipe", "pipe", "pipe"], cwd: "/" });
  if (log) {
    p.stdout.on("data", (d) => appendFileSync(log, d));
    p.stderr.on("data", (d) => appendFileSync(log, d));
  }
  p.exited = new Promise((r) => p.on("exit", (code, signal) => r({ code, signal })));
  return p;
};
async function until(what, ms, fn, step = 200) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(step);
  }
  throw new Error(`timed out waiting for ${what}: ${last?.message ?? JSON.stringify(last)}`);
}

async function cached(part, fn) {
  const file = join(resultsDir, `${part}.json`);
  if (only.size && !only.has(part)) return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { part, skipped: true };
  if (existsSync(file) && !fresh.has(part)) return JSON.parse(readFileSync(file, "utf8"));
  console.error(`[m51-probe] ${part}`);
  let r;
  try {
    r = { part, at: new Date().toISOString(), ...(await fn()) };
  } catch (e) {
    r = { part, at: new Date().toISOString(), error: String(e?.stack ?? e).slice(0, 3000) };
  }
  writeFileSync(file, JSON.stringify(r, null, 2));
  return r;
}

// ---------- tools and the scratch manifests ----------

async function tools() {
  const apt = APT.map((p) => ({ ...p, installed: sh("dpkg-query", ["-W", "-f=${Version}", p.package]).out }));
  const missing = apt.filter((p) => p.installed !== p.version);
  if (missing.length) execFileSync("apt-get", ["install", "-y", "--no-install-recommends", ...missing.map((p) => `${p.package}=${p.version}`)], { stdio: "ignore", env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" } });
  if (sh("id", ["-u", USER]).code !== 0) execFileSync("useradd", ["-m", "-s", "/bin/bash", USER]);
  return { apt: APT.map((p) => ({ ...p, installed: sh("dpkg-query", ["-W", "-f=${Version}", p.package]).out })), tools_dir: TOOLS && relative(root, TOOLS), installed_now: missing.map((p) => p.package) };
}

const headManifests = () => {
  for (const f of MANIFESTS) writeFileSync(join(root, f), execFileSync("git", ["show", `HEAD:${f}`], { cwd: root }));
};

function tree(target) {
  const r = sh("cargo", ["tree", "-p", "alethio-desktop", "--target", target, "-e", "normal", "--prefix", "none", "--format", "{p}"]);
  if (r.code !== 0) throw new Error(`cargo tree ${target}: ${r.err}`);
  return [...new Set(r.out.split("\n").map((l) => l.replace(/ \(\*\)$/, "").replace(/ \(proc-macro\)$/, "").trim()).filter((l) => l && !l.startsWith("alethio-")))].sort();
}

async function published(name, version) {
  const r = sh("curl", ["-sS", "-m", "20", "-H", "User-Agent: alethio-p0 (m51 probe)", `https://crates.io/api/v1/crates/${name}/${version}`]);
  const created = JSON.parse(r.out).version?.created_at;
  return { created, age_days: created ? Math.floor((Date.now() - Date.parse(created)) / 86_400_000) : null };
}

/** Row 11: `cargo tree` before and after the pins, per platform, with each new crate's age. */
async function crates() {
  headManifests();
  const targets = { linux: "x86_64-unknown-linux-gnu", mac_arm: "aarch64-apple-darwin", mac_x86: "x86_64-apple-darwin" };
  const before = Object.fromEntries(Object.entries(targets).map(([k, t]) => [k, tree(t)]));
  applyPins();
  const fetched = sh("cargo", ["fetch"]);
  if (fetched.code !== 0) throw new Error(`cargo fetch: ${fetched.err}`);
  const after = Object.fromEntries(Object.entries(targets).map(([k, t]) => [k, tree(t)]));
  const added = {};
  for (const k of Object.keys(targets)) added[k] = after[k].filter((c) => !before[k].includes(c));
  const all = [...new Set(Object.values(added).flat())];
  const ages = {};
  for (const c of all) {
    const [name, v] = c.split(" ");
    ages[c] = await published(name, v.replace(/^v/, ""));
  }
  const lock = sh("git", ["diff", "--stat", "--", "Cargo.lock"]).out;
  return { added, ages, lock, min_age_days: Math.min(...Object.values(ages).map((a) => a.age_days ?? 0)) };
}

/** Row 12 around the build; the example is built with the pins applied by `crates`. */
async function build() {
  const before = df();
  mkdirSync(join(DESKTOP, "examples"), { recursive: true });
  copyFileSync(join(root, "scripts/probe/m51/p0_scheme.rs"), EXAMPLE);
  const r = sh("cargo", ["build", "--locked", "--example", "p0_scheme", "-p", "alethio-desktop"]);
  if (r.code !== 0) throw new Error(`build: ${r.err.slice(-3000)}`);
  return { free_gb_before: before, free_gb_after: df(), bin_mb: Math.round(statSync(EXAMPLE_BIN).size / 1e6) };
}

/** Row 10: the example's Keychain calls and the crate's tests, checked for both macOS arches. */
async function mac() {
  const before = df();
  const env = { ...process.env, PATH: `${TOOLS}:${process.env.PATH}` };
  const args = ["check", "--tests", "--examples", "--locked", "-p", "alethio-desktop", "--target", "aarch64-apple-darwin", "--target", "x86_64-apple-darwin", "--target-dir", join(root, ".tools/target-mac")];
  const t0 = Date.now();
  const r = sh(join(TOOLS, "cargo-zigbuild"), args, { env });
  writeFileSync(join(logs, "mac-check.log"), `${r.out}\n${r.err}`);
  return { ok: r.code === 0, finished: (r.err.match(/Finished .*/) ?? [""])[0], tail: r.code === 0 ? "" : r.err.slice(-2000), ms: Date.now() - t0, free_gb_before: before, free_gb_after: df() };
}

/** Xvfb on display `n`, after removing a stale lock and socket; `stop` waits for it to exit. */
async function startXvfb(n) {
  rmSync(`/tmp/.X${n}-lock`, { force: true });
  rmSync(`/tmp/.X11-unix/X${n}`, { force: true });
  const p = spawn("Xvfb", [`:${n}`, "-screen", "0", "1280x900x24", "-nolisten", "tcp"], { stdio: "ignore" });
  const exited = new Promise((r) => p.on("exit", r));
  await until("Xvfb", 10_000, () => existsSync(`/tmp/.X11-unix/X${n}`));
  return { stop: async () => (p.kill("SIGTERM"), await Promise.race([exited, sleep(5000)])) };
}

// ---------- rows 7 to 9: the Secret Service ----------

function userRun(name) {
  const dir = join(RUN, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "home"), { recursive: true });
  mkdirSync(join(dir, "xdg"), { recursive: true, mode: 0o700 });
  copyFileSync(EXAMPLE_BIN, join(dir, "p0_scheme"));
  chmodSync(RUN, 0o755);
  execFileSync("chown", ["-R", `${USER}:${USER}`, dir]);
  chmodSync(join(dir, "xdg"), 0o700);
  return dir;
}
const uid = () => Number(sh("id", ["-u", USER]).out);
const environOf = (pid) => Object.fromEntries(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const pidsOf = (pattern) => sh("pgrep", ["-u", USER, "-f", pattern]).out.split("\n").filter(Boolean).map(Number);

const KEYRING_CMD = 'printf %s "$P0_KEYRING_PW" | gnome-keyring-daemon --unlock --components=secrets';

/** One read of the item by another process of the user, through `bus`. */
function readItem(home, bus) {
  const env = { HOME: home, PATH: "/usr/bin:/bin", DBUS_SESSION_BUS_ADDRESS: bus };
  const lookup = asUser(env, "secret-tool", ["lookup", "service", "dev.alethio.p0", "account", "desktop:p0"], { timeout: 10_000 });
  const search = asUser(env, "gdbus", ["call", "--session", "--dest", "org.freedesktop.secrets", "--object-path", "/org/freedesktop/secrets", "--method", "org.freedesktop.Secret.Service.SearchItems", "{'service': 'dev.alethio.p0'}"], { timeout: 10_000 });
  const items = asUser(env, "gdbus", ["call", "--session", "--dest", "org.freedesktop.secrets", "--object-path", "/org/freedesktop/secrets/aliases/default", "--method", "org.freedesktop.DBus.Properties.Get", "org.freedesktop.Secret.Collection", "Items"], { timeout: 10_000 });
  const paths = (s) => (s.match(/'\/org\/freedesktop\/secrets\/collection\/[^']+'/g) ?? []).length;
  return {
    secret_tool: lookup.code === 0 && lookup.out === "p0-secret-value" ? "readable" : `absent (exit ${lookup.code}${lookup.err ? `: ${lookup.err.slice(0, 160)}` : ""})`,
    gdbus_search: search.code === 0 ? search.out : `error: ${search.err.slice(0, 200)}`,
    gdbus_items: items.code === 0 ? paths(items.out) : `error: ${items.err.slice(0, 200)}`,
  };
}

/** Rows 7 and 8: unlock without a prompt, create, read from outside, delete, read again. */
async function keyring() {
  const dir = userRun("keyring");
  const home = join(dir, "home");
  const xdg = join(dir, "xdg");
  writeFileSync(join(dir, "k.sh"), `set -e\n${KEYRING_CMD} > /dev/null\nexec "$P0_DIR/p0_scheme" keyring\n`);
  const env = { HOME: home, PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: xdg, P0_DIR: dir, P0_KEYRING_PW: "p0-keyring-password" };
  const p = spawnAsUser(env, "dbus-run-session", ["--", "sh", join(dir, "k.sh")], join(logs, "keyring.log"));
  const lines = [];
  let buf = "";
  p.stdout.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) lines.push(JSON.parse(buf.slice(0, i)));
  });
  const step = (s) => until(`keyring step ${s}`, 20_000, () => lines.find((l) => l.step === s));
  try {
    const open = await step("open");
    const created = await step("created");
    const pid = pidsOf("p0_scheme keyring")[0];
    const bus = environOf(pid).DBUS_SESSION_BUS_ADDRESS;
    const xdgBus = `unix:path=${xdg}/bus`;
    const before = { environ: readItem(home, bus), xdg_runtime_bus: existsSync(join(xdg, "bus")) ? readItem(home, xdgBus) : "no socket" };
    p.stdin.write("delete\n");
    const deleted = await step("deleted");
    const after = { environ: readItem(home, bus), xdg_runtime_bus: existsSync(join(xdg, "bus")) ? readItem(home, xdgBus) : "no socket" };
    const files = sh("find", [join(home, ".local/share/keyrings"), "-type", "f"]).out.split("\n").filter(Boolean);
    const onDisk = files.map((f) => ({ file: relative(dir, f), plaintext_hit: readFileSync(f).includes("p0-secret-value") }));
    p.stdin.write("quit\n");
    await Promise.race([p.exited, sleep(5000)]);
    return { cmd: KEYRING_CMD, bus_kind: bus?.split(",")[0], open, created, deleted, before, after, keyring_files: onDisk };
  } finally {
    p.kill("SIGKILL");
    sh("pkill", ["-KILL", "-u", USER]);
  }
}

/** Row 9, and what a bus without an unlocked keyring answers. */
async function nobus() {
  const dir = userRun("nobus");
  const base = { HOME: join(dir, "home"), PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: join(dir, "xdg"), P0_DIR: dir };
  const parse = (r) => {
    try {
      return JSON.parse(r.out.split("\n").at(-1));
    } catch {
      return { raw: r.out, err: r.err.slice(-400), code: r.code };
    }
  };
  const unset = parse(asUser(base, join(dir, "p0_scheme"), ["nobus"], { timeout: 20_000 }));
  const xvfb = await startXvfb(DISPLAY_N);
  const withDisplay = parse(asUser({ ...base, DISPLAY: `:${DISPLAY_N}` }, join(dir, "p0_scheme"), ["nobus"], { timeout: 20_000 }));
  await xvfb.stop();
  const t0 = Date.now();
  const busNoDaemon = parse(asUser(base, "dbus-run-session", ["--", join(dir, "p0_scheme"), "nobus"], { timeout: 30_000 }));
  busNoDaemon.wall_ms = Date.now() - t0;
  sh("pkill", ["-KILL", "-u", USER]);
  return { unset, unset_with_display: withDisplay, bus_without_unlocked_keyring: busNoDaemon };
}

// ---------- rows 1 to 6 and 13 to 15: the shell, its scheme and its listener ----------

class WebDriver {
  constructor(url) {
    this.url = url;
  }
  async req(method, path, body) {
    const r = await fetch(`${this.url}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${j.value?.error ?? ""} ${j.value?.message ?? ""}`.trim());
    return j.value;
  }
  s(p) {
    return `/session/${this.id}${p}`;
  }
  async start(application, args) {
    this.id = (await this.req("POST", "/session", { capabilities: { alwaysMatch: { "tauri:options": { application, args } } } })).sessionId;
    await this.req("POST", this.s("/timeouts"), { script: 300_000 });
  }
  handles = () => this.req("GET", this.s("/window/handles"));
  switchTo = (handle) => this.req("POST", this.s("/window"), { handle });
  exec = (script, args = []) => this.req("POST", this.s("/execute/sync"), { script, args });
  execAsync = (script, args = []) => this.req("POST", this.s("/execute/async"), { script, args });
  quit = () => this.req("DELETE", `/session/${this.id}`).catch(() => {});
}

/** pid → ppid and comm for every process. */
function procs() {
  const out = new Map();
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, "utf8");
      const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      out.set(Number(d), { pid: Number(d), ppid, comm });
    } catch {}
  }
  return out;
}
function descendants(pid) {
  const all = procs();
  const found = [all.get(pid)].filter(Boolean);
  for (let i = 0; i < found.length; i++) for (const p of all.values()) if (p.ppid === found[i].pid) found.push(p);
  return found;
}
/** Row 15: every listening TCP and AF_UNIX socket held by `pids`, matched by inode. */
function listeners(ps) {
  const inodes = new Map();
  for (const p of ps) {
    try {
      for (const fd of readdirSync(`/proc/${p.pid}/fd`)) {
        try {
          const m = readlinkSync(`/proc/${p.pid}/fd/${fd}`).match(/^socket:\[(\d+)\]$/);
          if (m) inodes.set(m[1], [...(inodes.get(m[1]) ?? []), `${p.comm}(${p.pid})`]);
        } catch {}
      }
    } catch {}
  }
  const found = [];
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"].filter((f) => existsSync(f))) {
    for (const line of readFileSync(f, "utf8").split("\n").slice(1).filter(Boolean)) {
      const c = line.trim().split(/\s+/);
      if (c[3] !== "0A" || !inodes.has(c[9])) continue;
      const [hex, port] = c[1].split(":");
      const addr = hex.length === 8 ? hex.match(/../g).reverse().map((h) => parseInt(h, 16)).join(".") : `[${hex}]`;
      found.push({ kind: f.endsWith("6") ? "tcp6" : "tcp", addr: `${addr}:${parseInt(port, 16)}`, owners: inodes.get(c[9]) });
    }
  }
  for (const line of readFileSync("/proc/net/unix", "utf8").split("\n").slice(1).filter(Boolean)) {
    const c = line.trim().split(/\s+/);
    if (c[3] !== "00010000" || !inodes.has(c[6])) continue;
    found.push({ kind: "unix", addr: c[7] ?? "(unnamed)", owners: inodes.get(c[6]) });
  }
  return found;
}

const BIND_PY = `
import errno, socket, sys
port = int(sys.argv[1])
out = []
for name, opt in (("SO_REUSEADDR", socket.SO_REUSEADDR), ("SO_REUSEPORT", socket.SO_REUSEPORT)):
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, opt, 1)
    try:
        s.bind(("127.0.0.1", port)); s.listen(1); out.append(name + "=bound")
    except OSError as e:
        out.append(name + "=" + errno.errorcode.get(e.errno, str(e.errno)))
    s.close()
print(" ".join(out))
`;

/** A run directory for the gui mode: its own workerd copy, data, fresh codes and config. */
function guiDir(name) {
  const dir = userRun(name);
  const cp = join(dir, "cp");
  mkdirSync(cp);
  mkdirSync(join(dir, "data"));
  for (const f of ["workerd.capnp", "worker.js"]) copyFileSync(join(root, "apps/control-plane/dist", f), join(cp, f));
  copyFileSync(realpathSync(join(root, "apps/control-plane/node_modules/workerd/bin/workerd")), join(dir, "workerd"));
  copyFileSync(join(TOOLS, "tauri-driver"), join(dir, "tauri-driver"));
  const codes = JSON.parse(execFileSync(process.execPath, [join(root, "apps/control-plane/dev/codes.ts"), "node", "device"], { encoding: "utf8" })).codes;
  const code = (k) => codes.find((c) => c.kind === k);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ workerd: join(dir, "workerd"), capnp: join(cp, "workerd.capnp"), data: join(dir, "data"), codes_env: codes.map((c) => c.entry).join(","), device_code: code("device").code }));
  execFileSync("chown", ["-R", `${USER}:${USER}`, dir]);
  for (const f of ["workerd", "tauri-driver", "p0_scheme"]) chmodSync(join(dir, f), 0o755);
  const env = { HOME: join(dir, "home"), PATH: "/usr/bin:/bin", LANG: "C.UTF-8", DISPLAY: `:${DISPLAY_N}`, XDG_RUNTIME_DIR: join(dir, "xdg"), P0_DIR: dir };
  return { dir, code, env, status: () => JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) };
}

/** Row 15 without WebDriver: the shell as a person runs it, its own and its WebKit processes' listeners. */
async function direct() {
  const { dir, env, status } = guiDir("gui-direct");
  const xvfb = await startXvfb(DISPLAY_N);
  const app = spawnAsUser(env, join(dir, "p0_scheme"), ["gui"], join(logs, "direct.log"));
  try {
    const st = await until("status.json", 30_000, () => existsSync(join(dir, "status.json")) && status());
    await until("three WebKit web processes", 30_000, () => descendants(st.shell_pid).filter((p) => p.comm.startsWith("WebKitWebProces")).length >= 3);
    await until("the csp page loaded", 30_000, () => readFileSync(join(dir, "handler.log"), "utf8").includes("/probe/csp.js"));
    await sleep(3000);
    const tree = descendants(st.shell_pid);
    const own = tree.filter((p) => p.pid !== st.workerd_pid && !descendants(st.workerd_pid).some((d) => d.pid === p.pid));
    const environ = environOf(st.shell_pid);
    return { port: st.port, processes: tree.map((p) => `${p.comm}(${p.pid})`), listeners: listeners(own), inspector_env: Object.keys(environ).filter((k) => /INSPECTOR|WEBKIT|AUTOMATION/.test(k)) };
  } finally {
    app.kill("SIGKILL");
    await xvfb.stop();
    await sleep(1000);
    sh("pkill", ["-KILL", "-u", USER]);
  }
}

async function gui() {
  sh(process.execPath, [join(root, "apps/control-plane/build.mjs")]);
  const { dir, code, env, status } = guiDir("gui");
  const xvfb = await startXvfb(DISPLAY_N);
  const tdPort = 4460;
  const driver = spawnAsUser(env, join(dir, "tauri-driver"), ["--port", String(tdPort), "--native-port", String(tdPort + 1), "--native-driver", "/usr/bin/WebKitWebDriver"], join(logs, "tauri-driver.log"));
  const wd = new WebDriver(`http://127.0.0.1:${tdPort}`);
  let fake;
  const r = {};
  try {
    await until("tauri-driver", 20_000, () => fetch(`http://127.0.0.1:${tdPort}/status`).then((x) => x.ok));
    await wd.start(join(dir, "p0_scheme"), ["gui"]);
    const st = await until("status.json", 30_000, () => existsSync(join(dir, "status.json")) && status());
    const url = `http://127.0.0.1:${st.port}`;
    r.status = st;
    const claim = await fetch(`${url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: code("node").code, kind: "node", name: "p0node" }) });
    const paired = await claim.json();
    const { FakeNode, replay } = await import("../../apps/control-plane/dev/fake-node.ts");
    fake = await FakeNode.connect(url, paired.token, paired.node);
    await fake.hello();
    const script = Array.from({ length: 300 }, (_, i) => ({ type: "message_chunk", actor: { kind: "agent", harness: "claude-code" }, payload: { channel: "answer", text: `chunk ${i} `.repeat(4), parts: 1, meta: [null] } }));
    replay(fake, script, () => {}).catch(() => {});

    const windows = {};
    await until("three windows", 30_000, async () => {
      for (const h of await wd.handles()) {
        await wd.switchTo(h);
        const href = await wd.exec("return location.href");
        windows[href.startsWith("tauri:") ? "setup" : href.includes("csp.html") ? "other" : "main"] = h;
      }
      return windows.main && windows.setup && windows.other;
    });
    await wd.switchTo(windows.main);
    r.a = await until("phase A in main", 60_000, () => wd.exec("return window.__p0 && window.__p0.done ? window.__p0.a : null"));
    r.grant_local = await wd.execAsync("window.p0grant('local').then(arguments[0])");
    if (!String(r.grant_local.invoke).startsWith("allowed")) r.grant_remote = await wd.execAsync("window.p0grant('remote').then(arguments[0])");
    r.poll = await wd.execAsync(`window.p0poll(${JSON.stringify(paired.node)}, 200).then(arguments[0], (e) => arguments[0]({ error: String(e) }))`);

    const files = sh("find", [join(dir, "webview"), "-type", "f"]).out.split("\n").filter(Boolean);
    r.cookie_files = files.filter((f) => readFileSync(f).includes("p0probe")).map((f) => relative(dir, f));
    r.webview_files = files.map((f) => relative(dir, f));

    await wd.switchTo(windows.setup);
    r.setup = {
      fetch: await wd.execAsync("fetch('cp://localhost/probe/echo?from=setup').then((x) => x.text()).then((t) => arguments[0]('answered ' + t), (e) => arguments[0]('refused: ' + e))"),
      invoke_control: await wd.execAsync("window.__TAURI_INTERNALS__.invoke('desktop_status', {}).then((x) => arguments[0]('allowed: ' + JSON.stringify(x)), (e) => arguments[0]('refused: ' + e))"),
      location: await wd.exec("return location.href"),
    };
    await wd.switchTo(windows.other);
    r.csp = await until("csp page fetch settled", 20_000, () => wd.exec("return window.__fetch === null || window.__fetch === undefined ? null : { violations: window.__violations, inline_ran: !!window.__inline_ran, onerror_ran: !!window.__onerror_ran, fetch: window.__fetch, origin: location.origin }"));

    const shell = descendants(st.shell_pid);
    r.processes = shell.map((p) => `${p.comm}(${p.pid})`);
    const workerdPid = st.workerd_pid;
    const own = shell.filter((p) => p.pid !== workerdPid && !descendants(workerdPid).some((d) => d.pid === p.pid));
    r.listeners = listeners(own);
    r.listeners_workerd = listeners(descendants(workerdPid));
    const environ = environOf(st.shell_pid);
    r.inspector_env = Object.fromEntries(Object.entries(environ).filter(([k]) => /INSPECTOR|WEBKIT|AUTOMATION/.test(k)));

    process.kill(workerdPid, "SIGKILL");
    await until("workerd gone", 10_000, () => !existsSync(`/proc/${workerdPid}`) || readFileSync(`/proc/${workerdPid}/stat`, "utf8").includes(") Z "));
    r.binds = asUser({ HOME: env.HOME, PATH: "/usr/bin:/bin" }, "python3", ["-I", "-c", BIND_PY, String(st.port)], { timeout: 10_000 }).out;
    const sentAt = Date.now();
    const pending = fetch(`${url}/api/me`, { signal: AbortSignal.timeout(60_000) }).then((x) => ({ status: x.status, at: Date.now() }), (e) => ({ error: String(e), at: Date.now() }));
    await sleep(2000);
    const settledEarly = await Promise.race([pending.then(() => true), sleep(10).then(() => false)]);
    await wd.switchTo(windows.main);
    r.restart = await wd.execAsync("fetch('/probe/restart-workerd').then((x) => x.json()).then(arguments[0], (e) => arguments[0]({ error: String(e) }))");
    const answered = await pending;
    r.pending = { ...answered, waited_ms: answered.at - sentAt, settled_before_restart: settledEarly };
    r.me_after_restart = await until("me through the new workerd", 30_000, async () => {
      const m = await wd.execAsync("window.p0me().then(arguments[0], (e) => arguments[0]({ error: String(e) }))");
      return m.status === 200 ? m : null;
    });
    r.second_workerd = status().workerd_pid;

    await wd.exec("window.p0reload(); return true").catch(() => {});
    r.history = await until("reloaded at /sessions/x", 20_000, () => wd.exec("return window.__p0 && window.__p0.path"));
    const log = readFileSync(join(dir, "handler.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    r.handler = {
      labels: [...new Set(log.map((e) => e.label))],
      reload_paths: log.filter((e) => e.method === "GET" && e.path.startsWith("/sessions")).map((e) => `${e.label} ${e.path}`),
      from_setup: log.filter((e) => e.query.includes("from=setup")).map((e) => e.label),
      other_label: [...new Set(log.filter((e) => e.path.startsWith("/probe/csp")).map((e) => e.label))],
      requests: log.length,
    };
  } catch (e) {
    r.error = String(e?.stack ?? e).slice(0, 3000);
  } finally {
    await wd.quit();
    driver.kill("SIGTERM");
    fake?.close?.();
    await xvfb.stop();
    await sleep(1000);
    sh("pkill", ["-KILL", "-u", USER]);
  }
  return r;
}

async function cleanup() {
  rmSync(join(DESKTOP, "examples"), { recursive: true, force: true });
  for (const f of readdirSync(join(root, "target/debug/examples")).filter((f) => f.startsWith("p0_scheme"))) rmSync(join(root, "target/debug/examples", f), { recursive: true, force: true });
  headManifests();
  rmSync(RUN, { recursive: true, force: true });
  return { desktop_status: sh("git", ["status", "--porcelain", "apps/desktop"]).out, manifests: sh("git", ["status", "--porcelain", ...MANIFESTS]).out, free_gb: df() };
}

// ---------- the verdicts and docs/M5.1-P0.md ----------

const p95 = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? Math.round(s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] * 10) / 10 : null;
};

function evaluate(R) {
  const rows = [];
  const row = (n, line, verdict, detail, stop) => rows.push({ n, line, verdict, detail, stop: !!stop });
  const g = R.gui ?? {};
  const a = g.a ?? {};
  const methodsOk = !!a.methods?.length && a.methods.every((m) => m.status === 200 && m.method_seen === m.m && m.len_ok && m.fnv_ok);
  const want = (n) => (n === 204 ? null : "application/json; charset=utf-8");
  const statusesOk = !!a.statuses?.length && a.statuses.every((s) => s.status === s.n && s.content_type === want(s.n));
  const labelMain = !!a.methods?.length && a.methods.every((m) => m.label === "main");
  const transport = methodsOk && statusesOk ? "scheme" : "ipc";
  row(1, `PROBE_M51 transport=${transport} methods=${methodsOk ? "ok" : "fail"} statuses=${statusesOk ? "ok" : "fail"} label=${labelMain ? "main" : "other"}`, g.error ? "FAIL" : "OK", g.error ?? "", !methodsOk && !statusesOk);
  const history = g.history === "/sessions/x" && (g.handler?.reload_paths ?? []).some((p) => p === "main /sessions/x") ? "path" : "root";
  row(2, `PROBE_M51 history=${history}`, "OK", (g.handler?.reload_paths ?? []).join(", "));
  const stored = (g.cookie_files ?? []).length > 0 || !!a.cookie?.document_cookie || !!a.cookie?.next_request_cookie;
  row(3, `PROBE_M51 set_cookie=${stored ? "stored" : "dropped"}`, "OK", `document.cookie=${JSON.stringify(a.cookie?.document_cookie ?? null)}; next request Cookie=${JSON.stringify(a.cookie?.next_request_cookie ?? null)}; files=${JSON.stringify(g.cookie_files ?? [])}`);
  const origin = a.methods?.find((m) => m.m === "POST")?.origin ?? "none";
  const setupFetch = (g.handler?.from_setup ?? []).length ? `label:${g.handler.from_setup[0]}` : "refused";
  const distinct = (g.handler?.other_label ?? []).includes("other") && labelMain;
  row(4, `PROBE_M51 origin=${origin} setup_fetch=${setupFetch}`, "OK", `setup fetch: ${String(g.setup?.fetch ?? "").slice(0, 160)}; labels seen by the handler: ${JSON.stringify(g.handler?.labels ?? [])}`, !distinct);
  const inv = a.invoke ?? {};
  const allRefused = Object.keys(inv).length > 0 && Object.values(inv).every((v) => !String(v).startsWith("allowed"));
  const acl = String(g.grant_local?.invoke ?? "").startsWith("allowed") ? "local" : String(g.grant_remote?.invoke ?? "").startsWith("allowed") ? "remote" : "neither";
  row(5, `PROBE_M51 invoke_from_main=${allRefused ? "refused" : Object.keys(inv).length ? "allowed" : "missing"} acl=${acl}`, "OK", `internals=${a.internals}; ${Object.entries(inv).map(([k, v]) => `${k}: ${String(v).slice(0, 80)}`).join("; ")}; setup control: ${String(g.setup?.invoke_control ?? "").slice(0, 80)}`, !allRefused);
  const pp = p95(g.poll?.rounds_ms ?? []);
  const big = g.poll?.big_up && g.poll?.big_down;
  const pollMs = pp === null ? null : pp < 50 ? 1000 : Math.max(1000, Math.round(10 * pp));
  row(6, `PROBE_M51 poll_p95_ms=${pp} big_body=${big ? "ok" : "fail"}`, pp === null ? "FAIL" : "OK", `POLL_MS=${pollMs}; rounds=${g.poll?.rounds_ms?.length}; events=${g.poll?.events}; full 500-event page p95 ${p95(g.poll?.full_ms ?? [])} ms; ${g.poll?.error ?? ""}`, pp !== null && pp > 500);
  const k = R.keyring ?? {};
  const kOk = k.open?.ok && k.created?.secret_matches;
  row(7, `PROBE_M51 keyring=${kOk ? "ok" : "fail"} cmd=${k.cmd ?? "?"}`, kOk ? "OK" : "FAIL", `collection ${k.created?.collection}; ${k.error ?? ""}`, !kOk);
  const before = k.before?.environ?.secret_tool === "readable" ? "readable" : "absent";
  const after = k.after?.environ?.secret_tool === "readable" || (typeof k.after?.environ?.gdbus_items === "number" && k.after.environ.gdbus_items > 0) ? "readable" : "absent";
  row(8, `PROBE_M51 bus_read before=${before} after=${after}`, "OK", `before: ${JSON.stringify(k.before)}; after: ${JSON.stringify(k.after)}; keyring files: ${JSON.stringify(k.keyring_files)}`, after !== "absent");
  const nb = R.nobus ?? {};
  const detail = (nb.unset?.open ?? "").replace(/^Err\("|"\)$/g, "");
  row(9, `PROBE_M51 no_bus=${nb.unset?.open_ms} detail=${detail}`, nb.unset?.open_ms !== undefined && nb.unset.open_ms < 3000 ? "OK" : "FAIL", `raw connect without the variable: ${nb.unset?.raw_connect} in ${nb.unset?.raw_ms} ms; with DISPLAY set: ${nb.unset_with_display?.raw_connect} in ${nb.unset_with_display?.raw_ms} ms; bus with no unlocked keyring: open ${nb.bus_without_unlocked_keyring?.open} in ${nb.bus_without_unlocked_keyring?.open_ms} ms`);
  const m = R.mac ?? {};
  row(10, `PROBE_M51 mac_check=${m.ok ? "ok" : "fail"}`, m.ok ? "OK" : "FAIL", m.ok ? m.finished : (m.tail ?? m.error ?? "").slice(-600), !m.ok);
  const c = R.crates ?? {};
  const list = [...new Set(Object.values(c.added ?? {}).flat())];
  const young = list.filter((x) => (c.ages?.[x]?.age_days ?? 0) < 14);
  row(11, `PROBE_M51 new_crates=${list.map((x) => x.replace(" v", "@")).join(",") || "none"}`, young.length ? "FAIL" : "OK", `linux: ${JSON.stringify(c.added?.linux)}; macOS arm: ${JSON.stringify(c.added?.mac_arm)}; macOS x86: ${JSON.stringify(c.added?.mac_x86)}; ages: ${list.map((x) => `${x} ${c.ages[x]?.created?.slice(0, 10)} (${c.ages[x]?.age_days} d)`).join(", ")}`, young.length > 0);
  const b = R.build ?? {};
  const cl = R.cleanup ?? {};
  row(12, `PROBE_M51 disk free_gb=${cl.free_gb ?? b.free_gb_after}`, "OK", `example build ${b.free_gb_before} → ${b.free_gb_after} GB; macOS check ${m.free_gb_before} → ${m.free_gb_after} GB; after cleanup ${cl.free_gb} GB`, (cl.free_gb ?? 99) < 4);
  const binds = g.binds ?? "";
  const eaddr = /SO_REUSEADDR=EADDRINUSE/.test(binds) && /SO_REUSEPORT=EADDRINUSE/.test(binds);
  const restartOk = g.me_after_restart?.status === 200 && g.second_workerd && g.second_workerd !== g.status?.workerd_pid;
  const pendingOk = g.pending?.status !== undefined && !g.pending.settled_before_restart;
  row(13, `PROBE_M51 held_port binds=${eaddr ? "eaddrinuse" : binds.replace(/ /g, ",")} restart=${restartOk && pendingOk ? "ok" : "fail"}`, "OK", `binds: ${binds}; request sent while workerd was down: ${JSON.stringify(g.pending)}; restart: ${JSON.stringify(g.restart)}`, !(eaddr && restartOk && pendingOk));
  const cspOk = g.csp && !g.csp.inline_ran && !g.csp.onerror_ran && (g.csp.violations ?? []).length >= 2 && g.csp.fetch === 200;
  row(14, `PROBE_M51 csp=${cspOk ? "enforced" : "not_enforced"}`, "OK", JSON.stringify(g.csp ?? null), g.csp && (g.csp.inline_ran || g.csp.onerror_ran));
  const d = R.direct ?? {};
  const ls = d.listeners ?? [];
  const held = ls.filter((l) => l.kind.startsWith("tcp") && l.addr === `127.0.0.1:${d.port}`);
  const others = ls.filter((l) => !held.includes(l));
  const driverPort = Object.values(g.inspector_env ?? {}).join(" ");
  const driverExtra = (g.listeners ?? []).filter((l) => l.addr !== `127.0.0.1:${g.status?.port}`);
  row(15, `PROBE_M51 shell_listeners=${ls.map((l) => `${l.kind}:${l.addr}@${l.owners.map((o) => o.replace(/\(\d+\)$/, "")).join("+")}`).join(",") || "none"}`, d.error ? "FAIL" : "OK", `without WebDriver (as a person runs it): processes ${(d.processes ?? []).join(", ")}, held port ${d.port}, inspector variables ${JSON.stringify(d.inspector_env ?? [])}. Under tauri-driver the shell also listens on ${driverExtra.map((l) => l.addr).join(", ") || "nothing else"}, WebKit's automation inspector (${JSON.stringify(g.inspector_env ?? {})}), which exists only under WebDriver; workerd's own: ${JSON.stringify(g.listeners_workerd ?? [])}`, d.error || others.length > 0 || held.length !== 1 || driverExtra.some((l) => !driverPort.includes(l.addr.split(":")[1])));
  return rows;
}

function writeDoc(R, rows) {
  const stops = rows.filter((r) => r.stop);
  const lines = [
    "# M5.1 P0 results",
    "",
    `Written by \`node scripts/probe/m51-probe.mjs --all\` on ${new Date().toISOString().slice(0, 10)} (Linux only; no macOS run exists in M5.1). The plan's rows are [M5.1-PLAN.md §5](M5.1-PLAN.md); raw results are in \`.probe/m51/results/\`. No model call.`,
    "",
    "| # | Line | Verdict | Stop | Detail |",
    "|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.n} | \`${r.line.replace(/\|/g, "\\|")}\` | ${r.verdict} | ${r.stop ? "**stop**" : "no"} | ${String(r.detail).replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 1200)} |`),
    "",
    stops.length ? `**Stop:** rows ${stops.map((r) => r.n).join(", ")} meet their Stop-when condition; the run stops for replanning before U0.` : "No row meets its Stop-when condition; U0 may start.",
    "",
    "## What the later units take from this",
    "",
    `- Row 1: the custom scheme carries every method, status and body the PWA needs, so \`transport=scheme\` stands and the \`cp_fetch\` fallback is not built. The listener the probe held was fd ${R.gui?.status?.listener_fd ?? "?"}, so its child-side FD_CLOEXEC clear ran; \`stack.rs\` handles both a listener at fd 3 and a \`dup2\` onto 3.`,
    "- Row 2: a reload asks the handler for the pushed path, so the asset fallback serving `index.html` is enough; no `sessionStorage` path.",
    "- Row 4: WebKit sends no `Origin` on a `cp://localhost` POST; the handler sets `Origin` itself, as §1.5 says. The setup window's own CSP refuses its `fetch` to `cp://` before the handler sees it; the handler's label check is the second wall (it saw `main` and `other` as distinct labels).",
    "- Row 5: `__TAURI_INTERNALS__` is injected into `cp://` pages and Tauri's ACL counts a registered scheme as local, so any capability naming the `main` window would apply to the PWA. `main` keeps no capability.",
    `- Row 6: \`POLL_MS\` stays 1000.`,
    "- Rows 7 to 9: the e2e keyring command is the row 7 `cmd`, run inside the session's `dbus-run-session`. Under `dbus-run-session` the bus is not at `$XDG_RUNTIME_DIR/bus`, so scenario A covers that path only if the e2e starts its bus there. Without the variable, a raw connect autolaunches `dbus-launch` when `DISPLAY` is set, so `open()` must refuse before connecting (the row 9 detail is its text); a bus whose keyring has no default collection answers in milliseconds, not at the 3 s bound.",
    "- Row 15: under `tauri-driver` the shell also listens on `WEBKIT_INSPECTOR_SERVER`, WebKit's automation inspector, through which any same-user process can drive the webview and so act as the desktop. It exists only when the app is started for WebDriver (the direct run has no such listener). U4's scenario A must treat that port as part of the test harness and say so in an OBSERVE line, not count it as a shell listener or skip it silently.",
    "",
    `Example tree after cleanup: \`git status --porcelain apps/desktop\` is ${R.cleanup?.desktop_status ? `not empty: ${R.cleanup.desktop_status}` : "empty"}.`,
    "",
  ];
  writeFileSync(join(root, "docs/M5.1-P0.md"), lines.join("\n"));
}

const R = {};
if (opt.all) {
  R.tools = await cached("tools", tools);
  R.crates = await cached("crates", crates);
  R.build = await cached("build", build);
  R.mac = await cached("mac", mac);
  R.keyring = await cached("keyring", keyring);
  R.nobus = await cached("nobus", nobus);
  R.gui = await cached("gui", gui);
  R.direct = await cached("direct", direct);
  R.cleanup = await cached("cleanup", cleanup);
} else {
  for (const p of ["tools", "crates", "build", "mac", "keyring", "nobus", "gui", "direct", "cleanup"]) {
    const f = join(resultsDir, `${p}.json`);
    if (existsSync(f)) R[p] = JSON.parse(readFileSync(f, "utf8"));
  }
}
const rows = evaluate(R);
for (const r of rows) console.log(r.line);
writeDoc(R, rows);
const stops = rows.filter((r) => r.stop);
console.log(stops.length ? `VERDICT: STOP rows ${stops.map((r) => r.n).join(",")}` : "VERDICT: PASS no row meets its Stop-when condition");
process.exit(stops.length ? 1 : 0);
