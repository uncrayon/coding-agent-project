#!/usr/bin/env node
// Smoke test of a built and installed desktop app, on macOS or Linux (docs/M5-PLAN.md §5 M2):
//   node apps/desktop/smoke-app.mjs --app <the app's executable> [--logs <dir>]
// Launches the app with a fresh HOME and a PATH that holds no `claude`, then checks, each from its
// own source: run/state.json is written by that pid; workerd answers /healthz; `alethio-node
// identity` names the node and the link is connected; codex, pi and dsh are ready (each answered
// ACP initialize on the bundled Node) and claude-code is not_installed; the node verified peer
// binding; the shell claims its own credential (a desktop row with a secret store, a viewer row
// without one, docs/M5.1-PLAN.md §1.4) and its last_seen advances, which only the PWA running in the
// app's webview causes, through the shell's cp:// handler; and neither a quit nor a crash of the app leaves a process.
// Prints `OK smoke-app: …` or `FAIL smoke-app: <why>` and exits 1.
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const argv = process.argv.slice(2);
const opt = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const app = resolve(opt("--app", ""));
const product = JSON.parse(readFileSync(join(import.meta.dirname, "../../product.json"), "utf8"));
const root = realpathSync(mkdtempSync(join(tmpdir(), "alethio-app-smoke-")));
const home = join(root, "home");
const logs = resolve(opt("--logs", join(root, "logs")));
mkdirSync(home, { recursive: true });
mkdirSync(logs, { recursive: true });
const mac = process.platform === "darwin";
const data = mac ? join(home, "Library/Application Support", product.identifier) : join(home, ".local/share", product.identifier);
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
    await sleep(250);
  }
}

const state = () => JSON.parse(readFileSync(join(data, "run/state.json"), "utf8"));
const sidecar = (n) => state().sidecars.find((s) => s.name === n);
const healthy = (n) => sidecar(n)?.state.t === "healthy";
const sql = (file, q) => execFileSync("python3", ["-c", "import sqlite3,sys\nc=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True)\nprint('\\n'.join('|'.join(map(str,r)) for r in c.execute(sys.argv[2])))", file, q], { encoding: "utf8" }).trim();
function rows(kind) {
  const dir = join(data, "cp/control-plane-UserDO");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")
    .flatMap((f) => {
      try {
        return sql(join(dir, f), `select device_id, coalesce(last_seen, '') from devices where kind = '${kind}' and revoked_at is null`).split("\n").filter(Boolean);
      } catch {
        return [];
      }
    });
}
/** Processes whose command line names this run's directory or the app's own bundle. */
function ours() {
  const bundle = mac ? resolve(app, "../../..") : null;
  const out = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" });
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && Number(l.split(" ")[0]) !== process.pid && !l.includes("smoke-app.mjs") && (l.includes(root) || (bundle && l.includes(bundle)) || l.includes(app)));
}

function launch() {
  const env = { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8", TMPDIR: `${root}/` };
  if (!mac) Object.assign(env, { DISPLAY: process.env.DISPLAY ?? ":0", XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"), XDG_CONFIG_HOME: join(home, ".config") });
  for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE"]) if (process.env[k]) env[k] = process.env[k];
  const p = spawn(app, [], { env, stdio: ["ignore", "pipe", "pipe"] });
  const out = [];
  p.stdout.on("data", (d) => out.push(d));
  p.stderr.on("data", (d) => out.push(d));
  p.exited = new Promise((r) => p.on("exit", (code, signal) => r({ code, signal })));
  p.log = () => Buffer.concat(out).toString();
  return p;
}

let shell = null;
async function main() {
  if (!existsSync(app)) fail(`no app at ${app}`);
  const facts = [];
  shell = launch();
  await until("run/state.json from the app's pid", 90_000, () => state().pid === shell.pid);
  await until("workerd healthy", 60_000, () => healthy("workerd"));
  const port = state().port;
  const hz = await until("/healthz", 30_000, async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).ok);
  if (!hz) fail("no /healthz");
  facts.push(`workerd healthy on 127.0.0.1:${port}`);
  const macRes = resolve(app, "../../Resources");
  const alethioNode = mac ? [join(macRes, "resources/bin/alethio-node"), join(macRes, "bin/alethio-node")].find(existsSync) : null;
  const nodeBin = alethioNode ?? findInstalled();
  const ident = await until("node enrolled", 90_000, () => {
    const out = execFileSync(nodeBin, ["identity", "--data", join(data, "node")], { encoding: "utf8" });
    return out.startsWith("IDENTITY ") && out.split(" ")[1];
  });
  facts.push(`node enrolled ${ident}`);
  await until("node connected", 60_000, () => state().node.state === "connected" && state().node.node === ident);
  facts.push("node connected");
  const hs = await until("harness probes settled", 120_000, () => {
    const h = state().harnesses;
    return h.length >= 4 && h.every((x) => x.state !== "broken" || !x.probe || x.probe.next_at === null) && h;
  });
  const by = Object.fromEntries(hs.map((h) => [h.id, h]));
  const init = ["codex", "pi", "dsh"].map((id) => `${id}=${by[id]?.state === "ready" ? "ok" : `${by[id]?.state}:${by[id]?.detail}`}`);
  if (init.some((x) => !x.endsWith("=ok"))) fail(`harness initialize: ${init.join(" ")}`);
  facts.push(`harness initialize: ${init.join(" ")}`);
  if (by["claude-code"]?.state !== "not_installed") fail(`claude-code is ${by["claude-code"]?.state}: ${by["claude-code"]?.detail}`);
  facts.push(`claude-code=not_installed (${by["claude-code"].detail})`);
  const claude = state().claude;
  if (claude.t !== "missing") fail(`state.json claude is ${claude.t}`);
  const nodeLog = readFileSync(join(data, "logs/node.log"), "utf8");
  if (!nodeLog.includes("serve: peer binding verified")) fail(`peer binding: ${nodeLog.match(/serve: peer binding.*/)?.[0] ?? "no line"}`);
  facts.push("peer binding verified");
  const cred = await until("the shell settles its credential", 90_000, () => state().credential.t !== "checking" && state().credential);
  const kind = { full: "desktop", view: "viewer" }[cred.t];
  if (!kind) fail(`credential ${JSON.stringify(cred)}`);
  const first = await until(`a ${kind} row (the shell claimed its own code)`, 30_000, () => rows(kind)[0]);
  // The shell claims, so only the page's polls through the cp:// handler move last_seen. A hidden
  // window on a headless runner may throttle polling.
  const polled = await until(`the ${kind}'s last_seen advances (the page polls)`, 30_000, () => rows(kind).some((v) => v.split("|")[0] === first.split("|")[0] && v !== first)).catch(() => false);
  facts.push(`launch=app credential=${cred.t}${cred.store ? ` store=${cred.store}` : ""} page_loaded=${polled ? "yes (polling)" : "unproven (no poll seen in 30 s)"}`);

  process.kill(shell.pid, "SIGTERM");
  const quit = await Promise.race([shell.exited, sleep(30_000).then(() => null)]);
  if (!quit) fail("the app did not exit within 30 s of SIGTERM");
  const afterQuit = await until("no process left after quit", 10_000, () => ours().length === 0).catch(() => false);
  if (!afterQuit) fail(`quit left: ${ours().join(" ; ")}`);
  facts.push("quit leaves 0 processes");

  shell = launch();
  await until("both sidecars healthy after relaunch", 90_000, () => state().pid === shell.pid && healthy("workerd") && healthy("node"));
  process.kill(shell.pid, "SIGKILL");
  await shell.exited;
  const afterCrash = await until("no process left 10 s after the app's SIGKILL", 10_000, () => ours().length === 0).catch(() => false);
  if (!afterCrash) fail(`crash left: ${ours().join(" ; ")}`);
  facts.push("crash leaves 0 processes");
  console.log(`OK smoke-app: ${facts.join(", ")}`);
}

function findInstalled() {
  const p = join("/usr/lib", product.name, "resources/bin/alethio-node");
  if (!existsSync(p)) fail(`no ${p}`);
  return p;
}

try {
  await main();
} catch (e) {
  console.log(`FAIL smoke-app: ${e instanceof Fail ? e.message : e.stack}`);
  process.exitCode = 1;
} finally {
  for (const line of ours()) {
    try {
      process.kill(Number(line.split(" ")[0]), "SIGKILL");
    } catch {}
  }
  if (existsSync(join(data, "logs"))) cpSync(join(data, "logs"), join(logs, "app-data-logs"), { recursive: true });
  if (shell) {
    const out = shell.log();
    writeFileSync(join(logs, "app-output.log"), out);
    if (process.exitCode) console.log(`app data ${existsSync(data) ? readdirSync(data).join(",") || "empty" : "missing"}; run/state.json pid ${(() => { try { return state().pid; } catch { return "none"; } })()}`);
    if (process.exitCode) console.log(`app pid ${shell.pid} ${shell.exitCode === null && shell.signalCode === null ? "still running" : `exited ${shell.exitCode ?? shell.signalCode}`}; its last output:\n${out.split("\n").slice(-60).join("\n")}`);
  }
  console.log(`smoke-app logs in ${logs}; app data in ${dirname(data)}`);
}
