#!/usr/bin/env node
// P0 of docs/M4-PLAN.md §5: the seventeen [P0] facts, settled by running the thing on local workerd,
// real Cloudflare (as the probe Worker alethio-dev-p0, never alethio-dev), Celld and Docker. Results
// are cached per part in .probe/m4/results/<part>.json; --fresh <part,...> reruns a part, --only
// <part,...> runs just those. Every temporary resource is listed in .probe/m4/results/temporary.json
// and deleted before the run ends; the run fails if one is left.
//
//   node scripts/probe/m4-probe.mjs --all [--fresh cf,container] [--only dolt]
//
// Budget: at most 4 deepseek-flash turns (rows 8 and 10 spend one each) and at most 10 000
// Cloudflare rows written (rows 1, 13, 14 and 15 write about 2 100).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { HARNESS, MODEL, Rpc, killGroup, root, sleep, startLine, watchPeers, writeFile } from "./m3-lib.mjs";
import { startForwarder } from "../e2e/forward.mjs";

const { values: opt } = parseArgs({
  options: { all: { type: "boolean", default: false }, fresh: { type: "string", default: "" }, only: { type: "string", default: "" } },
});
if (!opt.all) {
  console.error("usage: m4-probe.mjs --all [--fresh <part,...>] [--only <part,...>]");
  process.exit(2);
}

const IMAGES = JSON.parse(readFileSync(join(root, "scripts/e2e/images.json"), "utf8")).images;
const IMG = Object.fromEntries(IMAGES.map((i) => [i.id, i.ref]));
const base = join(root, ".probe/m4");
const resultsDir = join(base, "results");
mkdirSync(resultsDir, { recursive: true });
const fresh = new Set(opt.fresh.split(",").filter(Boolean));
const only = new Set(opt.only.split(",").filter(Boolean));
const TURN_BUDGET = 4;
const ROW_BUDGET = 10_000;
const P0_WORKER = "alethio-dev-p0";
const DEV_WORKER = "alethio-dev";
const PORT = 8840;
const require = createRequire(join(root, "apps/control-plane/package.json"));
const WRANGLER = join(root, "apps/control-plane/node_modules/.bin/wrangler");
const WORKERD = join(root, "apps/control-plane/node_modules/.bin/workerd");
const ESBUILD_BIN = join(root, "node_modules/.pnpm/@esbuild+linux-x64@0.28.2/node_modules/@esbuild/linux-x64/bin/esbuild");
let turns = 0;
const rnd = (n = 4) => randomBytes(n).toString("hex");
const sha256File = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
const df = () => Number(execFileSync("df", ["-B1", "--output=avail", "/"], { encoding: "utf8" }).split("\n")[1]) / 1e9;
const gb = (n) => Math.round(n * 10) / 10;

// ---------- cache and temporary resources ----------

const tempFile = join(resultsDir, "temporary.json");
const temp = existsSync(tempFile) ? JSON.parse(readFileSync(tempFile, "utf8")) : { created: [], deleted: [] };
const saveTemp = () => writeFileSync(tempFile, JSON.stringify(temp, null, 2));
const created = (r) => (temp.created.includes(r) || temp.created.push(r), saveTemp());
const deleted = (r) => (temp.deleted.includes(r) || temp.deleted.push(r), saveTemp());

async function cached(part, fn) {
  if (only.size && !only.has(part)) {
    const file = join(resultsDir, `${part}.json`);
    return existsSync(file) ? { ...JSON.parse(readFileSync(file, "utf8")), cached: true } : { part, skipped: true };
  }
  const file = join(resultsDir, `${part}.json`);
  if (existsSync(file) && !fresh.has(part)) return { ...JSON.parse(readFileSync(file, "utf8")), cached: true };
  const before = turns;
  const r = { part, at: new Date().toISOString(), ...(await fn()) };
  r.turns_spent = turns - before;
  writeFileSync(file, JSON.stringify(r, null, 2));
  return r;
}

// ---------- Cloudflare ----------

function curl(args, input) {
  const r = spawnSync("curl", ["-sS", "--max-time", "180", ...args], { input, encoding: "utf8", maxBuffer: 64 << 20 });
  return { code: r.status, out: r.stdout, err: r.stderr.trim() };
}
function cfApi(method, path, body) {
  const r = curl(["-X", method, `https://api.cloudflare.com/client/v4${path}`, "-H", "content-type: application/json", ...(body ? ["--data-binary", "@-"] : [])], body ? JSON.stringify(body) : undefined);
  try {
    return JSON.parse(r.out);
  } catch {
    return { success: false, raw: r.out.slice(0, 500), err: r.err };
  }
}
let accountId = null;
function account() {
  if ((accountId ??= process.env.CLOUDFLARE_ACCOUNT_ID)) return accountId;
  const r = cfApi("GET", "/accounts");
  if (r.success) return (accountId = r.result[0]?.id);
  console.error(`m4-probe: Cloudflare rejected GET /accounts: ${JSON.stringify(r.errors ?? r).slice(0, 300)}`);
  process.exit(1);
}
const SUBDOMAIN = (() => {
  const r = account() ? cfApi("GET", `/accounts/${account()}/workers/subdomain`) : null;
  if (r?.result?.subdomain) return r.result.subdomain;
  console.error(`m4-probe: cannot resolve the account's workers.dev subdomain: ${r ? JSON.stringify(r.errors ?? r).slice(0, 300) : "GET /accounts listed no account; set CLOUDFLARE_ACCOUNT_ID"}`);
  process.exit(1);
})();
const P0_URL = `https://${P0_WORKER}.${SUBDOMAIN}.workers.dev`;
const cfEnv = () => ({ ...process.env, CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN || "proxy-injected", CLOUDFLARE_ACCOUNT_ID: account(), WRANGLER_SEND_METRICS: "false" });

const probeKey = (() => {
  const f = join(base, "probe-key");
  if (!existsSync(f)) writeFile(f, rnd(16));
  return readFileSync(f, "utf8").trim();
})();

/** POST to the probe Worker's DO op; returns { status, json, err }. */
function probeOp(origin, name, op, body, raw) {
  const args = ["-X", "POST", `${origin}/do/${name}/${op}`, "-H", `x-probe-key: ${probeKey}`, "-w", "\n%{http_code}"];
  if (raw) args.push("--data-binary", `@${raw}`, "-H", "content-type: application/octet-stream");
  else if (body !== undefined) args.push("--data-binary", "@-", "-H", "content-type: application/json");
  const r = curl(args, raw ? undefined : body === undefined ? undefined : JSON.stringify(body));
  const lines = r.out.trimEnd().split("\n");
  const status = Number(lines.pop());
  let json = null;
  try {
    json = JSON.parse(lines.join("\n"));
  } catch {}
  return { status, json, text: lines.join("\n").slice(0, 400), err: r.err };
}

// ---------- build the probe bundle ----------

async function buildProbe() {
  const out = join(base, "bundle");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const stubs = join(base, "stubs");
  writeFile(join(stubs, "pako.js"), "export default {};\n");
  writeFile(join(stubs, "isogit.js"), "export const GitPackIndex = null;\n");
  writeFile(join(stubs, "wasm.js"), "export default null;\n");
  writeFile(join(stubs, "lean.js"), `import { indexers } from ${JSON.stringify(join(root, "spikes/m0-5-baby-pando/src/indexers.js"))};\nexport const lean = indexers.lean;\n`);
  const { build } = require("esbuild");
  await build({
    entryPoints: [join(root, "scripts/probe/m4/worker.js")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    outfile: join(out, "worker.js"),
    external: ["node:*", "cloudflare:*"],
    alias: { lean: join(stubs, "lean.js"), pako: join(stubs, "pako.js"), "isomorphic-git": join(stubs, "isogit.js") },
    plugins: [{ name: "wasm-stub", setup: (b) => b.onResolve({ filter: /\.wasm$/ }, () => ({ path: join(stubs, "wasm.js") })) }],
    logLevel: "error",
  });
  return join(out, "worker.js");
}

const probeConfig = (dir, extra = {}) =>
  writeFile(
    join(dir, "wrangler.jsonc"),
    JSON.stringify(
      {
        name: P0_WORKER,
        main: "worker.js",
        no_bundle: true,
        compatibility_date: "2026-10-01",
        compatibility_flags: ["nodejs_compat"],
        durable_objects: { bindings: [{ name: "PROBE", class_name: "Probe" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Probe"] }],
        ...extra,
      },
      null,
      2,
    ),
  );

function scriptExists(name) {
  const r = cfApi("GET", `/accounts/${account()}/workers/scripts/${name}/settings`);
  return { exists: r.success === true, code: r.errors?.[0]?.code ?? null, message: r.errors?.[0]?.message ?? null, result: r.result ?? null };
}

async function deployP0(bundle) {
  const dir = join(base, "cf");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(bundle, join(dir, "worker.js"));
  probeConfig(dir, { workers_dev: true });
  created(`worker ${P0_WORKER} (and its Probe DO namespace)`);
  const r = spawnSync(WRANGLER, ["deploy", "--config", join(dir, "wrangler.jsonc"), "--var", `PROBE_KEY:${probeKey}`], { cwd: dir, env: cfEnv(), encoding: "utf8" });
  const log = `${r.stdout}\n${r.stderr}`;
  writeFile(join(base, "logs/wrangler-deploy.log"), log.replaceAll(probeKey, "<probe key>"));
  if (r.status !== 0) throw new Error(`wrangler deploy failed: ${log.slice(-800)}`);
  const dry = spawnSync(WRANGLER, ["deploy", "--config", join(dir, "wrangler.jsonc"), "--dry-run", "--outdir", join(dir, "dry")], { cwd: dir, env: cfEnv(), encoding: "utf8" });
  for (let i = 0; i < 60; i++) {
    const h = curl(["-o", "/dev/null", "-w", "%{http_code}", `${P0_URL}/health`]);
    if (h.out === "200") return { uploaded_sha256: sha256File(join(dir, "worker.js")), dry_run_sha256: existsSync(join(dir, "dry/worker.js")) ? sha256File(join(dir, "dry/worker.js")) : null, dry_status: dry.status };
    await sleep(2000);
  }
  throw new Error(`${P0_URL}/health never answered 200`);
}

function deleteP0() {
  const r = cfApi("DELETE", `/accounts/${account()}/workers/scripts/${P0_WORKER}?force=true`);
  const after = scriptExists(P0_WORKER);
  if (!after.exists) deleted(`worker ${P0_WORKER} (and its Probe DO namespace)`);
  return { delete_success: r.success, after_code: after.code };
}

// ---------- parts ----------

async function partCf() {
  const bundle = await buildProbe();
  const out = { disk_before_gb: gb(df()) };
  out.deploy = await deployP0(bundle);
  out.triggers = probeOp(P0_URL, "p1", "triggers", {}).json;
  out.zlib = probeOp(P0_URL, "p1", "zlib", {}).json;

  // row 3: read the deployed module back
  const local = out.deploy.uploaded_sha256;
  const tries = {};
  for (const [label, path] of [["content_v2", `/workers/scripts/${P0_WORKER}/content/v2`], ["script", `/workers/scripts/${P0_WORKER}`]]) {
    const f = join(base, `cf/readback-${label}`);
    const r = spawnSync("curl", ["-sS", "-o", f, "-D", `${f}.headers`, "-w", "%{http_code}", `https://api.cloudflare.com/client/v4/accounts/${account()}${path}`], { encoding: "utf8" });
    const body = existsSync(f) ? readFileSync(f) : Buffer.alloc(0);
    const ctype = existsSync(`${f}.headers`) ? (/content-type:\s*([^\r\n]+)/i.exec(readFileSync(`${f}.headers`, "utf8"))?.[1] ?? "") : "";
    let moduleBytes = body;
    const boundary = /boundary=([^;\s]+)/.exec(ctype)?.[1];
    if (boundary) {
      const parts = body.toString("latin1").split(`--${boundary}`);
      const part = parts.find((p) => /name="worker\.js"/.test(p));
      if (part) moduleBytes = Buffer.from(part.slice(part.indexOf("\r\n\r\n") + 4).replace(/\r\n$/, ""), "latin1");
    }
    const sha = createHash("sha256").update(moduleBytes).digest("hex");
    tries[label] = { status: r.stdout, content_type: ctype, bytes: moduleBytes.length, sha256: sha, equal: sha === local };
  }
  out.readback = tries;

  // row 5: WebSocket through the proxy, curl then Chromium
  const key = randomBytes(16).toString("base64");
  const ws = curl(["--http1.1", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "6", "-H", "Connection: Upgrade", "-H", "Upgrade: websocket", "-H", "Sec-WebSocket-Version: 13", "-H", `Sec-WebSocket-Key: ${key}`, `${P0_URL}/ws`]);
  out.ws_curl = ws.out.trim();
  out.ws_chromium = await chromiumWs();

  // row 6: Node's fetch and HTTPS_PROXY
  const nodeFetch = (flag) => {
    const r = spawnSync(process.execPath, ["-e", `fetch(${JSON.stringify(`${P0_URL}/health`)}).then(r=>r.text()).then(t=>console.log("BODY "+t),e=>console.log("ERR "+(e.cause?.code??e.message)))`], { env: { ...process.env, ...(flag ? { NODE_USE_ENV_PROXY: "1" } : {}), NODE_NO_WARNINGS: "1" }, encoding: "utf8", timeout: 30_000 });
    return r.stdout.trim();
  };
  out.node_fetch = { with_flag: nodeFetch(true), without_flag: nodeFetch(false) };

  // row 13: packs of 4 to 64 MiB indexed in a DO on Cloudflare
  out.packs = [];
  for (const mib of [4, 8, 16, 32, 64]) {
    const pack = makePack(mib);
    const r = probeOp(P0_URL, `pack${mib}`, "index", undefined, pack.file);
    const err = r.json?.error ?? (r.status === 200 ? null : `${r.status} ${r.text}${r.err}`);
    const cls = r.json?.ok && r.json.count === pack.objects ? "ok" : /memory/i.test(err ?? "") ? "memory" : /cpu|exceeded.*time/i.test(err ?? "") ? "cpu" : "error";
    out.packs.push({ mib, bytes: pack.bytes, objects: pack.objects, largest_object: pack.largest, result: cls, detail: r.json ?? err });
    rmSync(pack.file, { force: true });
  }

  // row 15: apply cost
  probeOp(P0_URL, "apply", "apply_setup", {});
  out.apply = [];
  let seq = 0;
  const entry = (bytes) => ({ seq: ++seq, ts: new Date().toISOString(), changes: [{ t: "ship_rows", op: "put", row: { id: seq, data: randomBytes(bytes / 2).toString("hex") } }] });
  for (const n of [64, 128, 256]) {
    const batch = { entries: Array.from({ length: n }, () => entry(16 * 1024)) };
    const r = probeOp(P0_URL, "apply", "apply", batch);
    out.apply.push({ entries: n, bytes: JSON.stringify(batch).length, result: r.json?.ok ? "ok" : `error: ${r.json?.error ?? r.status}` });
  }
  const big = probeOp(P0_URL, "apply", "apply", { entries: [entry(1024 * 1024 - 4096)] });
  out.apply_one_mib_entry = big.json?.ok ? "ok" : `error: ${big.json?.error ?? big.status}`;
  const page = { rows: Array.from({ length: 64 }, (_, i) => ({ id: 100_000 + i, data: randomBytes(8 * 1024).toString("hex") })) };
  const imp = probeOp(P0_URL, "apply", "import", page);
  out.snapshot_page = { bytes: JSON.stringify(page).length, result: imp.json?.ok ? "ok" : `error: ${imp.json?.error ?? imp.status}` };

  // row 14: plan, limits, analytics after a 1000-row burst
  const burstAt = new Date(Date.now() - 60_000).toISOString();
  out.burst = probeOp(P0_URL, "burst", "burst", {}).json;
  out.plan = planAndLimits();
  out.analytics = await analytics(burstAt);
  out.rows_written_estimate = 2 * (64 + 128 + 256 + 1) + 64 + 1000 + 40;

  // row 12 needs the deployed Worker, so local workerd runs before the delete
  out.workerd = await localWorkerd(bundle);
  out.delete = deleteP0();
  out.disk_after_gb = gb(df());
  return out;
}

async function chromiumWs() {
  const { chromium } = createRequire(join(root, "package.json"))("playwright");
  const browser = await chromium.launch({ proxy: { server: process.env.HTTPS_PROXY } });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`${P0_URL}/`, { timeout: 30_000 });
    await page.waitForFunction(() => document.title === "echo:ping-2", null, { timeout: 30_000 });
    return { result: "ok", title: await page.title() };
  } catch (e) {
    return { result: "fail", error: e.message.split("\n")[0] };
  } finally {
    await browser.close();
  }
}

function makePack(mib) {
  const dir = join(base, `packs/repo-${mib}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  const largest = (mib / 2) * 1024 * 1024;
  writeFileSync(join(dir, "big.bin"), randomBytes(largest));
  for (let i = 0; i < mib / 2; i++) writeFileSync(join(dir, `part-${i}.bin`), randomBytes(1024 * 1024));
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "-c", "user.name=p", "-c", "user.email=p@p", "commit", "-qm", `pack ${mib}`]);
  const file = join(base, `packs/pack-${mib}.pack`);
  const pack = execFileSync("git", ["-C", dir, "pack-objects", "--stdout", "--revs"], { input: "HEAD\n", maxBuffer: 256 << 20 });
  writeFileSync(file, pack);
  const objects = Number(execFileSync("git", ["-C", dir, "rev-list", "--objects", "--all"], { encoding: "utf8" }).trim().split("\n").length);
  rmSync(dir, { recursive: true, force: true });
  return { file, bytes: pack.length, objects, largest };
}

function planAndLimits() {
  const subs = cfApi("GET", `/accounts/${account()}/subscriptions`);
  const settings = cfApi("GET", `/accounts/${account()}/workers/account-settings`);
  const docs = {};
  for (const [k, u] of [["do_pricing", "https://developers.cloudflare.com/durable-objects/platform/pricing/index.md"], ["workers_limits", "https://developers.cloudflare.com/workers/platform/limits/index.md"], ["do_limits", "https://developers.cloudflare.com/durable-objects/platform/limits/index.md"]]) {
    docs[k] = curl([u]).out;
  }
  const num = (re, text) => {
    const m = re.exec(text ?? "");
    return m ? Number(m[1].replaceAll(",", "")) : null;
  };
  return {
    subscriptions: subs.result ?? subs.errors,
    usage_model: settings.result?.default_usage_model ?? null,
    plan: Array.isArray(subs.result) && subs.result.some((s) => /workers/i.test(JSON.stringify(s.rate_plan ?? s))) ? "workers-paid" : "workers-free",
    do_rows_written_day_free: num(/Rows written[^|]*\|\s*([\d,]+)\s*\/\s*day/i, docs.do_pricing),
    do_rows_read_day_free: num(/Rows reads?[^|]*\|\s*([\d,]+)\s*million\s*\/\s*day/i, docs.do_pricing) && num(/Rows reads?[^|]*\|\s*([\d,]+)\s*million\s*\/\s*day/i, docs.do_pricing) * 1e6,
    do_requests_day_free: num(/\| Requests \|\s*([\d,]+)\s*\/\s*day/i, docs.do_pricing),
    subrequests_free: num(/Subrequests per invocation \|\s*([\d,]+)/i, docs.workers_limits),
    worker_cpu_ms_free: num(/CPU time per HTTP request \|\s*([\d,]+)\s*ms/i, docs.workers_limits),
    do_cpu_s_per_request: num(/CPU per request \|\s*([\d,]+)\s*seconds/i, docs.do_limits),
    docs_read: Object.fromEntries(Object.entries(docs).map(([k, v]) => [k, v.length])),
  };
}

async function analytics(since) {
  const ns = cfApi("GET", `/accounts/${account()}/workers/durable_objects/namespaces`);
  const nsId = (ns.result ?? []).find((n) => n.script === P0_WORKER)?.id ?? null;
  if (!nsId) return { result: "no", reason: `namespace not listed (${JSON.stringify(ns.errors ?? []).slice(0, 200)})` };
  const query = `query($a: string!, $ns: string!, $since: Time!) { viewer { accounts(filter: { accountTag: $a }) { durableObjectsPeriodicGroups(limit: 100, filter: { namespaceId: $ns, datetimeMinute_geq: $since }) { sum { rowsWritten rowsRead } } } } }`;
  let last = null;
  for (let i = 0; i < 16; i++) {
    const r = curl(["-X", "POST", "https://api.cloudflare.com/client/v4/graphql", "-H", "content-type: application/json", "--data-binary", "@-"], JSON.stringify({ query, variables: { a: account(), ns: nsId, since } }));
    try {
      last = JSON.parse(r.out);
    } catch {
      last = { raw: r.out.slice(0, 300) };
    }
    const groups = last?.data?.viewer?.accounts?.[0]?.durableObjectsPeriodicGroups ?? [];
    const written = groups.reduce((s, g) => s + (g.sum?.rowsWritten ?? 0), 0);
    if (written >= 1000) return { result: "yes", rows_written: written, rows_read: groups.reduce((s, g) => s + (g.sum?.rowsRead ?? 0), 0), waited_s: i * 15 };
    if (last?.errors?.length) return { result: "no", reason: JSON.stringify(last.errors).slice(0, 300) };
    await sleep(15_000);
  }
  return { result: "no", reason: `rowsWritten below the burst after 4 min: ${JSON.stringify(last).slice(0, 300)}` };
}

// ---------- local workerd (rows 1, 2, 12) ----------

async function localWorkerd(bundle) {
  const dir = join(base, "workerd");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "data"), { recursive: true });
  cpSync(bundle, join(dir, "worker.js"));
  writeFile(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "disk", disk = (path = "data", writable = true)),
    (name = "outbound", network = (allow = ["public", "local"])),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:${PORT}", service = "main") ],
);
const worker :Workerd.Worker = (
  modules = [ (name = "worker.js", esModule = embed "worker.js") ],
  compatibilityDate = "2026-10-01",
  compatibilityFlags = ["nodejs_compat"],
  durableObjectNamespaces = [ (className = "Probe", uniqueKey = "p0-Probe", enableSql = true) ],
  durableObjectStorage = (localDisk = "disk"),
  globalOutbound = "outbound",
  bindings = [ (name = "PROBE", durableObjectNamespace = "Probe"), (name = "PROBE_KEY", fromEnvironment = "PROBE_KEY") ],
);
`,
  );
  const relay = await startLine(process.execPath, [join(root, "scripts/probe/m4/relay.mjs")], { ...process.env, NODE_USE_ENV_PROXY: "1", NODE_NO_WARNINGS: "1" }, /LISTENING (\d+)/);
  const wd = spawn(WORKERD, ["serve", "config.capnp", "--experimental"], { cwd: dir, env: { ...process.env, PROBE_KEY: probeKey }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  wd.stdout.on("data", (d) => (log += d));
  wd.stderr.on("data", (d) => (log += d));
  const origin = `http://127.0.0.1:${PORT}`;
  try {
    for (let i = 0; i < 50 && curl(["-o", "/dev/null", "-w", "%{http_code}", `${origin}/health`]).out !== "200"; i++) await sleep(200);
    const out = { triggers: probeOp(origin, "p1", "triggers", {}).json, zlib: probeOp(origin, "p1", "zlib", {}).json };
    out.outbound = probeOp(origin, "out", "outbound", { via: `http://127.0.0.1:${relay.port}/`, target: `${P0_URL}/health` }).json;
    return out;
  } finally {
    killGroup(wd);
    killGroup(relay.child);
    writeFile(join(base, "logs/workerd.log"), log);
  }
}

// ---------- Celld (row 7) ----------

async function partCelld() {
  const name = "alethio-p0-celld";
  const run = async (appDir, port, env = {}) => {
    spawnSync("docker", ["rm", "-f", name]);
    created(`container ${name}`);
    const args = ["run", "-d", "--name", name, "--network", "host", "-v", `${appDir}:/app`, "-v", `${ESBUILD_BIN}:/usr/local/bin/esbuild:ro`, "-e", "CELLD_ESBUILD=/usr/local/bin/esbuild", ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), IMG.celld, "dev", "/app", "--host", "127.0.0.1", "--port", String(port), "--clean", "--no-watch", "--logs"];
    const r = spawnSync("docker", args, { encoding: "utf8" });
    if (r.status !== 0) return { started: false, error: r.stderr.trim() };
    for (let i = 0; i < 60; i++) {
      const h = curl(["-o", "/dev/null", "-w", "%{http_code}", "--max-time", "2", `http://127.0.0.1:${port}/health`]).out;
      if (h !== "000") return { started: true, health: h };
      if (spawnSync("docker", ["inspect", "-f", "{{.State.Running}}", name], { encoding: "utf8" }).stdout.trim() === "false") break;
      await sleep(500);
    }
    return { started: false, error: spawnSync("docker", ["logs", name], { encoding: "utf8" }).stderr.split("\n").filter((l) => /error/i.test(l)).slice(0, 3).join(" | ") || "did not listen" };
  };
  const stop = () => {
    const logs = spawnSync("docker", ["logs", name], { encoding: "utf8" });
    spawnSync("docker", ["rm", "-f", name]);
    deleted(`container ${name}`);
    return `${logs.stdout}${logs.stderr}`;
  };
  const out = {};
  const port = PORT + 4;

  const probeDir = join(base, "celld-probe");
  rmSync(probeDir, { recursive: true, force: true });
  mkdirSync(probeDir, { recursive: true });
  cpSync(await buildProbe(), join(probeDir, "worker.js"));
  probeConfig(probeDir, { vars: { PROBE_KEY: probeKey } });
  out.probe = await run(probeDir, port, { ALETHIO_ENV_ONLY: "1" });
  if (out.probe.started) {
    const origin = `http://127.0.0.1:${port}`;
    out.triggers = probeOp(origin, "p1", "triggers", {}).json;
    out.zlib = probeOp(origin, "p1", "zlib", {}).json;
    probeOp(origin, "apply", "apply_setup", {});
    const page = { rows: Array.from({ length: 64 }, (_, i) => ({ id: i, data: randomBytes(8 * 1024).toString("hex") })) };
    out.import_page = probeOp(origin, "apply", "import", page).json;
    out.env_keys = JSON.parse(curl(["-H", `x-probe-key: ${probeKey}`, `${origin}/envkeys`]).out || "[]");
  }
  writeFile(join(base, "logs/celld-probe.log"), stop());

  execFileSync("pnpm", ["--filter", "@alethio/control-plane", "build"], { cwd: root, stdio: "ignore" });
  const cpDir = join(base, "celld-cp");
  rmSync(cpDir, { recursive: true, force: true });
  mkdirSync(join(cpDir, "dist"), { recursive: true });
  cpSync(join(root, "apps/control-plane/dist/worker.js"), join(cpDir, "dist/worker.js"));
  const cfg = readFileSync(join(root, "apps/control-plane/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "");
  const json = JSON.parse(cfg);
  json.vars = { ALETHIO_ORIGINS: `http://127.0.0.1:${port}`, ALETHIO_BOOTSTRAP_CODES: "", ALETHIO_LIVENESS_MS: "45000", ALETHIO_CODE_TTL_MS: "600000", ALETHIO_BOOTSTRAP_TTL_MS: "600000" };
  writeFile(join(cpDir, "wrangler.jsonc"), JSON.stringify(json, null, 2));
  out.bundle = await run(cpDir, port);
  if (out.bundle.started) {
    out.bundle.healthz = curl(["-w", " %{http_code}", `http://127.0.0.1:${port}/healthz`]).out;
    out.bundle.api_me = curl(["-o", "/dev/null", "-w", "%{http_code}", `http://127.0.0.1:${port}/api/me`]).out;
    out.bundle.pair_code = curl(["-o", "/dev/null", "-w", "%{http_code}", "-X", "POST", `http://127.0.0.1:${port}/api/pair/claim`, "-H", "content-type: application/json", "-H", `origin: http://127.0.0.1:${port}`, "-d", '{"code":"AAAA-AAAA","secret":"x"}']).out;
  }
  writeFile(join(base, "logs/celld-cp.log"), stop());
  rmSync(probeDir, { recursive: true, force: true });
  rmSync(cpDir, { recursive: true, force: true });
  return out;
}

// ---------- Docker: node 2 egress (row 8), image (row 9), container harness (row 10), dolt (row 11) ----------

const BRIDGE = "172.17.0.1";
const docker = (args, o = {}) => spawnSync("docker", args, { encoding: "utf8", maxBuffer: 64 << 20, ...o });
/** docker without blocking the event loop, for runs that talk to a server in this process. */
const dockerAsync = (args) =>
  new Promise((resolve) => {
    const c = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    c.on("exit", (status) => resolve({ status, stdout, stderr }));
  });

async function partEgress() {
  const fwdLog = [];
  const fwd = await startForwarder({ host: BRIDGE, port: PORT + 3, upstream: process.env.HTTPS_PROXY, allow: ["api.deepseek.com:443", `${DEV_WORKER}.${SUBDOMAIN}.workers.dev:443`], log: (e) => fwdLog.push(e) });
  const name = "alethio-p0-egress";
  created(`container ${name}`);
  if (turns >= TURN_BUDGET) throw new Error("turn budget reached");
  turns++;
  const body = JSON.stringify({ model: MODEL, max_tokens: 8, messages: [{ role: "user", content: "Reply with the word READY." }] });
  const script = [
    `curl -sS --max-time 60 --cacert /ca.crt -x http://${BRIDGE}:${PORT + 3} https://api.deepseek.com/chat/completions -H 'content-type: application/json' -H 'authorization: Bearer proxy-injected' -d '${body}' -o /tmp/model.json -w 'model=%{http_code}\\n'; head -c 400 /tmp/model.json; echo`,
    `curl -sS --max-time 20 --cacert /ca.crt -x http://${BRIDGE}:${PORT + 3} https://api.cloudflare.com/client/v4/accounts -o /dev/null -w 'cf_connect=%{http_connect}\\n'; echo "cf_exit=$?"`,
    `curl -sS --max-time 8 https://api.cloudflare.com/client/v4/accounts -o /dev/null 2>/tmp/direct.err; echo "direct_exit=$? $(head -c 120 /tmp/direct.err | head -1)"`,
    `curl -sS --max-time 8 --cacert /ca.crt https://api.cloudflare.com/client/v4/accounts -o /tmp/cf.json -w 'direct_ca_cf=%{http_code}\\n'; echo "direct_ca_cf_body=$(head -c 160 /tmp/cf.json)"`,
    `curl -sS --max-time 8 --cacert /ca.crt https://api.deepseek.com/models -o /dev/null -w 'direct_ca_deepseek=%{http_code}\\n'`,
  ].join("\n");
  const r = await dockerAsync(["run", "--rm", "--name", name, "-v", "/root/.ccr/ca-bundle.crt:/ca.crt:ro", IMG.node, "sh", "-c", script]);
  deleted(`container ${name}`);
  fwd.server.close();
  const text = `${r.stdout}\n${r.stderr}`;
  let reply = null;
  try {
    reply = JSON.parse(/\{.*\}/s.exec(r.stdout.split("\n").slice(1).join("\n"))?.[0] ?? "null")?.choices?.[0]?.message?.content ?? null;
  } catch {}
  return {
    output: text.slice(0, 2000),
    model_status: /model=(\d+)/.exec(text)?.[1] ?? null,
    model_reply: reply,
    cf_connect: /cf_connect=(\d+)/.exec(text)?.[1] ?? null,
    direct: /direct_exit=(\d+)\s*(.*)/.exec(text)?.slice(1).join(" ") ?? null,
    direct_with_ca: { cloudflare: /direct_ca_cf=(\d+)/.exec(text)?.[1] ?? null, cloudflare_body: /direct_ca_cf_body=(.*)/.exec(text)?.[1] ?? null, deepseek: /direct_ca_deepseek=(\d+)/.exec(text)?.[1] ?? null },
    forwarder: fwdLog,
  };
}

function bookwormBinary() {
  const bin = join(root, "target/bookworm/release/alethio-node");
  const r = docker(["run", "--rm", "--network", "none", "-v", "/root/.cargo:/root/.cargo", "-v", "/root/.rustup:/root/.rustup", "-v", `${root}:${root}`, "-w", root, "-e", `CARGO_TARGET_DIR=${root}/target/bookworm`, "-e", "PATH=/root/.cargo/bin:/usr/local/bin:/usr/bin:/bin", IMG.node, "cargo", "build", "--release", "--locked", "--offline", "-q", "-p", "alethio-node"], { timeout: 900_000 });
  if (r.status !== 0) throw new Error(`bookworm build failed: ${r.stderr.slice(-600)}`);
  const host = execFileSync("objdump", ["-T", join(root, "target/release/alethio-node")], { encoding: "utf8" });
  const glibc = (t) => [...new Set(t.match(/GLIBC_[0-9.]+/g))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1);
  return { bin, glibc_needed: glibc(execFileSync("objdump", ["-T", bin], { encoding: "utf8" })), host_binary_glibc_needed: glibc(host) };
}

function deployHarness(h) {
  const dir = join(base, "deploy", h);
  if (!existsSync(join(dir, "node_modules"))) {
    rmSync(dir, { recursive: true, force: true });
    execFileSync("pnpm", ["--filter", `@alethio/harness-${h}`, "deploy", "--legacy", "--prod", dir], { cwd: root, stdio: "ignore" });
  }
  return dir;
}

async function partNode2() {
  const out = { disk_before_gb: gb(df()) };
  out.binary = bookwormBinary();
  const ctx = join(base, "node2ctx");
  rmSync(ctx, { recursive: true, force: true });
  mkdirSync(join(ctx, "harness"), { recursive: true });
  cpSync(out.binary.bin, join(ctx, "alethio-node"));
  for (const h of ["claude-code", "codex", "dsh", "pi"]) cpSync(deployHarness(h), join(ctx, "harness", h), { recursive: true, verbatimSymlinks: true });
  const tag = "alethio-p0-node2:probe";
  created(`image ${tag}`);
  const b = docker(["build", "-q", "-t", tag, "-f", join(root, "scripts/e2e/node2/Dockerfile"), ctx], { timeout: 900_000 });
  rmSync(ctx, { recursive: true, force: true });
  if (b.status !== 0) throw new Error(`node2 build failed: ${b.stderr.slice(-800)}`);
  out.image_bytes = Number(docker(["image", "inspect", "-f", "{{.Size}}", tag]).stdout.trim());
  out.disk_with_image_gb = gb(df());
  const r = docker(["run", "--rm", "--network", "none", "--hostname", "n2", tag, "harnesses", "--data", "/home/node/data", "--node-bin", "/usr/local/bin/node", "--claude-bin", "/nonexistent/claude", "--harness-dir", "/opt/alethio/harness"], { timeout: 120_000 });
  out.harnesses_output = `${r.stdout}${r.stderr}`.trim();
  out.harnesses = Object.fromEntries([...r.stdout.matchAll(/^HARNESS (\S+) state=(\S+)(.*)$/gm)].map((m) => [m[1], { state: m[2], rest: m[3].trim() }]));
  docker(["rmi", "-f", tag]);
  docker(["builder", "prune", "-af"]);
  deleted(`image ${tag}`);
  out.disk_after_gb = gb(df());
  return out;
}

async function partContainer() {
  const dir = join(base, "runs/container");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "home"), { recursive: true });
  mkdirSync(join(dir, "repo"), { recursive: true });
  execFileSync("git", ["init", "-q", join(dir, "repo")]);
  writeFileSync(join(dir, "repo/README.md"), "probe repo\n");
  const deploy = deployHarness("codex");
  const token = `alt_probe${rnd(8)}`;
  const proxyLog = join(dir, "proxy.jsonl");
  const proxy = await startLine(process.execPath, [join(root, "scripts/probe/record-proxy.mjs"), "--log", proxyLog], { ...process.env, NODE_USE_ENV_PROXY: "1", NODE_NO_WARNINGS: "1", PROBE_TOKEN_SHA256: createHash("sha256").update(token).digest("hex") }, /LISTENING (\d+)/);
  const ctx = { home: join(dir, "home"), cwd: join(dir, "repo"), token, effort: "low", local: `http://127.0.0.1:${proxy.port}`, mcpUrl: `http://127.0.0.1:1/mcp` };
  const spec = HARNESS.codex(ctx);
  for (const [rel, text] of spec.homeFiles) writeFile(join(ctx.home, rel), text);
  const hold = join(dir, "hold.js");
  writeFileSync(hold, `const s = require("node:net").connect(${proxy.port}, "127.0.0.1"); s.on("error", () => {}); setTimeout(() => process.exit(0), 90000);\n`);
  const env = { ...spec.env, PATH: "/usr/local/bin:/usr/bin:/bin" };
  delete env.NODE_EXTRA_CA_CERTS;
  delete env.SSL_CERT_FILE;
  const adapter = join(deploy, "node_modules/@agentclientprotocol/codex-acp/dist/index.js");
  const name = `alethio-p0-ctr-${rnd(3)}`;
  const uid = process.getuid();
  const gid = process.getgid();
  const args = ["run", "--rm", "-i", "--network", "host", "--user", `${uid}:${gid}`, "--name", name, "-w", ctx.cwd, "-v", `${ctx.home}:${ctx.home}`, "-v", `${ctx.cwd}:${ctx.cwd}`, "-v", `${deploy}:${deploy}:ro`, "-v", `${hold}:${hold}:ro`, ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), IMG.node, "sh", "-c", `setsid sh -c 'exec node ${hold}' & exec node ${adapter}`];
  created(`container ${name}`);
  const peers = watchPeers([proxy.port]);
  const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"], detached: true });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const rpc = new Rpc(child, join(dir, "wire.jsonl"));
  const out = { uid, error: null };
  let text = "";
  rpc.listeners.push((m) => {
    const u = m.params?.update;
    if (m.method === "session/update" && u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text += u.content.text;
  });
  rpc.handlers["session/request_permission"] = async () => ({ outcome: { outcome: "cancelled" } });
  let initPid = null;
  try {
    await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "alethio-probe-m4", version: "0.0.0" } }, 60_000);
    initPid = Number(docker(["inspect", "-f", "{{.State.Pid}}", name]).stdout.trim());
    const sess = await rpc.request("session/new", { cwd: ctx.cwd, mcpServers: [] }, 60_000);
    if (turns >= TURN_BUDGET) throw new Error("turn budget reached");
    turns++;
    const r = await rpc.request("session/prompt", { sessionId: sess.sessionId, prompt: [{ type: "text", text: "Reply with the word READY and nothing else." }] }, 180_000);
    out.stop_reason = r?.stopReason ?? null;
    await sleep(1000);
  } catch (e) {
    out.error = e.message;
  }
  const seen = peers.stop();
  const nsOf = (pid) => {
    try {
      return statSync(`/proc/${pid}/ns/pid`).ino;
    } catch {
      return null;
    }
  };
  const read = (f) => {
    try {
      return readFileSync(f, "utf8");
    } catch {
      return null;
    }
  };
  const id = docker(["inspect", "-f", "{{.Id}}", name]).stdout.trim();
  const initNs = initPid ? nsOf(initPid) : null;
  const initPgrp = initPid ? Number(read(`/proc/${initPid}/stat`)?.split(") ")[1]?.split(" ")[2]) : null;
  out.container = { init_pid: initPid, init_pidns: initNs, init_pgrp: initPgrp, node_pidns: nsOf(process.pid), id: id.slice(0, 12) };
  out.peers = seen.map((p) => {
    const cg = read(`/proc/${p.pid}/cgroup`)?.trim() ?? null;
    return { ...p, pidns: nsOf(p.pid), same_pidns: nsOf(p.pid) === initNs && initNs !== null, other_pgrp: p.pgrp !== initPgrp, cgroup: cg, cgroup_names_container: Boolean(cg && id && cg.includes(id)) };
  });
  out.reply = text.trim();
  docker(["rm", "-f", name]);
  killGroup(child);
  killGroup(proxy.child);
  deleted(`container ${name}`);
  out.model_calls = existsSync(proxyLog) ? readFileSync(proxyLog, "utf8").split("\n").filter((l) => l.includes('"POST"')).length : 0;
  out.stderr_tail = stderr.slice(-800);
  return out;
}

async function partDolt() {
  const out = { disk_before_gb: gb(df()) };
  const pull = docker(["pull", "-q", IMG.dolt], { timeout: 900_000 });
  created(`image ${IMG.dolt}`);
  if (pull.status !== 0) {
    docker(["rmi", "-f", IMG.dolt]);
    deleted(`image ${IMG.dolt}`);
    return { ...out, result: "blocked", error: pull.stderr.trim().split("\n").at(-1) };
  }
  out.image_bytes = Number(docker(["image", "inspect", "-f", "{{.Size}}", IMG.dolt]).stdout.trim());
  const name = "alethio-p0-dolt";
  docker(["rm", "-f", name]);
  created(`container ${name}`);
  docker(["create", "--name", name, IMG.dolt]);
  const binDir = join(base, "dolt");
  rmSync(binDir, { recursive: true, force: true });
  mkdirSync(binDir, { recursive: true });
  const cp = docker(["cp", `${name}:/usr/local/bin/dolt`, join(binDir, "dolt")]);
  docker(["rm", "-f", name]);
  deleted(`container ${name}`);
  docker(["rmi", "-f", IMG.dolt]);
  deleted(`image ${IMG.dolt}`);
  if (cp.status !== 0) return { ...out, result: "blocked", error: cp.stderr.trim() };
  const bin = join(binDir, "dolt");
  out.sha256 = sha256File(bin);
  out.bytes = statSync(bin).size;
  const work = join(base, "runs/dolt");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, "home"), { recursive: true });
  mkdirSync(join(work, "db"), { recursive: true });
  const env = { PATH: "/usr/bin:/bin", HOME: join(work, "home") };
  out.calls = [];
  const call = (...args) => {
    const t0 = Date.now();
    const r = spawnSync(bin, args, { cwd: join(work, "db"), env, encoding: "utf8", timeout: 60_000 });
    out.calls.push({ args: args.join(" ").slice(0, 80), status: r.status, ms: Date.now() - t0, err: r.status ? r.stderr.trim().slice(0, 300) : undefined });
    return r;
  };
  call("init", "--name", "alethio-probe", "--email", "probe@alethio.invalid");
  call("sql", "-q", "CREATE TABLE notes (id INT PRIMARY KEY, body TEXT); INSERT INTO notes VALUES (1, 'hello');");
  call("add", "-A");
  call("commit", "-m", "probe\n\nAgent-Session: session:probe", "--author", "Probe Agent <agent@alethio.invalid>");
  const log = call("log", "-n", "1");
  out.log_head = log.stdout.split("\n").slice(0, 3).join(" | ");
  out.result = out.calls.every((c) => c.status === 0) && /probe/.test(log.stdout) ? "ok" : "fail";
  out.ms = Math.max(...out.calls.map((c) => c.ms));
  out.disk_after_gb = gb(df());
  return out;
}

function partR2() {
  const name = `alethio-p0-${rnd(3)}`;
  const r = cfApi("POST", `/accounts/${account()}/r2/buckets`, { name });
  if (r.success) {
    created(`r2 bucket ${name}`);
    const d = cfApi("DELETE", `/accounts/${account()}/r2/buckets/${name}`);
    if (d.success) deleted(`r2 bucket ${name}`);
    return { result: "created_and_deleted", name, delete_success: d.success };
  }
  return { result: "refused", code: r.errors?.[0]?.code ?? null, message: r.errors?.[0]?.message ?? r.raw ?? null };
}

function partDevState() {
  const s = scriptExists(DEV_WORKER);
  if (!s.exists) return { state: "absent", code: s.code, message: s.message };
  const scripts = cfApi("GET", `/accounts/${account()}/workers/scripts`);
  const tag = (scripts.result ?? []).find((x) => x.id === DEV_WORKER)?.migration_tag ?? null;
  const classes = (s.result?.bindings ?? []).filter((b) => b.type === "durable_object_namespace").map((b) => b.class_name);
  return { state: "present", tag, classes };
}

function partDisk() {
  const du = (p) => (existsSync(p) ? Number(execFileSync("du", ["-sb", p], { encoding: "utf8" }).split("\t")[0]) / 1e9 : 0);
  const images = docker(["images", "--format", "{{.Repository}}@{{.Digest}} {{.Size}}"]).stdout.trim().split("\n").filter(Boolean);
  return { free_gb: gb(df()), target_gb: gb(du(join(root, "target"))), probe_gb: gb(du(base)), e2e_gb: gb(du(join(root, ".e2e"))), images };
}

// ---------- run ----------

const docker_ok = docker(["info", "--format", "{{.ServerVersion}}"]).status === 0;
if (!docker_ok) {
  console.error("docker daemon not answering; start dockerd first");
  process.exit(1);
}
const R = {};
R.disk_start = { free_gb: gb(df()) };
if (R.disk_start.free_gb < 12) console.log(`PROBE_M4 stop: ${R.disk_start.free_gb} GB free before P0's builds, need 12`);
R.dev = await cached("dev-state", async () => partDevState());
R.r2 = await cached("r2", async () => partR2());
R.egress = await cached("egress", partEgress);
R.dolt = await cached("dolt", partDolt);
R.container = await cached("container", partContainer);
R.node2 = await cached("node2", partNode2);
R.celld = await cached("celld", partCelld);
R.cf = await cached("cf", partCf);
R.disk = await cached("disk", async () => partDisk());
if (scriptExists(P0_WORKER).exists) R.cleanup = deleteP0();
for (const c of docker(["ps", "-a", "--format", "{{.Names}}"]).stdout.split("\n").filter((n) => n.startsWith("alethio-p0-"))) {
  docker(["rm", "-f", c]);
  deleted(`container ${c}`);
}

const { evaluate } = await import("./m4/outcomes.mjs");
const rows = evaluate(R);
for (const line of rows.lines) console.log(line);
for (const row of rows.rows) console.log(`OUTCOME ${row.n} ${row.fact} = ${row.value} ${row.ok ? "allowed" : row.stop ? "STOP" : "OUTSIDE"}`);
const turnsRecorded = Object.values(R).reduce((s, r) => s + (r?.turns_spent ?? 0), 0);
console.log(`TURNS this run: ${turns}; deepseek-flash turns recorded across all P0 parts: ${turnsRecorded} of ${TURN_BUDGET}`);
console.log(`CF rows written (estimate from the ops sent): ${R.cf?.rows_written_estimate ?? 0} of ${ROW_BUDGET}; analytics: ${R.cf?.analytics?.rows_written ?? "n/a"}`);
const left = temp.created.filter((c) => !temp.deleted.includes(c));
console.log(`P0 OUTCOMES within plan: ${rows.rows.filter((r) => r.ok).length}/17`);
console.log(`PROBE_M4 temporary=${temp.created.join(";")} deleted=${temp.deleted.join(";")}${left.length ? ` LEFT=${left.join(";")}` : ""}`);
const out = readFileSync(join(root, "docs/M4-P0.md"), "utf8");
const block = [...rows.lines, `TURNS this run: ${turns}; deepseek-flash turns recorded across all P0 parts: ${turnsRecorded} of ${TURN_BUDGET}`, `CF rows written (estimate from the ops sent): ${R.cf?.rows_written_estimate ?? 0} of ${ROW_BUDGET}`, `P0 OUTCOMES within plan: ${rows.rows.filter((r) => r.ok).length}/17`, `PROBE_M4 temporary=${temp.created.join(";")} deleted=${temp.deleted.join(";")}`];
writeFileSync(join(root, "docs/M4-P0.md"), out.replace(/<!-- probe:begin -->[\s\S]*<!-- probe:end -->/, `<!-- probe:begin -->\n\`\`\`\n${block.join("\n")}\n\`\`\`\n<!-- probe:end -->`));
writeFileSync(join(resultsDir, "summary.json"), JSON.stringify({ rows: rows.rows, lines: rows.lines, turns_recorded: turnsRecorded, temporary: temp }, null, 2));
process.exit(left.length || rows.rows.some((r) => !r.ok) ? 1 : 0);
