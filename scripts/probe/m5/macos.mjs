#!/usr/bin/env node
// The macOS half of P0 (docs/M5-PLAN.md §5, rows M2 to M7), run on the runner by the probe job of
// the temporary desktop.yml that `scripts/ci-mac.sh --probe` pushes. Each part writes its result to
// <out>/<part>.json and never stops the others; the last line is the PROBE_M5_MAC summary (billed
// minutes are added by ci-mac.sh from the timing endpoint). On Linux, `--dry` runs the portable
// parts so the script can be checked before a run is spent.
//
//   node scripts/probe/m5/macos.mjs --out <dir> [--dry] [--budget-min 22] [--only all|peer,dmg,...]
//
// --budget-min bounds the run: the cold node build, last, gets what is left of it.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: opt } = parseArgs({ options: { out: { type: "string" }, dry: { type: "boolean", default: false }, "budget-min": { type: "string", default: "22" }, only: { type: "string", default: "all" } } });
const root = join(import.meta.dirname, "../../..");
const here = import.meta.dirname;
const out = opt.out;
mkdirSync(out, { recursive: true });
const mac = process.platform === "darwin";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const work = join(root, ".probe/m5/mac");
mkdirSync(work, { recursive: true });
const NODE = { version: "v22.23.4", sha256: { arm64: "c9e1dbc748b33ed2d14f42445191ecaf14c56259c7a9a26d0042c49ec2b66428", x64: "efcc2b0db6f94bf53eddb038fe2b370277a042bd29e4f19b8f8e23598795b819" } };
const deadline = Date.now() + Number(opt["budget-min"]) * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, args, o = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20, timeout: o.timeout ?? 600_000, cwd: o.cwd ?? root, env: o.env ?? process.env, input: o.input });
  return { code: r.status, signal: r.signal, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), error: r.error?.message };
};
const tail = (s, n = 1200) => String(s ?? "").slice(-n);
const results = {};

const only = new Set(opt.only.split(",").filter(Boolean));
async function part(name, fn) {
  if (!only.has("all") && !only.has(name) && !["node_runtime", "runner"].includes(name)) return (results[name] = { skipped: "not in --only" });
  const t0 = Date.now();
  let r;
  try {
    r = await fn();
  } catch (e) {
    r = { error: String(e?.stack ?? e).slice(0, 2000) };
  }
  r.ms = Date.now() - t0;
  results[name] = r;
  writeFileSync(join(out, `${name}.json`), JSON.stringify(r, null, 2));
  console.log(`PART ${name} ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

// ---------- the official Node tarball ----------

function officialNode() {
  if (!mac) return { bin: process.execPath, verified: "host-node (dry run)" };
  const name = `node-${NODE.version}-darwin-${arch}`;
  const tgz = join(work, `${name}.tar.gz`);
  if (!existsSync(tgz)) execFileSync("curl", ["-fsSL", "-o", tgz, `https://nodejs.org/dist/${NODE.version}/${name}.tar.gz`]);
  const sha = createHash("sha256").update(readFileSync(tgz)).digest("hex");
  if (sha !== NODE.sha256[arch]) throw new Error(`node tarball sha256 ${sha} != ${NODE.sha256[arch]}`);
  const dir = join(work, name);
  if (!existsSync(dir)) execFileSync("tar", ["-xzf", tgz, "-C", work]);
  return { bin: join(dir, "bin/node"), dir, verified: sha };
}

// ---------- parts ----------

async function runner() {
  return {
    platform: process.platform,
    arch,
    sw_vers: sh("sw_vers", []).out,
    uname: sh("uname", ["-a"]).out,
    user: sh("id", ["-un"]).out,
    session: sh("launchctl", ["managername"]).out || null,
    cpus: sh("sysctl", ["-n", "hw.ncpu"]).out || null,
    xcode: sh("xcode-select", ["-p"]).out || null,
    firewall: sh("/usr/libexec/ApplicationFirewall/socketfilterfw", ["--getglobalstate"]).out || null,
    df: sh("df", ["-h", "/"]).out,
  };
}

async function peer(node) {
  const dir = join(here, "peer-probe");
  const target = join(work, "target-peer");
  let b = sh("cargo", ["build", "--release", "--quiet", "--locked"], { cwd: dir, env: { ...process.env, CARGO_TARGET_DIR: target } });
  let fallback = null;
  if (b.code !== 0 && mac) {
    // libproc's build script runs bindgen on <libproc.h> from the Command Line Tools SDK path; when
    // that path is missing, point clang at the active SDK and Xcode's libclang instead.
    const sdk = sh("xcrun", ["--show-sdk-path"]).out;
    const dev = sh("xcode-select", ["-p"]).out;
    fallback = { first_error: tail(b.err, 1500), sdk, dev };
    b = sh("cargo", ["build", "--release", "--quiet", "--locked"], { cwd: dir, env: { ...process.env, CARGO_TARGET_DIR: target, BINDGEN_EXTRA_CLANG_ARGS: `-isysroot ${sdk}`, LIBCLANG_PATH: join(dev, "Toolchains/XcodeDefault.xctoolchain/usr/lib") } });
  }
  if (b.code !== 0) return { build: "failed", err: tail(b.err, 3000), fallback };
  const bin = join(target, "release/peer-probe");
  const s = sh(bin, ["serve", node.bin, join(here, "peer-client.mjs")], { timeout: 60_000 });
  const lines = s.out.split("\n").filter((l) => l.startsWith("PEER "));
  const res = (who) => /result=(\w+)/.exec(lines.find((l) => l.startsWith(`PEER ${who} `)) ?? "")?.[1] ?? "missing";
  const lsof = (who) => /lsof=(\w+)/.exec(lines.find((l) => l.startsWith(`PEER ${who} `)) ?? "")?.[1] ?? "missing";
  return { build: fallback ? "ok-with-sdk-fallback" : "ok", fallback, clt_sdk: existsSync("/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk/usr/include/libproc.h"), lines, rust: res("rust"), node: res("node"), foreign: res("foreign"), lsof_rust: lsof("rust"), lsof_node: lsof("node"), exit: s.code, err: tail(s.err), bin };
}

async function kqueue(bin) {
  if (!bin) return { result: "no-binary" };
  const victim = spawn("sleep", ["60"], { stdio: "ignore", detached: true });
  const watcher = spawn(bin, ["watch", String(victim.pid)], { stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  watcher.stdout.on("data", (d) => (text += d));
  const exited = new Promise((r) => watcher.on("exit", r));
  await sleep(1000);
  const killedAt = Date.now();
  process.kill(victim.pid, "SIGKILL");
  await exited;
  const fired = /KQUEUE fired ms=(\d+)/.exec(text);
  return { line: text.trim(), result: fired ? "fires" : "never", ms_after_kill: fired ? Date.now() - killedAt : null };
}

async function workerd() {
  const bin = join(root, "apps/control-plane/node_modules/workerd/bin/workerd");
  const data = join(work, "do-disk");
  rmSync(data, { recursive: true, force: true });
  mkdirSync(data, { recursive: true });
  const file = sh("file", [bin]).out;
  const start = async () => {
    const p = spawn(bin, ["serve", join(here, "do-probe.capnp"), "--control-fd=3", "-s", "http=127.0.0.1:0", "-d", `do-disk=${data}`], { stdio: ["ignore", "ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    const port = await new Promise((resolve, reject) => {
      let buf = "";
      p.stdio[3].on("data", (d) => {
        buf += d;
        const m = /"port":(\d+)/.exec(buf);
        if (m) resolve(Number(m[1]));
      });
      p.on("exit", (c) => reject(new Error(`workerd exited ${c}: ${tail(err)}`)));
      setTimeout(() => reject(new Error(`workerd did not listen: ${tail(err)}`)), 20_000);
    });
    return { p, port };
  };
  const a = await start();
  const inc1 = await (await fetch(`http://127.0.0.1:${a.port}/inc`, { method: "POST" })).text();
  const inc2 = await (await fetch(`http://127.0.0.1:${a.port}/inc`, { method: "POST" })).text();
  a.p.kill("SIGKILL");
  await new Promise((r) => a.p.on("exit", r));
  const b = await start();
  const after = await (await fetch(`http://127.0.0.1:${b.port}/count`)).text();
  b.p.kill("SIGKILL");
  return { file, inc: [inc1, inc2], after_restart: after, result: inc2 === "2" && after === "2" ? "ok" : "fail", files: readdirSync(data, { recursive: true }).map(String) };
}

/** One ACP initialize against a deploy tree, run by `node.bin`. */
async function initialize(node, cmd, args, env) {
  const child = spawn(node.bin, [...cmd, ...args], { env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  let buf = "";
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const t0 = Date.now();
  const reply = new Promise((resolve) => {
    child.stdout.on("data", (d) => {
      buf += d;
      for (const line of buf.split("\n")) {
        try {
          const m = JSON.parse(line);
          if (m.id === 1) resolve(m);
        } catch {}
      }
    });
    child.on("exit", (c) => resolve({ exited: c }));
    setTimeout(() => resolve({ timeout: true }), 60_000);
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } })}\n`);
  const m = await reply;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {}
  return { ok: Boolean(m.result), ms: Date.now() - t0, agent: m.result?.agentInfo ?? null, protocol: m.result?.protocolVersion ?? null, error: m.error ?? (m.result ? null : m), stderr: m.result ? null : tail(err) };
}

async function harnesses(node) {
  const trees = join(work, "trees");
  rmSync(trees, { recursive: true, force: true });
  const out = {};
  const entry = {
    codex: (t) => [join(t, "node_modules/@agentclientprotocol/codex-acp/dist/index.js")],
    pi: (t) => [join(t, "node_modules/pi-acp/dist/index.js")],
    dsh: (t) => [join(t, "node_modules/@deepseek-ai/dsh/lib/bin.js"), "--profile", "acp"],
  };
  for (const h of ["codex", "pi", "dsh"]) {
    const t = join(trees, h);
    const d = sh("pnpm", ["--filter", `@alethio/harness-${h}`, "deploy", "--legacy", "--prod", t]);
    if (d.code !== 0) {
      out[h] = { ok: false, deploy: tail(d.err) };
      continue;
    }
    const home = join(work, `home-${h}`);
    for (const d of [".codex", ".dsh", ".pi/agent"]) mkdirSync(join(home, d), { recursive: true });
    const env = { PATH: `${join(node.bin, "..")}:/usr/bin:/bin`, HOME: home, LANG: "en_US.UTF-8", TMPDIR: tmpdir(), CODEX_HOME: join(home, ".codex"), DSH_HOME: join(home, ".dsh"), DSH_TELEMETRY_DISABLED: "1", PI_ACP_PI_COMMAND: join(t, "node_modules/.bin/pi"), NO_BROWSER: "1" };
    out[h] = { du_mb: Number(sh("du", ["-sm", t]).out.split(/\s/)[0]), ...(await initialize(node, entry[h](t), [], env)) };
  }
  return { harnesses: out, ok: Object.entries(out).filter(([, v]) => v.ok).map(([k]) => k) };
}

/** Runs the app binary once; the page server log says what the WKWebView fetched. */
async function launchOnce(bin, logFile, host, label, ms = 9000) {
  const server = spawn(process.execPath, [join(here, "page-server.mjs"), "--log", logFile], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise((resolve) => server.stdout.on("data", (d) => /LISTENING (\d+)/.test(d) && resolve(Number(/LISTENING (\d+)/.exec(d)[1]))));
  const t0 = Date.now();
  const app = spawn(bin, [], { env: { ...process.env, PROBE_PORT: String(port), PROBE_HOST: host, PROBE_EXIT_AFTER_MS: String(ms) }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  app.stdout.on("data", (d) => (stdout += d));
  app.stderr.on("data", (d) => (stderr += d));
  const code = await new Promise((r) => {
    app.on("exit", (c, s) => r({ code: c, signal: s }));
    setTimeout(() => (app.kill("SIGKILL"), r({ code: null, signal: "timeout" })), ms + 20_000);
  });
  server.kill();
  const log = existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.at >= t0) : [];
  const whoami = log.filter((e) => e.path === "/whoami");
  return { label, host, exit: code, hello: stdout.split("\n").find((l) => l.startsWith("HELLO")) ?? null, page_loaded: log.some((e) => e.path === "/remote"), requests: log.map((e) => `${e.method} ${e.path} cookie=${e.cookie ? e.cookie.replace(/=[sp][0-9a-f]+/g, "=<v>") : "none"}`), first_cookie: whoami[0]?.cookie ? whoami[0].cookie.replace(/=[sp][0-9a-f]+/g, "=<v>") : null, stderr: tail(stderr, 600) };
}

function listLibrary(identifier) {
  const roots = ["Library/WebKit", "Library/Caches", "Library/HTTPStorages", "Library/Application Support", "Library/Saved Application State", "Library/Preferences", "Library/Cookies"].map((r) => join(homedir(), r));
  const hits = [];
  for (const r of roots) {
    if (!existsSync(r)) continue;
    for (const e of readdirSync(r)) if (e.includes(identifier) || e.includes("tauri-hello")) hits.push(join(r, e).replace(homedir(), "~"));
  }
  return hits;
}

async function dmg(node) {
  if (!mac) return { skipped: "not macOS" };
  const app = join(here, "tauri-hello");
  const cli = join(work, "cli");
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, "package.json"), '{"private":true}');
  const ni = sh("npm", ["install", "--no-audit", "--no-fund", "@tauri-apps/cli@2.12.4"], { cwd: cli });
  if (ni.code !== 0) return { build: "cli-install-failed", err: tail(ni.err) };
  const res = join(app, "resources");
  mkdirSync(res, { recursive: true });
  cpSync(node.bin, join(res, "node"));
  const nested = sh("codesign", ["--force", "--sign", "-", "--timestamp=none", join(res, "node")]);
  const conf = join(work, "tauri.mac.json");
  writeFileSync(conf, JSON.stringify({ bundle: { resources: ["resources/node"], macOS: { signingIdentity: "-" } } }));
  const target = join(work, "target-hello");
  const t0 = Date.now();
  const b = sh(join(cli, "node_modules/.bin/tauri"), ["build", "--bundles", "app,dmg", "--config", conf, "--", "--locked"], { cwd: app, env: { ...process.env, CARGO_TARGET_DIR: target, CI: "true" }, timeout: 1_500_000 });
  const tauri_build_ms = Date.now() - t0;
  writeFileSync(join(out, "tauri-build.log"), `${b.out}\n${b.err}`);
  const bundleDir = join(target, "release/bundle");
  const dmgDir = join(bundleDir, "dmg");
  const dmgFile = existsSync(dmgDir) ? readdirSync(dmgDir).filter((f) => f.endsWith(".dmg")).map((f) => join(dmgDir, f))[0] : null;
  if (b.code !== 0 || !dmgFile) return { build: "failed", tauri_build_ms, nested_sign: nested.code, err: tail(`${b.out}\n${b.err}`, 3000) };
  const r = { build: "ok", tauri_build_ms, nested_sign: nested.code === 0 ? "ok" : nested.err, dmg_mb: Math.round(statSync(dmgFile).size / 1e5) / 10, dmg: dmgFile };
  // Copy the app out of the mounted DMG, as a user would.
  const mnt = join(work, "mnt");
  mkdirSync(mnt, { recursive: true });
  const at = sh("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mnt, dmgFile]);
  r.attach = at.code === 0 ? "ok" : at.err;
  const appName = readdirSync(mnt).find((f) => f.endsWith(".app"));
  const installed = join(work, "Applications");
  rmSync(installed, { recursive: true, force: true });
  mkdirSync(installed, { recursive: true });
  sh("ditto", [join(mnt, appName), join(installed, appName)]);
  sh("hdiutil", ["detach", mnt]);
  const appPath = join(installed, appName);
  const bin = join(appPath, "Contents/MacOS", readdirSync(join(appPath, "Contents/MacOS"))[0]);
  const dv = sh("codesign", ["-dv", "--verbose=2", appPath]);
  r.codesign_dv = (dv.err || dv.out).split("\n").filter((l) => /Signature|Identifier|Format|CodeDirectory|TeamIdentifier/.test(l));
  r.signature = /Signature=adhoc/.test(dv.err + dv.out) ? "adhoc" : "other";
  const vf = sh("codesign", ["--verify", "--strict", "--deep", "--verbose=2", appPath]);
  r.verify = vf.code === 0 ? "ok" : tail(vf.err);
  const nestedDv = sh("codesign", ["-dv", join(appPath, "Contents/Resources/resources/node")]);
  r.nested_node = /Signature=adhoc/.test(nestedDv.err) ? "adhoc" : tail(nestedDv.err, 300);
  r.binary = bin.replace(work, "<work>");
  r.file = sh("file", [bin]).out.replace(work, "<work>");
  // Launches: two on 127.0.0.1 (the cookie on the second), two on localhost.
  const logFile = join(work, "pages.jsonl");
  const before = listLibrary("dev.alethio.probe.hello");
  r.launches = [];
  for (const [host, label] of [["127.0.0.1", "ip-1"], ["127.0.0.1", "ip-2"], ["localhost", "lh-1"], ["localhost", "lh-2"]]) r.launches.push(await launchOnce(bin, logFile, host, label));
  r.webkit_files = listLibrary("dev.alethio.probe.hello").filter((p) => !before.includes(p));
  r.page_loaded = r.launches[0].page_loaded ? "yes" : "no";
  r.launch = r.launches[0].hello ? "app" : "none";
  // Quarantine, as a browser download would set it.
  const q = join(work, "Quarantined");
  rmSync(q, { recursive: true, force: true });
  mkdirSync(q, { recursive: true });
  sh("ditto", [appPath, join(q, appName)]);
  const qApp = join(q, appName);
  const qbin = join(qApp, "Contents/MacOS", readdirSync(join(qApp, "Contents/MacOS"))[0]);
  const qv = `0081;${Math.floor(Date.now() / 1000).toString(16)};Safari;${randomBytes(4).toString("hex")}`;
  sh("xattr", ["-w", "-r", "com.apple.quarantine", qv, qApp]);
  r.quarantine = { xattr: sh("xattr", ["-p", "com.apple.quarantine", qbin]).out, spctl: sh("spctl", ["-a", "-vv", qApp]).err || sh("spctl", ["-a", "-vv", qApp]).out };
  r.quarantine.exec = await launchOnce(qbin, logFile, "127.0.0.1", "quarantined-exec", 6000);
  const openOut = join(work, "open-stdout.txt");
  rmSync(openOut, { force: true });
  const op = sh("open", ["-n", "-W", "--stdout", openOut, "--env", "PROBE_EXIT_AFTER_MS=6000", qApp], { timeout: 40_000 });
  const opened = existsSync(openOut) ? readFileSync(openOut, "utf8") : "";
  const exe = /exe=(\S+)/.exec(opened)?.[1] ?? null;
  r.quarantine.open = { code: op.code, signal: op.signal, err: tail(op.err, 400), ran: Boolean(exe), exe: exe?.replace(work, "<work>") ?? null, translocated: exe ? exe.includes("AppTranslocation") : null };
  sh("xattr", ["-dr", "com.apple.quarantine", qApp]);
  r.quarantine.after_xattr_dr = await launchOnce(qbin, logFile, "127.0.0.1", "after-xattr-dr", 6000);
  const qe = r.quarantine.exec;
  r.quarantine.behavior = `${qe.hello ? "exec_runs" : qe.exit?.signal ? `exec_${qe.exit.signal}` : "exec_refused"}+open_${r.quarantine.open.ran ? (r.quarantine.open.translocated ? "translocated" : "runs") : "refused"}${r.quarantine.after_xattr_dr.hello ? "+xattr_dr_runs" : "+xattr_dr_fails"}`;
  rmSync(res, { recursive: true, force: true });
  return r;
}

async function nodeBuild() {
  if (opt.dry) return { skipped: "dry" };
  const t0 = Date.now();
  const left = deadline - t0 - 30_000;
  if (left < 120_000) return { result: "skipped", reason: `only ${Math.round(left / 1000)} s of the budget left` };
  const b = sh("cargo", ["build", "--release", "--locked", "-p", "alethio-node"], { timeout: left });
  if (b.signal) return { result: "timeout", ms: Date.now() - t0, crates: (b.err.match(/Compiling /g) ?? []).length };
  const errors = (b.err.match(/^error(\[E\d+\])?: .*$/gm) ?? []).slice(0, 8);
  return { result: b.code === 0 ? "ok" : "failed", ms: Date.now() - t0, errors, crates: (b.err.match(/Compiling /g) ?? []).length };
}

function caches() {
  const du = (p) => (existsSync(p) ? Number(sh("du", ["-sm", p]).out.split(/\s/)[0]) : 0);
  return { cargo_registry_mb: du(join(homedir(), ".cargo/registry")), target_mb: du(join(root, "target")), target_peer_mb: du(join(work, "target-peer")), target_hello_mb: du(join(work, "target-hello")), pnpm_store_mb: du(sh("pnpm", ["store", "path"]).out) };
}

const node = await part("node_runtime", async () => officialNode());
await part("runner", runner);
const p = await part("peer", () => peer(node));
await part("kqueue", () => kqueue(p.bin));
await part("workerd", workerd);
await part("harnesses", () => harnesses(node));
await part("dmg", () => dmg(node));
await part("node_build", nodeBuild);
await part("caches", async () => caches());

const R = results;
const d = R.dmg ?? {};
const fw = /enabled|disabled|State = (\d)/i.exec(R.runner?.firewall ?? "")?.[0]?.replace(/\s+/g, "") ?? "unknown";
console.log(
  `PROBE_M5_MAC ${arch} runner=${R.runner?.error ? "error" : "ok"} peer_rust=${R.peer?.rust ?? "error"} peer_node=${R.peer?.node ?? "error"} peer_foreign=${R.peer?.foreign ?? "error"} kqueue=${R.kqueue?.result ?? "error"} workerd=${R.workerd?.result ?? "error"} harnesses=${(R.harnesses?.ok ?? []).join(",") || "none"} dmg=${d.signature ?? d.build ?? "error"} verify=${d.verify === "ok" ? "ok" : "fail"} launch=${d.launch ?? "none"} page_loaded=${d.page_loaded ?? "no"} quarantine=${d.quarantine?.behavior ?? "unknown"} firewall=${fw} node_build=${R.node_build?.result ?? "error"}:${Math.round((R.node_build?.ms ?? 0) / 1000)}s tauri_build=${Math.round((d.tauri_build_ms ?? 0) / 1000)}s`,
);
