// M4 acceptance (docs/M4-PLAN.md §6): run anywhere. Real workerd (L), the deployed Worker
// `alethio-dev` on Cloudflare (CF), the release node binary on the host (n1) and in its own Docker
// container (n2), real harness processes on DeepSeek deepseek-flash, stock git, the pinned images,
// and a phone-sized Chromium. Run it through scripts/e2e-m4.sh, which builds and passes the run dir.
//
//   node scripts/e2e/m4.mjs --run <dir> [--only k,n,w,g,m,x,h,f,p] [--keep] [--log] [--skip-cf]
//
// --skip-cf puts a second local workerd (l2) where Cloudflare would be and prints each Cloudflare
// leg as `INCONCLUSIVE quota` with the command that runs it later (exit 2 when all else passed).
//
// K  the pairing ticket gets through a 300-claim flood that shares one source.
// N  n2 is a separate machine; placement by capability; work for an offline node queues, and moves.
// W  the container provider runs a Codex task; the dolt provider runs a dsh task.
// G  a replayed, signed GitHub webhook opens a work item; duplicates, bad signatures and authors fail.
// M  replicate L to CF (sync), matching chain shas and digests, the phone on the replica, a restart,
//    then migrate to CF while the writer runs: zero lost writes.
// X  from the phone on CF: a root on n1 spawns a Codex child on n2; they share code through RepoDO.
// H  a hand-off from the phone, CF to L, with zero writer loss.
// F  a force-promote of CF with L's outbound gated and L paused: park-and-resend, no loss.
// P  the PWA shows machines, the tree's machines, replication and the inbox.
// Z  the secret scan, then Cloudflare wiped, redeployed without the wipe window, containers removed.
//
// Prints OBSERVE lines and ends with `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>`.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { budgetVerdict, byWindow, dailyRowCap, measure as measureCfRows, rowsToday, workersPlan } from "./cf-rows.mjs";
import { cleanupCf } from "./cf-cleanup.mjs";
import { chainOf, compare, localObjects, objectFile } from "./digest.mjs";
import { DEFAULT_ALLOW, workersHost } from "./forward.mjs";
import { git, groupMembers, nodeEnv, root, sleep, sqlite } from "./lib.mjs";
import { Writer } from "./writer.mjs";
import { deployedSha } from "../../packages/agentctl/src/cmd-deploy.ts";

const { values: opt } = parseArgs({ options: { run: { type: "string" }, only: { type: "string", default: "k,n,w,g,m,x,h,f,p" }, keep: { type: "boolean", default: false }, log: { type: "boolean", default: false }, "skip-cf": { type: "boolean", default: false } } });
const RUN = opt.run;
const ONLY = new Set(opt.only.split(","));
const PORT = Number(process.env.E2E_M4_PORT ?? 8850);
const BRIDGE = "172.17.0.1";
const MODEL = "deepseek-flash";
const IMAGES = JSON.parse(readFileSync(join(root, "scripts/e2e/images.json"), "utf8")).images;
const PIN = Object.fromEntries(IMAGES.map((i) => [i.id, i.ref]));
const CF_NAME = "alethio-dev";
// --skip-cf needs no Cloudflare token, so it looks nothing up.
const CF_HOST = opt["skip-cf"] ? null : await workersHost(CF_NAME).catch((e) => (console.log(`VERDICT: FAIL ${e.message}`), process.exit(1)));
const CF_URL = CF_HOST && `https://${CF_HOST}`;
/**
 * Rows a run may write on Cloudflare: full runs measured 26 654 to 29 077 (2026-11-07, GraphQL), plus
 * 10%; each retry of a scenario adds the most one scenario wrote (m, 8 910), plus 12%. At most 2 retries.
 */
const CF_ROW_BUDGET = 32_000;
const CF_ROWS_PER_RETRY = 10_000;
const CF_ROWS_WORST = CF_ROW_BUDGET + 2 * CF_ROWS_PER_RETRY;
const RUN_CEILING = 100_000_000;
const CEILING = { x: 30_000_000 };
const NODE_BIN = join(root, "target/release/alethio-node");
const N2_BIN = join(root, "target/bookworm/release/alethio-node");
const N2_IMAGE = `alethio-e2e-node2:${RUN.split("/").at(-1).replace(/[^a-z0-9.-]/gi, "").toLowerCase()}`;
const N2_NAME = `alethio-e2e-node2-${process.pid}`;
const N2_HARNESSES = ["codex", "dsh", "pi"];
/** Self-contained harness trees (`pnpm deploy`): a container mounts its harness dir alone, so pnpm's links must not leave it. */
const HARNESS_TREES = join(root, ".probe/m4/deploy");
const TOKEN_VAR = { "claude-code": "ANTHROPIC_AUTH_TOKEN", codex: "ALETHIO_GATEWAY_TOKEN", dsh: "DEEPSEEK_API_KEY", pi: "ALETHIO_GATEWAY_TOKEN" };
const TERMINAL = new Set(["done", "failed", "cancelled"]);
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

// ---------- run state ----------

const observe = (k, v) => console.log(`OBSERVE ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
class Inconclusive extends Error {}
class Fail extends Error {}
class Quota extends Error {}
const failures = [];
const inconclusive = [];
const blocked = [];
function expect(what, ok, detail = "") {
  observe(what, ok ? "ok" : `FAIL ${detail}`.trim());
  if (!ok) failures.push(`${what}${detail ? `: ${String(detail).slice(0, 300)}` : ""}`);
  return ok;
}
const dirs = Object.fromEntries(["cp-local", "node1", "home1", "work", "cf", "screens", "logs", "repos", "n2ctx"].map((d) => [d, join(RUN, d)]));
for (const [k, d] of Object.entries(dirs)) if (k !== "cp-local") mkdirSync(d, { recursive: true });
// The DeepSeek key the node holds, and the literal every leak scan looks for: the real key when
// DEEPSEEK_API_KEY is set, else a sentinel that a cloud session's proxy swaps for the real key.
/** The CA bundle node 2 and Celld trust: the cloud session's (its proxy re-signs TLS), else the system's. */
const CA_BUNDLE = [process.env.SSL_CERT_FILE, process.env.NODE_EXTRA_CA_CERTS, "/root/.ccr/ca-bundle.crt", "/etc/ssl/certs/ca-certificates.crt"].find((f) => f && existsSync(f));
const SENTINEL = process.env.DEEPSEEK_API_KEY || `sentinel-${randomBytes(8).toString("hex")}`;
const REPL_SECRET = randomBytes(32).toString("hex");
const SEAL_KEY = randomBytes(32).toString("base64");
const secrets = { sentinel: SENTINEL, repl: REPL_SECRET, seal: SEAL_KEY };
const temporary = [];
const logs = { L: [], L2: [], n1: [], relay: [], relay2: [], fwd: [] };
let browser;
let lctx;
let page;
let cookie;
let n1;
let L;
let L2;
let relay2;
let relay;
let fwd;
let loopback;
const ids = {};

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const ulidOf = (s) => s.slice(s.indexOf(":") + 1);
const rid = () => `crq_${randomBytes(8).toString("hex")}`;
async function until(what, f, ms, every = 1000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Fail(`timed out after ${ms / 1000} s waiting for ${what}`);
    await sleep(every);
  }
}
function quotaCheck(text) {
  if (/quota_exceeded|Exceeded allowed (rows|requests)|daily (request )?limit|exceeded.*(quota|limit)|code\W*(10058|10075|10079)|rows? written.*limit|too many requests.*plan/i.test(String(text))) throw new Quota(String(text).slice(0, 200));
}

// ---------- deployments ----------

const DEP = {
  local: { cp: "local", index: 1, url: `http://127.0.0.1:${PORT}`, lan: `http://${BRIDGE}:${PORT + 1}` },
  cf: { cp: "cf", index: 2, url: CF_URL },
  // With --skip-cf the replica, migration target and force-promote target is a second workerd on
  // this host (`l2`), reachable from both nodes at the bridge address and, like Cloudflare, with no
  // route back to local (its egress relay stays closed).
  l2: { cp: "l2", index: 2, url: `http://${BRIDGE}:${PORT + 5}`, port: PORT + 4, listen: `${BRIDGE}:${PORT + 5}`, relay: PORT + 6 },
};
const SKIP_CF = opt["skip-cf"];
const R = SKIP_CF ? DEP.l2 : DEP.cf;
/** The Cloudflare legs a --skip-cf run leaves to a later run, and the commands that run them. */
const CF_LEGS = ["setup.same_bundle (local and deployed bundle sha256)", "m.* against Cloudflare: replicate local->cf sync, chain shas, digests, phone on the cf replica, migrate local->cf", "x.* from the phone on Cloudflare (RepoDO on cf)", "h.* hand-off cf->local from the phone", "f.* force-promote of cf with local gated and paused", "z.cf_logs_pulled, z.cf_row_budget, z.cf_objects_wiped, z.cf_wipe_disabled"];
async function call(base, path, init = {}) {
  const headers = { cookie, ...(init.body !== undefined ? { "content-type": "application/json", origin: base } : {}), ...init.headers };
  let r;
  try {
    r = await fetch(`${base}${path}`, { method: init.method ?? (init.body !== undefined ? "POST" : "GET"), headers, body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body), signal: AbortSignal.timeout(init.timeout ?? 60_000) });
  } catch (e) {
    return { status: 0, body: { error: "network", detail: String(e.cause?.code ?? e.message) } };
  }
  const text = await r.text();
  if (base === CF_URL && r.status >= 400) quotaCheck(text);
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: r.status, body, headers: r.headers };
}
const replSecretCall = (base, path, body) => call(base, path, { body: body ?? {}, headers: { authorization: `Bearer ${REPL_SECRET}`, cookie: "" } });

async function events(base, session) {
  const out = [];
  for (let after = 0; ; ) {
    const { status, body } = await call(base, `/api/sessions/${ulidOf(session)}/events?after=${after}&limit=1000`);
    if (status !== 200) throw new Fail(`GET events ${base} ${status} ${JSON.stringify(body).slice(0, 200)}`);
    out.push(...body.events);
    if (!body.events.length || body.events.at(-1).seq >= body.last_seq) return out;
    after = body.events.at(-1).seq;
  }
}
const sessionsOn = async (base) => (await call(base, "/api/sessions")).body ?? [];
const nodesOn = async (base) => (await call(base, "/api/nodes")).body ?? [];
const statusOn = async (base) => (await call(base, "/api/replication")).body;
const summaryOf = async (base, session) => (await sessionsOn(base)).find((s) => s.session === session);
async function untilState(base, session, states, ms) {
  return until(`${session} in ${[...states]}`, async () => {
    const s = await summaryOf(base, session);
    return s && states.has(s.state) ? s : null;
  }, ms);
}

/** Starts local workerd through dev-local.sh, secrets on stdin; resolves once it listens. */
class LocalCp {
  constructor(o = { data: dirs["cp-local"], lines: logs.L, port: PORT, listen: `${BRIDGE}:${PORT + 1}`, dep: DEP.local, relay: PORT + 2, tag: "L" }) {
    Object.assign(this, o);
  }
  async start(enrollCmd = null) {
    const args = ["--data", this.data, "--port", String(this.port), "--listen", this.listen, "--cp-id", this.dep.cp, "--cp-index", String(this.dep.index), "--cp-url", this.dep.url, "--repl-secret-stdin", "--seal-key-stdin", "--outbound-via", `http://127.0.0.1:${this.relay}/`, "--force-after-ms", "10000"];
    if (enrollCmd) args.push("--enroll-node-cmd", enrollCmd);
    this.proc = spawn(join(root, "scripts/dev-local.sh"), args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ALETHIO_REPL_TICK_MS: "1500", ALETHIO_LIVENESS_MS: "10000" } });
    this.proc.stdin.end(`${REPL_SECRET}\n${SEAL_KEY}\n`);
    const out = [];
    createInterface({ input: this.proc.stdout }).on("line", (l) => (out.push(l), this.lines.push(l), opt.log && process.stderr.write(`[${this.tag}] ${l}\n`)));
    createInterface({ input: this.proc.stderr }).on("line", (l) => (this.lines.push(l), opt.log && process.stderr.write(`[${this.tag}!] ${l}\n`)));
    this.exited = new Promise((r) => this.proc.on("exit", (c, s) => r(c ?? s)));
    const want = enrollCmd ? /^ENROLL_NODE exit=/ : /^LISTENING http:\/\/127/;
    await until(`${this.tag} workerd`, () => out.some((l) => want.test(l)) || (this.proc.exitCode !== null && Promise.reject(new Error(`dev-local exited: ${this.lines.slice(-20).join("\n")}`))), 60_000, 100);
    const value = (re) => out.map((l) => l.match(re)?.[1]).find(Boolean);
    this.pid = Number(value(/^WORKERD_PID (\d+)/));
    this.deviceCode ??= value(/^PAIRING_CODE (\S+) kind=device/);
    if (enrollCmd && value(/^ENROLL_NODE exit=(\d+)/) !== "0") throw new Error(`node 1 enroll failed: ${this.lines.slice(-20).join("\n")}`);
  }
  async stop() {
    if (!this.proc || this.proc.exitCode !== null) return;
    try {
      process.kill(this.pid, "SIGCONT");
      process.kill(this.pid, "SIGTERM");
    } catch {}
    const r = await Promise.race([this.exited, sleep(15_000).then(() => "timeout")]);
    if (r === "timeout") {
      try {
        process.kill(this.pid, "SIGKILL");
      } catch {}
      await this.exited;
    }
  }
}

function startHelper(script, args, sink, env = {}) {
  const proc = spawn(process.execPath, [join(root, script), ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  const ready = new Promise((resolve, reject) => {
    createInterface({ input: proc.stdout }).on("line", (l) => (sink.push(l), (l.startsWith("LISTENING") || l.startsWith("RELAY")) && resolve(l)));
    proc.on("exit", (code, signal) => reject(new Fail(`${script} exited ${code ?? signal} before it listened: ${sink.slice(-3).join(" | ")}`)));
  });
  createInterface({ input: proc.stderr }).on("line", (l) => sink.push(l));
  return { proc, ready };
}
const gate = async (open) => (await fetch(`http://127.0.0.1:${PORT + 2}/__gate`, { method: "POST", body: JSON.stringify({ open }) })).json();

/** agentctl as a child process; async, so the writer and pollers keep running while it works. */
async function agentctl(args, input = "") {
  const proc = spawn(process.execPath, [join(root, "packages/agentctl/src/main.ts"), ...args, "--state", join(dirs.cf, "agentctl.json")], { env: { ...process.env, CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN || "proxy-injected" }, stdio: ["pipe", "pipe", "pipe"] });
  proc.stdin.end(input);
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (d) => (stdout += d));
  proc.stderr.on("data", (d) => (stderr += d));
  const timer = setTimeout(() => proc.kill("SIGKILL"), 600_000);
  const status = await new Promise((r) => proc.on("exit", (c) => r(c)));
  clearTimeout(timer);
  quotaCheck(stderr);
  if (status !== 0) throw new Fail(`agentctl ${args.slice(0, 2).join(" ")}: ${stderr.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(-500)}${/<html/i.test(stderr) ? " <html>" : ""}`);
  try {
    return JSON.parse(stdout);
  } catch {
    return `${stdout}\n${stderr}`;
  }
}
/** agentctl, retried while Cloudflare answers with its own error page (a Worker that is still propagating). */
async function agentctlCf(args, input = "") {
  for (let i = 0; ; i++) {
    try {
      return await agentctl(args, input);
    } catch (e) {
      const page = /<html>|cf-error|error code: 1\d{3}|: 401 /i.test(e.message);
      if (!page || i >= 8) throw e;
      observe("cf_error_page_retry", `${args[0]} ${(e.message.match(/<title>([^<]*)/) ?? [])[1] ?? "html"}`);
      await sleep(10_000);
    }
  }
}
function saveAgentctlState() {
  writeFileSync(join(dirs.cf, "agentctl.json"), JSON.stringify({ cookies: { [DEP.local.url]: cookie, [R.url]: cookie } }), { mode: 0o600 });
}

// ---------- nodes ----------

const nodeCli = (input, ...args) => execFileSync(NODE_BIN, [...args, "--data", dirs.node1], { encoding: "utf8", input, env: { PATH: process.env.PATH } });
class HostNode {
  start() {
    const args = ["serve", "--data", dirs.node1, "--harness-proxy-env", "drop", "--gateway-test-limits", "max_calls=150,max_output_tokens=4096", "--unsafe-trust-peer-pid", String(process.pid), "--cp-failover-ms", "10000", "--container-image", PIN.node];
    this.proc = spawn(NODE_BIN, args, { env: nodeEnv(dirs.home1), stdio: ["ignore", "inherit", "pipe"] });
    createInterface({ input: this.proc.stderr }).on("line", (l) => (logs.n1.push({ at: Date.now(), line: l }), opt.log && process.stderr.write(`[n1] ${l}\n`)));
    this.exited = new Promise((r) => this.proc.on("exit", (c, s) => r(c ?? s)));
  }
  async stop() {
    if (!this.proc || this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    this.proc.kill("SIGTERM");
    await Promise.race([this.exited, sleep(5000)]);
    if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill("SIGKILL");
  }
  db = () => join(dirs.node1, "node.sqlite");
}
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
const dockerIn = (input, ...args) => execFileSync("docker", args, { encoding: "utf8", input }).trim();
/** n2's node.sqlite, copied out of its container. */
function n2Db() {
  // Outside the run dir: n2's node.sqlite is its secret store, and the run dir is secret-scanned.
  const f = join(N2_COPIES, `n2-node-${Date.now()}.sqlite`);
  for (const ext of ["", "-wal", "-shm"]) {
    try {
      docker("cp", `${N2_NAME}:/home/node/data/node.sqlite${ext}`, `${f}${ext}`);
    } catch {}
  }
  return f;
}
const N2_COPIES = mkdtempSync(join(tmpdir(), "e2e-m4-n2-"));
process.on("exit", () => rmSync(N2_COPIES, { recursive: true, force: true }));
const n2Rows = (sql, params = []) => sqlite(n2Db(), sql, params);

// ---------- the phone ----------

const pageFetch = (pg, path, method, body) =>
  pg.evaluate(
    async ({ path, method, body }) => {
      const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await r.text();
      let b = null;
      try {
        b = text ? JSON.parse(text) : null;
      } catch {
        b = text;
      }
      return { status: r.status, body: b };
    },
    { path, method, body },
  );
async function shot(pg, name) {
  await pg.screenshot({ path: join(dirs.screens, `${name}.png`), fullPage: true }).catch(() => {});
  writeFileSync(join(dirs.screens, `${name}.html`), await pg.content().catch(() => ""));
}
async function newContext(base) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, baseURL: base });
  if (base === R.url) ctx.on("page", logPage);
  return ctx;
}
let pages = 0;
/** Every page on R's origin logs its console, failed requests, non-2xx replies and /api/me bodies to logs/cf-page.log. */
function logPage(pg) {
  const id = `p${++pages}`;
  const plog = join(dirs.logs, "cf-page.log");
  const line = (s) => appendFileSync(plog, `${new Date().toISOString()} ${id} ${s}\n`);
  pg.on("console", (m) => line(`console ${m.type()} ${m.text()}`));
  pg.on("pageerror", (e) => line(`pageerror ${e?.message ?? e}`));
  pg.on("requestfailed", (r) => line(`failed ${r.method()} ${r.url()} ${r.failure()?.errorText}`));
  pg.on("response", (r) => {
    const me = new URL(r.url()).pathname === "/api/me";
    const ok = r.status() >= 200 && r.status() < 300;
    if (ok && !me) return;
    line(`response ${r.status()} ${r.request().method()} ${r.url()} ${JSON.stringify(r.headers()).slice(0, 400)}`);
    if (me || r.status() >= 400) r.text().then((t) => line(`body ${r.url()} ${t.slice(0, 300).replace(/\s+/g, " ")}`), (e) => line(`body-error ${r.url()} ${e}`));
  });
  pg.on("framenavigated", (f) => f === pg.mainFrame() && line(`navigated ${f.url().split("#")[0]}`));
}
/** Taps allow on every approval card of `roots`' trees on `pg`; returns taps. */
async function tapApprovals(pg, base, roots, taps) {
  const list = (await sessionsOn(base)).filter((s) => (roots.includes(s.tree?.root ?? s.session) || roots.includes(s.session)) && s.pending_approvals > 0);
  for (const s of list) {
    await pg.goto(`/s/${ulidOf(s.session)}`);
    const option = pg.locator("[data-testid=approval-card][data-pending=true] [data-testid=approval-option][data-option-kind^=allow]").first();
    if (!(await option.waitFor({ timeout: 8000 }).then(() => true).catch(() => false))) continue;
    await option.click({ timeout: 3000 }).then(() => taps.set(s.session, (taps.get(s.session) ?? 0) + 1)).catch(() => {});
    await sleep(500);
  }
}

// ---------- acting as an agent: its token through node 1's hub ----------

function environOf(pid) {
  try {
    return Object.fromEntries(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
  } catch {
    return null;
  }
}
function agentProcess(session, harness) {
  const row = sqlite(n1.db(), "SELECT * FROM sessions WHERE session = ?", [session])[0];
  if (!row?.adapter_pgid) return null;
  const leader = Number(row.adapter_pgid);
  for (const pid of [leader, ...groupMembers(leader).filter((p) => p !== leader)]) {
    const env = environOf(pid);
    if (env?.[TOKEN_VAR[harness]]) return { pid, token: env[TOKEN_VAR[harness]], env, worktree: row.worktree };
  }
  return null;
}
const mcpSessions = new Map();
async function hub(token, tool, args) {
  const post = async (body, sid) => {
    const r = await fetch(`${loopback}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
    const text = await r.text();
    return { status: r.status, sid: r.headers.get("mcp-session-id"), json: text.startsWith("{") ? JSON.parse(text) : text };
  };
  if (!mcpSessions.has(token)) {
    const init = await post({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e-m4", version: "0" } } });
    if (init.status !== 200) return { status: init.status, isError: true, text: String(init.json) };
    mcpSessions.set(token, init.sid);
  }
  const r = await post({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name: tool, arguments: args } }, mcpSessions.get(token));
  const result = r.json?.result;
  return { status: r.status, isError: result?.isError ?? true, text: result?.content?.[0]?.text ?? JSON.stringify(r.json), data: result?.structuredContent ?? null };
}

/**
 * A session on n1 that holds its turn open (a long shell command) so the writer can act as its
 * agent. Floor `none`: the shell runs without a card. Cancelled when its scenario ends.
 */
async function holder(base, pg, label, everyMs = SKIP_CF ? 250 : 1000) {
  const body = { client_request_id: rid(), prompt: "Run the shell command `sleep 900` and wait for it to finish, then reply with the word READY.", node: ids.n1, harness: "pi", model: MODEL, effort: null, repo: { provider: "node_local", node: ids.n1, name: "scratch" }, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null };
  const created = await pageFetch(pg, "/api/sessions", "POST", body);
  if (created.status !== 200) throw new Fail(`${label} create ${created.status} ${JSON.stringify(created.body)}`);
  const session = created.body.session;
  const proc = await until(`${label} running with its agent`, async () => ((await summaryOf(base, session))?.state === "running" ? agentProcess(session, "pi") : null), 120_000);
  const leader = Number(sqlite(n1.db(), "SELECT adapter_pgid FROM sessions WHERE session = ?", [session])[0].adapter_pgid);
  const sleeping = await until(`${label} in its shell command`, () => [leader, ...descendants(leader)].some((p) => /\bsleep\b/.test(readCmd(p) ?? "")) || null, 120_000).catch(() => null);
  if (!sleeping) throw new Inconclusive(`${label}: the model did not start the shell command`);
  // On Cloudflare one call a second: Workers Free allows 100 000 DO rows written a day, and each call writes about 15 on the replica.
  const writer = new Writer({ call: (tool, args) => hub(proc.token, tool, args), prefix: `${label.toLowerCase()}w`, everyMs, log: (l) => logs.L.push(`[writer] ${l}`) });
  return { session, proc, writer };
}
function readCmd(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
  } catch {
    return null;
  }
}
/** Every pid under `pid` (its descendants), from /proc. */
function descendants(pid) {
  const kids = new Map();
  for (const p of readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
    try {
      const stat = readFileSync(`/proc/${p}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      (kids.get(ppid) ?? kids.set(ppid, []).get(ppid)).push(Number(p));
    } catch {}
  }
  const out = [];
  const walk = (p) => (kids.get(p) ?? []).forEach((c) => (out.push(c), walk(c)));
  walk(pid);
  return out;
}
/** A checkpoint is a `workspace` event with op `checkpoint` (M1 §1.4). */
const isCheckpoint = (e) => e.type === "workspace" && e.payload?.op === "checkpoint";
const boardTasks = async (base, rootSession) => (await call(base, `/api/trees/${ulidOf(rootSession)}/board`)).body?.tasks ?? [];
async function cancelSession(base, session) {
  await call(base, `/api/sessions/${ulidOf(session)}/cancel`, { body: { client_request_id: rid() } });
}

/** Asserts that every acked writer call is on `base`'s board exactly once and nothing unsent is. */
async function writerOnBoard(label, base, w, rootSession) {
  const tasks = await boardTasks(base, rootSession);
  const ids_ = tasks.map((t) => t.id).filter((id) => id.startsWith(`${w.prefix}-`));
  const counts = new Map();
  for (const id of ids_) counts.set(id, (counts.get(id) ?? 0) + 1);
  const missing = [...w.acked.keys()].filter((id) => counts.get(id) !== 1);
  const unsent = ids_.filter((id) => !w.sent.has(id));
  return expect(`${label}.zero_lost_writes`, w.acked.size > 0 && !missing.length && !unsent.length, `acked ${w.acked.size}, on board ${ids_.length}, missing ${missing.slice(0, 5)}, unsent ${unsent.slice(0, 5)}`);
}

/** Every S event node 1's outbox marks acked is in `base`'s log exactly once, and seq is dense. */
async function outboxInLog(label, base, session, db = n1.db()) {
  const log = await events(base, session);
  const dense = log.every((e, i) => e.seq === i + 1);
  const eids = new Map();
  for (const e of log) eids.set(e.eid, (eids.get(e.eid) ?? 0) + 1);
  const acked = sqlite(db, "SELECT eid FROM outbox WHERE session = ? AND acked_seq IS NOT NULL", [session]).map((r) => r.eid);
  const off = acked.filter((eid) => eids.get(eid) !== 1);
  expect(`${label}.log_dense_and_complete`, dense && !off.length && acked.length > 0, `dense ${dense}, ${acked.length} acked, ${off.length} not exactly once (${off.slice(0, 3)})`);
  return log;
}

async function digestsEqual(label, deployments) {
  const objects = localObjects(dirs["cp-local"]);
  let res;
  let bad;
  // A write that lands after the lag wait, or a read that gets no JSON, differs once; a divergence stays.
  for (let attempt = 1; ; attempt++) {
    res = await compare(objects, deployments);
    bad = res.filter((r) => !r.equal);
    if (!bad.length || attempt === 3) break;
    writeFileSync(join(dirs.logs, `${label}-digests-${attempt}.json`), JSON.stringify(bad, null, 1));
    observe(`${label}.digests_again`, `attempt ${attempt}: ${bad.length} differ (${bad.slice(0, 3).map((b) => b.name).join(", ")})`);
    await sleep(5000);
  }
  const tables = res.reduce((n, r) => n + Object.keys(Object.values(r.by)[0] ?? {}).length, 0);
  observe(`${label}.digests`, `${res.length} objects, ${tables} tables, ${bad.length ? `${bad.length} differ` : "equal"}`);
  if (bad.length) writeFileSync(join(dirs.logs, `${label}-digests.json`), JSON.stringify(bad, null, 1));
  return expect(`${label}.digests_equal`, !bad.length && res.length > 2, bad.slice(0, 3).map((b) => `${b.name}: ${Object.entries(b.by).map(([cp, t]) => `${cp}=${t?.error ?? Object.entries(t ?? {}).filter(([, v]) => v).map(([k, v]) => `${k}:${v.rows}`).join("/")}`).join(" vs ")}`).join("; "));
}
const LOCAL_FILES = { cp: "local", data: dirs["cp-local"] };
const CF_PAGES = { cp: R.cp, url: R.url, secret: REPL_SECRET };
/** Both deployments' replication status and per-object states, into logs/, for a failed wait. */
async function dumpRepl(label) {
  const out = {};
  for (const [cp, base] of [["local", DEP.local.url], [R.cp, R.url]]) out[cp] = { status: await statusOn(base).catch((e) => String(e)), objects: (await call(base, "/api/replication/objects")).body };
  writeFileSync(join(dirs.logs, `repl-${label}-${Date.now()}.json`), JSON.stringify(out, null, 1));
}
async function lagZero(base, ms = 120_000) {
  try {
    return await until(`lag 0 on ${base}`, async () => {
      const s = await statusOn(base);
      return s?.deployments?.length > 1 && s.deployments.every((d) => d.lag_entries === 0) ? s : null;
    }, ms, 500);
  } catch (e) {
    const st = await statusOn(base);
    const objs = (await call(base, "/api/replication/objects")).body ?? [];
    const behind = objs.filter((o) => o.peers.some((p) => (p.acked?.seq ?? 0) !== o.tip.seq));
    writeFileSync(join(dirs.logs, `lag-${Date.now()}.json`), JSON.stringify({ status: st, behind }, null, 1));
    throw new Fail(`${e.message}: ${behind.length} objects behind (${behind.slice(0, 4).map((o) => `${o.name} tip ${o.tip.seq} ${o.peers.map((p) => `${p.cp}@${p.acked?.seq ?? "-"}${p.last_error ? ` ${p.last_error}` : ""}`).join(",")}`).join("; ")})`);
  }
}

// ---------- the Celld replica ----------

const CELLD = { cp: "celld", url: `http://${BRIDGE}:${PORT + 7}`, name: `alethio-e2e-celld-${process.pid}` };
const CELLD_PAGES = { cp: "celld", url: CELLD.url, secret: REPL_SECRET };
const ESBUILD_BIN = join(root, "node_modules/.pnpm/@esbuild+linux-x64@0.28.2/node_modules/@esbuild/linux-x64/bin/esbuild");
let celldUp = false;
/**
 * `celld dev` on a copy of dist/worker.js, async replica index 3, on the host network. Celld reads
 * bindings only from `vars` (docs/M4-P0.md row 7), so the replication secret sits in that copied
 * wrangler.jsonc: outside the run dir, mode 0600, deleted on exit.
 */
async function startCelld() {
  const dir = mkdtempSync(join(tmpdir(), "e2e-m4-celld-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "dist"));
  cpSync(join(root, "apps/control-plane/dist/worker.js"), join(dir, "dist/worker.js"));
  const cfg = JSON.parse(readFileSync(join(root, "apps/control-plane/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  cfg.vars = { ALETHIO_ORIGINS: CELLD.url, ALETHIO_CP_ID: CELLD.cp, ALETHIO_CP_INDEX: "3", ALETHIO_CP_URL: CELLD.url, ALETHIO_REPL_SECRET: REPL_SECRET, ALETHIO_REPL_TICK_MS: "1500", ALETHIO_LIVENESS_MS: "10000" };
  writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(cfg, null, 1), { mode: 0o600 });
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? "";
  const r = spawnSync("docker", ["run", "-d", "--name", CELLD.name, "--label", `alethio.e2e-m4=${root}`, "--network", "host", "-v", `${dir}:/app`, "-v", `${ESBUILD_BIN}:/usr/local/bin/esbuild:ro`, "-v", `${CA_BUNDLE}:/etc/alethio/ca.crt:ro`, "-e", "CELLD_ESBUILD=/usr/local/bin/esbuild", "-e", `HTTPS_PROXY=${proxy}`, "-e", `NO_PROXY=127.0.0.1,localhost,${BRIDGE}`, "-e", "DENO_CERT=/etc/alethio/ca.crt", PIN.celld, "dev", "/app", "--host", BRIDGE, "--port", String(PORT + 7), "--clean", "--no-watch", "--logs"], { encoding: "utf8" });
  if (r.status !== 0) return `docker run: ${r.stderr.trim().split("\n").at(-1)}`;
  temporary.push(["container", CELLD.name]);
  for (let i = 0; i < 60; i++) {
    const h = await fetch(`${CELLD.url}/healthz`).then((x) => x.status).catch(() => 0);
    if (h === 200) return null;
    if (docker("inspect", "-f", "{{.State.Running}}", CELLD.name) === "false") break;
    await sleep(500);
  }
  return `did not answer /healthz: ${spawnSync("docker", ["logs", CELLD.name], { encoding: "utf8" }).stderr.split("\n").filter((l) => /error/i.test(l)).slice(0, 2).join(" | ")}`;
}

// ---------- setup ----------

let doltImageBlocked = null;
let cfDeployed = false;
/** When this run first wrote to alethio-dev, and when its final wipe (its last write) started. */
const cfWindow = { since: null, wiped: null };
/** What this run left on alethio-dev, for the KEPT line: the wipe binding's end, or null once closed. */
const cfLeft = { deployed: false, wipeUntil: null, kept: null };
/** `docker pull` by digest, a no-op when present; three tries, since Docker Hub rate-limits this sandbox. */
function pullPinned(ref) {
  try {
    docker("image", "inspect", ref);
    return null;
  } catch {}
  let err = "";
  for (let i = 0; i < 3; i++) {
    const r = spawnSync("docker", ["pull", "-q", ref], { encoding: "utf8" });
    if (r.status === 0) return null;
    err = r.stderr.trim().split("\n").at(-1);
    spawnSync("sleep", ["15"]);
  }
  return err;
}

/** alethio-dev from the same dist/worker.js, wiped, with a two-hour wipe window that cleanup closes. */
async function setupCf() {
  const plan = await workersPlan();
  const cap = dailyRowCap(plan.plan);
  const used = await rowsToday();
  observe("setup.cf_plan", `${plan.plan} (${plan.source}); ${cap ? `${cap} Durable Object rows written a day` : "no daily row cap"}`);
  observe("setup.cf_rows_today", `${used}${cap ? ` of ${cap}` : ""} written on the account since 00:00 UTC (GraphQL, may trail by minutes); a run may write ${CF_ROWS_WORST} with both retries`);
  if (cap !== null && used + CF_ROWS_WORST > cap) throw new Quota(`${used} Durable Object rows written today; a run needs up to ${CF_ROWS_WORST} of the ${cap} free a day (run --skip-cf now, or the full run after 00:00 UTC)`);
  cfWindow.since = new Date().toISOString();
  writeFileSync(join(dirs.cf, "codes"), "", { mode: 0o600 });
  const dep = await agentctl(["deploy", "cloudflare", "--name", CF_NAME, "--cp-id", "cf", "--cp-index", "2", "--repl-secret-stdin", "--seal-key-stdin", "--allow-wipe-for", "120"], `${REPL_SECRET}\n${SEAL_KEY}\n`);
  temporary.push(["cloudflare-data", "alethio-dev storage"]);
  cfDeployed = true;
  Object.assign(cfLeft, { deployed: true, wipeUntil: dep.wipe_until ?? new Date(Date.now() + 120 * 60_000).toISOString() });
  observe("cf_url", dep.url ?? CF_URL);
  const wiped = await agentctlCf(["wipe", "--cp", CF_URL], `${REPL_SECRET}\n`);
  observe("setup.cf_wiped_before", wiped.wiped);
  const dist = sha256(readFileSync(join(root, "apps/control-plane/dist/worker.js")));
  const deployed = await deployedSha(CF_NAME);
  expect("setup.same_bundle", deployed === dist && dep.sha256 === dist, `deployed ${deployed}, uploaded ${dep.sha256}, dist ${dist}`);
}

async function setup() {
  execFileSync("node", [join(root, "scripts/check-disk.mjs"), "--need-gb", "3"], { stdio: "inherit" });
  for (const ref of [PIN.node, PIN.dolt]) {
    const err = pullPinned(ref);
    if (err && ref === PIN.node) throw new Error(`docker pull ${ref}: ${err}`);
    if (err) doltImageBlocked = err;
  }
  mkdirSync(join(dirs.n2ctx, "harness"), { recursive: true });
  for (const h of N2_HARNESSES) execFileSync("cp", ["-al", join(HARNESS_TREES, h), join(dirs.n2ctx, "harness", h)]);
  cpSync(N2_BIN, join(dirs.n2ctx, "alethio-node"));
  cpSync(join(root, "scripts/e2e/node2/entry.sh"), join(dirs.n2ctx, "entry.sh"));
  writeFileSync(join(dirs.n2ctx, "Dockerfile"), readFileSync(join(root, "scripts/e2e/node2/Dockerfile"), "utf8"));
  execFileSync("docker", ["build", "-q", "-t", N2_IMAGE, dirs.n2ctx], { stdio: ["ignore", "pipe", "pipe"] });
  rmSync(dirs.n2ctx, { recursive: true, force: true });
  temporary.push(["image", N2_IMAGE]);

  const upstream = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  fwd = startHelper("scripts/e2e/forward.mjs", ["--listen", `${BRIDGE}:${PORT + 3}`, "--allow", [...DEFAULT_ALLOW, ...(CF_HOST ? [`${CF_HOST}:443`] : [])].join(","), ...(upstream ? ["--upstream", upstream] : [])], logs.fwd);
  relay = startHelper("scripts/egress-relay.mjs", ["--port", String(PORT + 2)], logs.relay, { NODE_USE_ENV_PROXY: "1" });
  await Promise.all([fwd.ready, relay.ready]);

  if (SKIP_CF) {
    relay2 = startHelper("scripts/egress-relay.mjs", ["--port", String(R.relay), "--closed"], logs.relay2);
    await relay2.ready;
    const data = join(RUN, "cp-l2");
    mkdirSync(data, { recursive: true });
    L2 = new LocalCp({ data, lines: logs.L2, port: R.port, listen: R.listen, dep: R, relay: R.relay, tag: "L2" });
    await L2.start();
    observe("setup.replica", `l2 workerd at ${R.url}, egress closed; Cloudflare legs skipped (--skip-cf)`);
  } else await setupCf();
  const celldErr = await startCelld();
  celldUp = !celldErr;
  observe("setup.celld", celldErr ? `BLOCKED ${celldErr}` : `async replica at ${CELLD.url}`);
  if (celldErr) blocked.push(`Celld replica: ${celldErr}`);

  L = new LocalCp();
  const enroll = `env -i PATH=${JSON.stringify(process.env.PATH)} HOME=${JSON.stringify(dirs.home1)} ${NODE_BIN} enroll --cp ${DEP.local.url} --data ${dirs.node1} --work-root ${dirs.work} --code-stdin --name n1 --harness-dir ${HARNESS_TREES} --claude-bin ${process.env.CLAUDE_BIN ?? "/opt/node22/bin/claude"}`;
  await L.start(enroll);
  nodeCli(SENTINEL, "secrets", "set", "provider/deepseek", "--stdin");
  if (!doltImageBlocked) nodeCli("", "dolt", "install", "--from-image", PIN.dolt);
  else {
    // Docker Hub refused the pull; the binary P0 copied out of the same pinned image is used once its sha256 matches.
    const bin = join(root, ".probe/m4/dolt/dolt");
    const want = JSON.parse(readFileSync(join(root, "scripts/e2e/images.json"), "utf8")).binaries.find((b) => b.id === "dolt").sha256;
    if (!existsSync(bin) || sha256(readFileSync(bin)) !== want) throw new Error(`dolt image BLOCKED (${doltImageBlocked}) and no verified P0 copy of the binary`);
    mkdirSync(join(dirs.node1, "bin"), { recursive: true });
    cpSync(bin, join(dirs.node1, "bin/dolt"));
    chmodSync(join(dirs.node1, "bin/dolt"), 0o755);
    observe("setup.dolt_image", `BLOCKED ${doltImageBlocked}; binary from P0's copy of the pinned image, sha256 ${want.slice(0, 12)} verified`);
  }
  n1 = new HostNode();
  n1.start();
  await until("node 1's loopback address", () => (loopback = logs.n1.map((l) => l.line.match(/loopback gateway and hub on (\S+)/)?.[1]).find(Boolean)) && (loopback = `http://${loopback}`), 30_000, 200);

  browser = await chromium.launch({ proxy: upstream ? { server: upstream, bypass: `127.0.0.1,${BRIDGE},localhost` } : undefined });
  lctx = await newContext(DEP.local.url);
  page = await lctx.newPage();
  await page.goto("/");
  await page.getByTestId("pair").waitFor();
  await page.getByTestId("pair-code").fill(L.deviceCode);
  await page.getByTestId("pair-name").fill("phone").catch(() => {});
  await page.getByTestId("pair-submit").click();
  await page.getByTestId("new-task").waitFor({ timeout: 15_000 });
  cookie = (await lctx.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  saveAgentctlState();
  ids.n1 = await until("node 1 online", async () => (await nodesOn(DEP.local.url)).find((n) => n.name === "n1" && n.online)?.node, 60_000);

  // Node 2: its own container, enrolled through docker exec with a code minted from the page.
  const code = await pageFetch(page, "/api/pair/codes", "POST", { kind: "node" });
  if (code.status !== 200) throw new Error(`node code: ${code.status}`);
  docker("run", "-d", "--name", N2_NAME, "--label", `alethio.e2e-m4=${root}`, "--hostname", "n2", "-v", `${CA_BUNDLE}:/etc/alethio/ca.crt:ro`, "-e", `HTTPS_PROXY=http://${BRIDGE}:${PORT + 3}`, "-e", `https_proxy=http://${BRIDGE}:${PORT + 3}`, "-e", `NO_PROXY=${BRIDGE}`, "-e", `no_proxy=${BRIDGE}`, "-e", "SSL_CERT_FILE=/etc/alethio/ca.crt", "-e", "NODE_EXTRA_CA_CERTS=/etc/alethio/ca.crt", N2_IMAGE);
  temporary.push(["container", N2_NAME]);
  dockerIn(`${code.body.code}\n`, "exec", "-i", N2_NAME, "alethio-node", "enroll", "--cp", DEP.local.lan, "--data", "/home/node/data", "--work-root", "/home/node/work", "--code-stdin", "--name", "n2", "--harness-dir", "/opt/alethio/harness", "--node-bin", "/usr/local/bin/node", "--claude-bin", "/nonexistent/claude");
  dockerIn(`${SENTINEL}\n`, "exec", "-i", N2_NAME, "alethio-node", "secrets", "set", "provider/deepseek", "--stdin", "--data", "/home/node/data");
  docker("exec", N2_NAME, "touch", "/home/node/data/enrolled");
  ids.n2 = await until("node 2 online", async () => (await nodesOn(DEP.local.url)).find((n) => n.name === "n2" && n.online)?.node, 90_000);

  // The seed repo `demo` on the remote, imported through node 1.
  const seed = join(dirs.repos, "seed");
  mkdirSync(join(seed, "src"), { recursive: true });
  writeFileSync(join(seed, "README.md"), "# demo\n");
  writeFileSync(join(seed, "src/lib.txt"), "lib\n");
  const genv = { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.invalid", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.invalid" };
  for (const a of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "seed"]]) execFileSync("git", ["-C", seed, ...a], { env: genv });
  const put = await pageFetch(page, "/api/repos/demo", "PUT", { trunk: "main" });
  if (put.status !== 200) throw new Error(`PUT /api/repos/demo ${put.status} ${JSON.stringify(put.body)}`);
  for (const item of [
    { kind: "profile", name: "reverser", role: "You reverse words.", harness: "pi", model: MODEL, effort: null, skills: null, tool_rules: [], budget: null },
    { kind: "a2a_endpoint", name: "reverser", profile: "reverser", node: ids.n1, description: "Reverses words.", skills: [{ id: "reverse", name: "Reverse", description: "Reverse a word." }], limits: null, approval_floor: null, allow_tools: [], max_live_trees: null },
  ]) {
    const r = await pageFetch(page, `/api/registry/items/${item.kind}/${item.name}`, "PUT", item);
    if (r.status !== 200) throw new Error(`registry ${item.kind} ${r.status} ${JSON.stringify(r.body)}`);
  }
  const pushed = execFileSync(NODE_BIN, ["repo", "push", "demo", "--dir", seed, "--trunk", "main", "--data", dirs.node1], { encoding: "utf8", env: { PATH: process.env.PATH } });
  observe("setup.demo", pushed.trim().split("\n").join(" "));
}

// ---------- K: the pairing ticket under a flood ----------

async function scenarioK() {
  const minted = await pageFetch(page, "/api/pair/codes", "POST", { kind: "device" });
  if (minted.status !== 200 || !minted.body.link) throw new Fail(`pair code with link: ${minted.status} ${JSON.stringify(minted.body)}`);
  const id = minted.body.code.split("-")[0];
  const wrong = () => `${id}-${String(randomBytes(8).readBigUInt64BE() % 10n ** 12n).padStart(12, "0")}`;
  const statuses = [];
  let linkAt = null;
  // The link is opened first; the flood starts once the page shows the code, and runs at least 300
  // claims and until the link's claim has answered, so the two overlap.
  const ctx2 = await newContext(DEP.local.lan);
  const p2 = await ctx2.newPage();
  const claims = [];
  p2.on("response", (r) => r.url().endsWith("/api/pair/claim") && claims.push(r.status()));
  await p2.goto(`/${minted.body.link}`);
  await p2.getByTestId("pair-submit").waitFor({ timeout: 30_000 });
  await p2.getByTestId("pair-name").fill("phone2").catch(() => {});
  const flood = (async () => {
    let next = 0;
    const worker = async () => {
      while (next < 300 || (linkAt === null && next < 5000)) {
        next++;
        const r = await fetch(`${DEP.local.lan}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: DEP.local.lan }, body: JSON.stringify({ code: wrong(), kind: "device", name: "flood" }) }).catch(() => null);
        statuses.push({ at: Date.now(), status: r?.status ?? 0 });
        await r?.text().catch(() => {});
      }
    };
    await Promise.all(Array.from({ length: 20 }, worker));
  })();
  await until("the flood saturating the gate", () => statuses.some((x) => x.status === 429), 30_000, 20);
  const t0 = Date.now();
  await p2.getByTestId("pair-submit").click();
  const paired = await p2.getByTestId("new-task").waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
  linkAt = Date.now();
  observe("k.ticket_claim_ms", linkAt - t0);
  await flood;
  const me = await pageFetch(p2, "/api/me", "GET");
  const after429 = statuses.filter((s) => s.status === 429).length;
  const overlapped = statuses.some((s) => s.status === 429 && s.at >= t0 && s.at <= linkAt);
  expect("k.ticket_paired", paired && me.status === 200 && !claims.includes(429), `paired ${paired}, me ${me.status}, claims ${claims}`);
  expect("k.flood_throttled", after429 > 0 && overlapped, `${after429} flood 429s, overlapped ${overlapped}, statuses ${[...new Set(statuses.map((s) => s.status))]}`);
  await shot(p2, "k-paired");
  await ctx2.close();
}

// ---------- N: two machines and placement ----------

async function scenarioN() {
  const pid2 = Number(docker("inspect", "-f", "{{.State.Pid}}", N2_NAME));
  const ns = (pid, kind) => execFileSync("readlink", [`/proc/${pid}/ns/${kind}`], { encoding: "utf8" }).trim();
  const host2 = docker("exec", N2_NAME, "hostname");
  const own2 = n2Rows("SELECT key, value FROM identity").map((r) => `${r.key}=${String(r.value).slice(0, 40)}`);
  const own1 = sqlite(n1.db(), "SELECT key, value FROM identity");
  const n2Id = n2Rows("SELECT value FROM identity WHERE key = 'node'")[0]?.value;
  expect(
    "n.separate_machine",
    ids.n1 !== ids.n2 && ns(pid2, "net") !== ns(n1.proc.pid, "net") && ns(pid2, "mnt") !== ns(n1.proc.pid, "mnt") && host2 === "n2" && !existsSync("/home/node/data/node.sqlite") && n2Id === ids.n2 && !own1.some((r) => r.value === ids.n2),
    `n2 pid ${pid2} net ${ns(pid2, "net")} vs ${ns(n1.proc.pid, "net")}, hostname ${host2}, n2 identity ${own2.join(",")}`,
  );
  await until("n1 and n2 online", async () => (await nodesOn(DEP.local.url)).filter((n) => n.online).length >= 2, 60_000);
  await page.goto("/machines");
  await page.locator("[data-testid=machine]").nth(1).waitFor({ timeout: 15_000 });
  const rows = await machines(page);
  observe("n.machines", rows);
  const r1 = rows.find((r) => r.name === "n1");
  const r2 = rows.find((r) => r.name === "n2");
  expect(
    "n.machines_view",
    r1?.online === "true" && r1.harnesses === "claude-code,codex,dsh,pi" && ["git-worktree", "repo", "container", "dolt"].every((w) => r1.workspaces.split(",").includes(w)) && r2?.online === "true" && N2_HARNESSES.every((h) => r2.harnesses.split(",").includes(h)) && !r2.harnesses.includes("claude-code") && r2.workspaces.split(",").includes("repo") && r1.cp === "local" && r2.cp === "local",
    JSON.stringify(rows),
  );
  await shot(page, "n-machines");

  // Node 2's egress: no credential without the forwarder, the forwarder refuses Cloudflare's API.
  const curl = (...a) => spawnSync("docker", ["exec", "-u", "node", "-e", "HTTPS_PROXY=", "-e", "https_proxy=", N2_NAME, "curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "15", ...a], { encoding: "utf8" });
  const direct = curl("https://api.cloudflare.com/client/v4/user/tokens/verify");
  const via = curl("-x", `http://${BRIDGE}:${PORT + 3}`, "https://api.cloudflare.com/client/v4/user/tokens/verify");
  const ds = curl("-x", `http://${BRIDGE}:${PORT + 3}`, "https://api.deepseek.com/models");
  const directCode = direct.stdout.trim();
  expect("n.node2_cf_api", directCode !== "200" && /^(000|403|401|400)$/.test(directCode) && via.status !== 0 && (via.stdout.trim() === "000" || via.stdout.trim() === "403") && /^[1-5]\d\d$/.test(ds.stdout.trim()) && ds.stdout.trim() !== "000", `direct ${directCode} (exit ${direct.status}), via forwarder ${via.stdout.trim()} (exit ${via.status}), deepseek ${ds.stdout.trim()}`);
  observe("n.node2_cf_api", directCode === "000" ? "refused" : `no credential (${directCode}); forwarder refused CONNECT`);

  // Placement by capability.
  const placed = await pageFetch(page, "/api/sessions", "POST", { client_request_id: rid(), prompt: "Reply with the word READY.", node: null, harness: "claude-code", model: MODEL, effort: "low", repo: { provider: "remote", repo: "demo", base: "refs/heads/main" }, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null });
  if (placed.status !== 200) throw new Fail(`placed create ${placed.status} ${JSON.stringify(placed.body)}`);
  const pl = (await events(DEP.local.url, placed.body.session)).find((e) => e.type === "placement")?.payload;
  const n2c = pl?.candidates.find((c) => c.node === ids.n2);
  // n2's image has no claude CLI: it lists claude-code as not installed, which placement reads as not ready.
  expect("n.placement_capability", pl?.node === ids.n1 && pl.reason === "capability" && n2c?.eligible === false && ["harness_missing", "harness_not_ready"].includes(n2c.why), JSON.stringify(pl));
  const doneP = await untilState(DEP.local.url, placed.body.session, TERMINAL, 180_000);
  if (doneP.state !== "done") throw new Inconclusive(`placed session ended ${doneP.state}`);

  // Queue, then move.
  docker("stop", "-t", "5", N2_NAME);
  const offAt = Date.now();
  await until("n2 offline", async () => (await nodesOn(DEP.local.url)).find((n) => n.node === ids.n2)?.online === false, 30_000);
  observe("n.offline_after_ms", Date.now() - offAt);
  await page.goto("/machines");
  await page.locator(`[data-testid=machine][data-name=n2][data-online=false]`).waitFor({ timeout: 15_000 });
  await shot(page, "n-machines-offline");
  const mk = (word, on) => pageFetch(page, "/api/sessions", "POST", { client_request_id: rid(), prompt: `Reply with the word ${word}.`, node: ids.n2, harness: "codex", model: MODEL, effort: "low", repo: { provider: "remote", repo: "demo", base: "refs/heads/main" }, approval_floor: "none", nodes: [ids.n1, ids.n2], on_offline: on, move_after_ms: on === "move" ? 15_000 : null });
  const createdAt = Date.now();
  const A = await mk("MOVED", "move");
  const B = await mk("WAITED", "wait");
  if (A.status !== 200 || B.status !== 200) throw new Fail(`queued creates ${A.status} ${B.status} ${JSON.stringify(A.body)}`);
  ids.moved = A.body.session;
  expect("n.queued", (await summaryOf(DEP.local.url, A.body.session))?.state === "queued" && (await summaryOf(DEP.local.url, B.body.session))?.state === "queued");
  const moved = await until("A moved", async () => (await events(DEP.local.url, A.body.session)).find((e) => e.type === "placement" && e.payload.reason === "moved_offline"), 40_000);
  const movedMs = Date.parse(moved.ts ?? moved.at ?? new Date().toISOString()) - createdAt;
  observe("n.move_after_ms", movedMs);
  expect("n.moved_to_n1", moved.payload.node === ids.n1 && moved.payload.previous === ids.n2, JSON.stringify(moved.payload));
  const aDone = await untilState(DEP.local.url, A.body.session, TERMINAL, 180_000);
  if (aDone.state !== "done") throw new Inconclusive(`A ended ${aDone.state}`);
  const bLog = await events(DEP.local.url, B.body.session);
  expect("n.b_waits", (await summaryOf(DEP.local.url, B.body.session))?.state === "queued" && !bLog.some((e) => e.type === "placement" && e.payload.reason !== "requested"), JSON.stringify(bLog.map((e) => e.type)));
  const wait = 30_000 - (Date.now() - createdAt);
  if (wait > 0) await sleep(wait);
  expect("n.b_still_queued_30s", (await summaryOf(DEP.local.url, B.body.session))?.state === "queued");
  docker("start", N2_NAME);
  await until("n2 online again", async () => (await nodesOn(DEP.local.url)).find((n) => n.node === ids.n2)?.online, 90_000);
  let sawCodex = false;
  const bDone = await until("B done", async () => {
    try {
      if (docker("top", N2_NAME).includes("codex")) sawCodex = true;
    } catch {}
    const s = await summaryOf(DEP.local.url, B.body.session);
    return s && TERMINAL.has(s.state) ? s : null;
  }, 240_000);
  if (bDone.state !== "done") throw new Inconclusive(`B ended ${bDone.state}`);
  const n2Sessions = new Set(n2Rows("SELECT DISTINCT session FROM outbox").map((r) => r.session));
  expect("n.b_ran_on_n2", sawCodex && n2Sessions.has(B.body.session) && !n2Sessions.has(A.body.session), `codex seen ${sawCodex}, n2 outbox sessions ${[...n2Sessions]}`);
}
async function machines(pg) {
  return pg.locator("[data-testid=machine]").evaluateAll((els) => els.map((e) => ({ name: e.dataset.name, online: e.dataset.online, cp: e.dataset.cp, harnesses: e.dataset.harnesses, workspaces: e.dataset.workspaces })));
}

// ---------- W: workspace providers ----------

async function scenarioW() {
  const NC = `nc-${randomBytes(4).toString("hex")}`;
  const c = await pageFetch(page, "/api/sessions", "POST", { client_request_id: rid(), prompt: `Use a shell command to create the file c.txt containing exactly ${NC}, then reply DONE.`, node: ids.n1, harness: "codex", model: MODEL, effort: "low", repo: { provider: "container", node: ids.n1, name: "scratch" }, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null });
  if (c.status !== 200) throw new Fail(`container create ${c.status} ${JSON.stringify(c.body)}`);
  const name = `alethio-${ulidOf(c.body.session).toLowerCase()}`;
  const seen = await until("the agent's container", () => {
    const list = docker("ps", "--format", "{{.Names}}");
    return list.split("\n").find((n) => n.toLowerCase() === name || n.toLowerCase().includes(ulidOf(c.body.session).toLowerCase())) ?? null;
  }, 120_000, 500);
  const info = JSON.parse(docker("inspect", seen))[0];
  const mounts = info.Mounts.map((m) => `${m.Source}:${m.Destination}:${m.RW ? "rw" : "ro"}`);
  const uid = String(process.getuid());
  const imageId = docker("image", "inspect", "-f", "{{.Id}}", PIN.node);
  const noDocker = spawnSync("docker", ["exec", seen, "sh", "-c", "command -v docker; ls /var/run/docker.sock /run/docker.sock /docker.sock 2>/dev/null; true"], { encoding: "utf8" }).stdout.trim() === "";
  observe("w.agent_docker", noDocker ? "absent" : "present");
  observe("w.container_image", `${PIN.node} (${info.Image === imageId ? "same id" : info.Image})`);
  const cpid = Number(info.State.Pid);
  const ns = (pid, k) => execFileSync("readlink", [`/proc/${pid}/ns/${k}`], { encoding: "utf8" }).trim();
  expect(
    "w.container_shape",
    info.Image === imageId && info.HostConfig.NetworkMode === "host" && String(info.Config.User).split(":")[0] === uid && !mounts.some((m) => m.includes("docker.sock")) && mounts.some((m) => m.includes(":ro")) && mounts.some((m) => m.endsWith(":rw")) && noDocker && ns(cpid, "mnt") !== ns(n1.proc.pid, "mnt") && ns(cpid, "pid") !== ns(n1.proc.pid, "pid"),
    `image ${info.Image === imageId}, net ${info.HostConfig.NetworkMode}, user ${info.Config.User} vs ${uid}, mounts ${mounts.join(" ")}`,
  );
  // Codex in a container cannot use its own sandbox, so it asks before running a command: the phone allows it.
  const wTaps = new Map();
  const cDone = await until("the container session to end", async () => {
    await tapApprovals(page, DEP.local.url, [c.body.session], wTaps);
    const s = await summaryOf(DEP.local.url, c.body.session);
    return s && TERMINAL.has(s.state) ? s : null;
  }, 300_000, 2000);
  observe("w.container_taps", [...wTaps.values()].reduce((a, b) => a + b, 0));
  const log = await events(DEP.local.url, c.body.session);
  const ck = log.filter((e) => isCheckpoint(e)).at(-1)?.payload;
  const wt = sqlite(n1.db(), "SELECT worktree FROM sessions WHERE session = ?", [c.body.session])[0]?.worktree;
  let content = null;
  try {
    content = git(wt, "show", `${ck.commit}:c.txt`).trim();
  } catch {}
  if (content === null) throw new Inconclusive(`container: c.txt was not written (state ${cDone.state})`);
  const calls = log.filter((e) => e.type === "model_call");
  // Peer binding admitted every call the gateway forwarded: `ok`, or the provider's own error.
  const refused = calls.filter((e) => e.payload.outcome !== "ok" && e.payload.outcome !== "upstream_error");
  const providerErrors = calls.filter((e) => e.payload.outcome === "upstream_error");
  if (providerErrors.length) observe("w.container_provider_errors", `${providerErrors.length} of ${calls.length} calls answered ${[...new Set(providerErrors.map((e) => e.payload.status))].join(",")} by the provider`);
  const gone = !docker("ps", "-a", "--format", "{{.Names}}").split("\n").includes(seen);
  expect("w.container_checkpoint", content === NC && Object.keys(ck.trailers ?? {}).length > 0 && calls.some((e) => e.payload.outcome === "ok") && refused.length === 0 && gone, `c.txt ${content}, trailers ${JSON.stringify(ck?.trailers)}, calls ${calls.map((e) => `${e.payload.status}:${e.payload.outcome}`)}, container gone ${gone}`);

  const ND = `nd-${randomBytes(4).toString("hex")}`;
  const d = await pageFetch(page, "/api/sessions", "POST", { client_request_id: rid(), prompt: `Run: dolt sql -q "CREATE TABLE items(id INT PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, '${ND}')". Then reply DONE.`, node: ids.n1, harness: "dsh", model: MODEL, effort: null, repo: { provider: "dolt", node: ids.n1, db: "inventory" }, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null });
  if (d.status !== 200) throw new Fail(`dolt create ${d.status} ${JSON.stringify(d.body)}`);
  let dockerChild = false;
  const dDone = await until("dolt session done", async () => {
    for (const p of descendants(n1.proc.pid)) if (/(^|\/)docker( |$)/.test(readCmd(p) ?? "")) dockerChild = true;
    await tapApprovals(page, DEP.local.url, [d.body.session], wTaps);
    const s = await summaryOf(DEP.local.url, d.body.session);
    return s && TERMINAL.has(s.state) ? s : null;
  }, 240_000, 200);
  const dlog = await events(DEP.local.url, d.body.session);
  const ran = dlog.some((e) => e.type === "tool_call" && JSON.stringify(e.payload).includes("dolt sql"));
  if (!ran) throw new Inconclusive(`dolt: the model did not run dolt sql (state ${dDone.state})`);
  const dEnd = dlog.filter((e) => e.type === "status").at(-1)?.payload;
  const lastCall = dlog.filter((e) => e.type === "model_call").at(-1)?.payload;
  if (dEnd?.state === "failed" && lastCall?.outcome === "upstream_error" && !String(dEnd.detail).startsWith("end of turn")) throw new Inconclusive(`dolt: the provider failed the turn after dolt sql ran (${lastCall.status}: ${String(dEnd.detail).slice(0, 160)})`);
  const dck = dlog.filter((e) => isCheckpoint(e)).at(-1)?.payload;
  const clone = sqlite(n1.db(), "SELECT worktree FROM sessions WHERE session = ?", [d.body.session])[0]?.worktree;
  const image = doltImageBlocked ? ["-v", `${join(root, ".probe/m4/dolt/dolt")}:/usr/local/bin/dolt:ro`, "--entrypoint", "/usr/local/bin/dolt", PIN.node] : ["--entrypoint", "dolt", PIN.dolt];
  const dolt = (...a) => spawnSync("docker", ["run", "--rm", "--network", "none", "--user", `${process.getuid()}:${process.getgid()}`, "-e", "HOME=/tmp", "-v", `${clone}:/db`, "-w", "/db", ...image, ...a], { encoding: "utf8" });
  const branch = `alethio/${ulidOf(d.body.session)}`;
  const sel = dolt("sql", "-r", "csv", "-q", `SELECT name FROM items AS OF '${branch}'`);
  const dl = dolt("log", "-n", "1", branch);
  const pinned = JSON.parse(readFileSync(join(root, "scripts/e2e/images.json"), "utf8")).binaries.find((b) => b.id === "dolt").sha256;
  const copy = join(clone, ".alethio-dolt/libexec/dolt");
  const invLog = join(clone, ".alethio-dolt/invocations.log");
  const doltCalls = existsSync(invLog) ? readFileSync(invLog, "utf8").split("\n").filter(Boolean).map((l) => l.split("\t")) : [];
  const copySha = existsSync(copy) ? createHash("sha256").update(readFileSync(copy)).digest("hex") : null;
  const pinnedRan = doltCalls.some((c) => c[3]?.startsWith("sql")) && doltCalls.every((c) => c[1] === copy && c[2] === pinned) && copySha === pinned;
  const foreign = [...foreignDolts(clone, [join(clone, ".alethio-dolt/bin/dolt"), copy], true), ...foreignDolts(join(dirs.work, "homes", ulidOf(d.body.session)), [], false)];
  const notFound = dlog.some((e) => e.type === "tool_result" && /dolt: (command )?not found/.test(JSON.stringify(e.payload)));
  observe("w.dolt_binary", `${doltCalls.length} agent dolt call(s), ${[...new Set(doltCalls.map((c) => `${c[1]} sha256 ${c[2]?.slice(0, 12)}`))].join(", ") || "none"}; foreign dolt binaries: ${foreign.join(", ") || "none"}; command not found: ${notFound}`);
  expect("w.dolt_pinned_binary", pinnedRan && foreign.length === 0 && !notFound, `calls ${JSON.stringify(doltCalls.slice(0, 5))}, copy sha256 ${copySha}, foreign ${foreign.join(", ")}, not found ${notFound}`);
  expect("w.dolt", !dockerChild && dck?.vcs === "dolt" && /^[0-9a-v]{32}$/.test(dck.commit) && sel.stdout.includes(ND) && /Agent-Session/i.test(dl.stdout), `docker child ${dockerChild}, ck ${JSON.stringify(dck)}, select ${sel.stdout.trim()} ${sel.stderr.trim().slice(0, 200)}, log ${dl.stdout.slice(0, 300)}`);
}

/** Every file under `dir` named `dolt` or like a release archive (or, with `elf`, starting with the ELF magic), except `allowed`. */
function foreignDolts(dir, allowed, elf) {
  const found = [];
  const walk = (d) => {
    for (const e of existsSync(d) ? readdirSync(d, { withFileTypes: true }) : []) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && !allowed.includes(p) && (/^dolt(-(linux|darwin|windows)\b.*)?$/.test(e.name) || (elf && readFileSync(p).subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))))) found.push(p);
    }
  };
  walk(dir);
  return found;
}

// ---------- G: GitHub as a source ----------

async function scenarioG() {
  const put = await pageFetch(page, "/api/registry/items/github_source/gh", "PUT", { kind: "github_source", name: "gh", repo: "acme/widgets", events: ["issue_comment", "pull_request_review_comment"], trigger: "/alethio", allow_authors: ["octo-dev"] });
  if (put.status !== 200) throw new Fail(`github_source put ${put.status} ${JSON.stringify(put.body)}`);
  const minted = await pageFetch(page, "/api/sources/gh/secret", "POST", {});
  if (minted.status !== 200) throw new Fail(`source secret ${minted.status} ${JSON.stringify(minted.body)}`);
  secrets.source = minted.body.secret;
  const NG = `ng-${randomBytes(4).toString("hex")}`;
  const sample = (f) => JSON.parse(readFileSync(join(root, "scripts/e2e/github", f), "utf8"));
  const send = async (event, payload, { delivery = randomBytes(8).toString("hex"), key = secrets.source } = {}) => {
    const raw = JSON.stringify(payload);
    const sig = `sha256=${createHmac("sha256", key).update(raw).digest("hex")}`;
    const r = await fetch(`${DEP.local.url}/hooks/github/gh`, { method: "POST", headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": sig }, body: raw });
    return { status: r.status, body: await r.json().catch(() => null), delivery };
  };
  const ic = sample("issue_comment.json");
  ic.repository.full_name = "acme/widgets";
  ic.comment.user.login = "octo-dev";
  ic.comment.body = `/alethio add a health check ${NG}`;
  const first = await send("issue_comment", ic);
  expect("g.accepted", first.status === 202 && first.body?.accepted === true && /^wi_/.test(first.body.work_item), JSON.stringify(first));
  const dup = await send("issue_comment", ic, { delivery: first.delivery });
  expect("g.duplicate", dup.body?.accepted === false && dup.body.ignored === "duplicate", JSON.stringify(dup));
  const bad = await send("issue_comment", ic, { key: "wrong-key" });
  expect("g.bad_signature", bad.status === 401, JSON.stringify(bad));
  const mal = structuredClone(ic);
  mal.comment.user.login = "mallory";
  const ign = await send("issue_comment", mal);
  expect("g.author", ign.body?.accepted === false && ign.body.ignored === "author", JSON.stringify(ign));
  const pr = sample("pull_request_review_comment.json");
  pr.repository.full_name = "acme/widgets";
  pr.comment.user.login = "octo-dev";
  pr.comment.body = `/alethio fix the review note ${NG}`;
  const second = await send("pull_request_review_comment", pr);
  expect("g.second", second.status === 202 && second.body?.accepted === true, JSON.stringify(second));
  const items = (await call(DEP.local.url, "/api/work-items")).body ?? [];
  expect("g.work_items", items.length === 2 && items.every((w) => w.body.includes(NG) && !w.body.startsWith("/alethio")), JSON.stringify(items.map((w) => w.body)));
  ids.workItems = items.map((w) => w.id);
  const before = (await sessionsOn(DEP.local.url)).length;
  await page.goto("/inbox");
  await page.locator("[data-testid=work-item]").nth(1).waitFor({ timeout: 15_000 });
  await shot(page, "g-inbox");
  await page.locator("[data-testid=work-item] .machine-head").first().click();
  await page.locator("[data-testid=work-item-start]").first().click({ timeout: 10_000 });
  const prefilled = await page.getByTestId("prompt").inputValue({ timeout: 10_000 }).catch(async () => (await page.locator("textarea").first().inputValue().catch(() => "")));
  await shot(page, "g-start");
  expect("g.start_prefills", prefilled.includes(NG) && (await sessionsOn(DEP.local.url)).length === before, `prefill ${JSON.stringify(prefilled.slice(0, 80))}`);
  observe("g.real_github", "BLOCKED no GitHub credentials in this environment");
  blocked.push("real GitHub delivery");
}

// ---------- M: replication and migration, local to Cloudflare ----------

let cfCtx;
let cfPage;
/** A context on CF's origin, logged in through a single-use login link minted on `fromPage`. */
async function loginOnCf(fromPage) {
  const minted = await pageFetch(fromPage, "/api/me/links", "POST", { cp: R.cp });
  if (minted.status !== 200) throw new Fail(`login link ${minted.status} ${JSON.stringify(minted.body)}`);
  (secrets.tickets ??= []).push(minted.body.link.split("#login=")[1]);
  const ctx = await newContext(R.url);
  const pg = await ctx.newPage();
  const logins = [];
  pg.on("response", (r) => r.url().endsWith("/api/login") && logins.push(r.status()));
  await pg.goto(minted.body.link.slice(R.url.length));
  await until("the login on CF", () => logins.length > 0, 30_000, 200);
  return { ctx, pg, link: minted.body.link, logins };
}

async function scenarioM() {
  // One call a second here even with --skip-cf: m's windows (the first ack, 6 s on the phone, 5 s
  // before the migrate, the migrate, an ack after it) must fit S0's 32 writes a turn.
  const s0 = await holder(DEP.local.url, page, "M", 1000);
  ids.s0 = s0.session;
  const w = s0.writer.start();
  await until("the writer's first ack on L", () => w.acked.size > 0 || w.errors.length > 0, 60_000, 200).catch(() => null);
  if (!w.acked.size) throw new Fail(`the writer acked nothing on L: ${JSON.stringify(w.errors.slice(0, 3))} last ${w.last ?? ""}`);
  // S0's turn allows 32 board writes (SwarmDO WRITES_PER_TURN): the writer runs only where m measures it, the phone's view and the migrate.
  await w.pause();

  const rep = await agentctlCf(["replicate", "--from", DEP.local.url, "--to", R.url, "--sync"]);
  observe("m.replicate", { cp: rep.deployment?.cp, objects: rep.objects, lag: rep.lag });
  const st = await statusOn(DEP.local.url);
  const links = st.links.map((l) => `${l.from}->${l.to}`);
  expect("m.links", links.includes(`local->${R.cp}`) && !links.includes(`${R.cp}->local`) && st.deployments.some((d) => d.cp.cp === R.cp && d.cp.index === 2 && d.cp.sync) && st.self.index === 1, `${links} ${JSON.stringify(st.deployments.map((d) => d.cp))}`);
  if (celldUp) {
    const rc = await agentctl(["replicate", "--from", DEP.local.url, "--to", CELLD.url]);
    const st2 = await statusOn(DEP.local.url);
    expect("m.celld_async", rc.deployment?.cp === "celld" && st2.deployments.some((d) => d.cp.cp === "celld" && d.cp.index === 3 && !d.cp.sync) && st2.deployments.some((d) => d.cp.cp === R.cp && d.cp.sync), JSON.stringify(st2.deployments.map((d) => d.cp)));
  }

  await w.pause();
  await lagZero(DEP.local.url);
  const objects = localObjects(dirs["cp-local"]);
  let shaOk = 0;
  const shaBad = [];
  for (const o of objects) {
    const f = objectFile(dirs["cp-local"], o.class, o.name);
    const mine = f ? chainOf(f) : null;
    const theirs = (await replSecretCall(R.url, `/repl/${o.class}/${encodeURIComponent(o.name)}/digest`)).body;
    if (mine?.ok && theirs?.tip?.sha === mine.sha) shaOk++;
    else shaBad.push(`${o.name}: ${mine?.ok} ${mine?.sha?.slice(0, 8)} vs ${theirs?.tip?.sha?.slice(0, 8) ?? JSON.stringify(theirs).slice(0, 80)}`);
  }
  observe("m.objects", objects.length);
  expect("m.chain_shas", shaOk === objects.length, shaBad.slice(0, 4).join("; "));
  await digestsEqual("m", [LOCAL_FILES, CF_PAGES, ...(celldUp ? [CELLD_PAGES] : [])]);

  // The phone on the replica.
  const cf = await loginOnCf(page);
  const banner = cf.pg.getByTestId("read-only-banner");
  await banner.waitFor({ timeout: 30_000 });
  const primaryAttr = await banner.getAttribute("data-primary");
  await cf.pg.goto(`/s/${ulidOf(s0.session)}`);
  const count = async () => (await events(R.url, s0.session).catch(() => [])).length;
  w.resume();
  const c1 = await count();
  await sleep(6000);
  const c2 = await count();
  await w.pause();
  await cf.pg.goto("/");
  const newDisabled = await cf.pg.locator("[data-testid=new-task][disabled]").waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
  const post = await pageFetch(cf.pg, "/api/sessions", "POST", { client_request_id: rid(), prompt: "x", node: ids.n1, harness: "pi", model: MODEL, effort: null, repo: { provider: "node_local", node: ids.n1, name: "scratch" }, nodes: null, on_offline: null, move_after_ms: null });
  const again = await (await newContext(R.url)).newPage();
  const second = [];
  again.on("response", (r) => r.url().endsWith("/api/login") && second.push(r.status()));
  await again.goto(cf.link.slice(R.url.length));
  await until("the second login", () => second.length > 0, 20_000, 200).catch(() => {});
  await again.context().close();
  await cf.pg.goto("/replication");
  const self = await cf.pg.getByTestId("repl-self").getAttribute("data-role", { timeout: 15_000 }).catch(() => null);
  await shot(cf.pg, "m-cf-replica");
  expect("m.phone_on_replica", cf.logins[0] === 204 && primaryAttr === "local" && c2 > c1 && newDisabled === true && post.status === 409 && post.body?.error === "read_only" && second[0] === 401 && self === "replica", `login ${cf.logins}, primary ${primaryAttr}, events ${c1}->${c2}, new disabled ${newDisabled}, post ${post.status} ${JSON.stringify(post.body)}, second ${second}, self ${self}`);
  await cf.ctx.close();

  // Restart L on the same data directory.
  await L.stop();
  await L.start();
  await until("node 1 back on L", async () => (await nodesOn(DEP.local.url)).find((n) => n.node === ids.n1)?.online, 60_000);
  await lagZero(DEP.local.url);
  await digestsEqual("m.restart", [LOCAL_FILES, CF_PAGES]);
  w.resume();
  await sleep(5000);

  // Migrate while the writer runs.
  const t0 = Date.now();
  const mig = await agentctl(["migrate", "--from", DEP.local.url, "--to", R.url]);
  observe("m.migrate", mig);
  const t1 = Date.now();
  await until("a writer ack after the migrate", () => w.ackedAt.some((t) => t > t1) || w.errors.length > 0, 60_000, 200).catch(() => null);
  const around = w.ackedAt.filter((t) => t >= t0 - 5000);
  expect("m.writer_through_migrate", around.some((t) => t < t0) && around.some((t) => t > t1), `${around.length} acks from 5 s before the migrate, last error ${JSON.stringify(w.errors.at(-1) ?? null)}`);
  observe("m.write_pause_ms", w.longestGapMs(t0 - 5000));
  const handoff = (await statusOn(DEP.local.url))?.last_handoff;
  observe("m.handoff_phases", handoff?.phases?.join(","));
  await sleep(5000);
  await w.pause();
  const cfStatus = await statusOn(R.url);
  const lStatus = await statusOn(DEP.local.url);
  expect("m.roles", cfStatus?.self?.role === "primary" && cfStatus.primary?.cp === R.cp && lStatus?.self?.role === "replica", `cf ${JSON.stringify(cfStatus?.self)}, local ${JSON.stringify(lStatus?.self)}`);
  expect("m.phases", handoff?.to === R.cp && handoff.outcome === "assumed" && handoff.phases.join(",") === "fence,drain,assume" && mig.phases?.join(",") === "fence,drain,assume", `${JSON.stringify(handoff)} migrate ${mig.phases}`);
  const objStates = (await call(R.url, "/api/replication/objects")).body ?? [];
  expect("m.every_object_primary_on_replica", objStates.length >= objects.length && objStates.every((o) => o.role === "primary"), `${objStates.length} objects, roles ${[...new Set(objStates.map((o) => o.role))]}`);
  const onL = await call(DEP.local.url, "/api/sessions", { body: { client_request_id: rid(), prompt: "x", node: ids.n1, harness: "pi", model: MODEL, effort: null, repo: { provider: "node_local", node: ids.n1, name: "scratch" }, nodes: null, on_offline: null, move_after_ms: null } });
  expect("m.local_read_only", onL.status === 409 && onL.body?.error === "read_only", `${onL.status} ${JSON.stringify(onL.body)}`);
  w.resume();
  await sleep(5000);
  const nodesCf = await until("n1 and n2 linked to CF", async () => {
    const ns = await nodesOn(R.url);
    return ns.filter((n) => n.online && n.cp === R.cp).length >= 2 ? ns : null;
  }, 60_000);
  const cpsRow = sqlite(n1.db(), "SELECT url FROM cps WHERE cp = ?", [R.cp])[0]?.url;
  expect("m.nodes_relinked", nodesCf.length >= 2 && cpsRow === R.url, `${cpsRow} ${JSON.stringify(nodesCf.map((n) => [n.name, n.online, n.cp]))}`);
  await w.pause();
  await lagZero(R.url);
  await writerOnBoard("m", R.url, w, s0.session);
  const s0log = await outboxInLog("m", R.url, s0.session);
  const epoch = s0log.filter((e) => e.type === "epoch").at(-1)?.payload;
  expect("m.epoch_event", epoch?.mode === "handoff" && epoch.primary === R.cp && epoch.epoch % 16 === 2, JSON.stringify(epoch));
  await digestsEqual("m.migrated", [LOCAL_FILES, CF_PAGES, ...(celldUp ? [CELLD_PAGES] : [])]);
  observe("m.writer_acked", w.acked.size);
  observe("m.writer_retried", w.retried);
  await w.stop();
  await cancelSession(R.url, s0.session);
  cfUsed = true;

  // The session's machines keep serving on CF: a new session started from the CF page answers there.
  const cf2 = await loginOnCf(page);
  cfCtx = cf2.ctx;
  cfPage = cf2.pg;
  await cfPage.goto("/");
  await cfPage.getByTestId("new-task").waitFor({ timeout: 20_000 });
  const m2 = await pageFetch(cfPage, "/api/sessions", "POST", { client_request_id: rid(), prompt: "Reply with the word MDONE.", node: ids.n1, harness: "pi", model: MODEL, effort: null, repo: { provider: "node_local", node: ids.n1, name: "scratch" }, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null });
  if (m2.status !== 200) throw new Fail(`MDONE create on CF ${m2.status} ${JSON.stringify(m2.body)}`);
  const m2done = await untilState(R.url, m2.body.session, TERMINAL, 180_000);
  const answered = (await events(R.url, m2.body.session)).some((e) => e.type === "result" && /MDONE/i.test(e.payload.text ?? ""));
  if (!answered) throw new Inconclusive(`MDONE not answered (${m2done.state})`);
  observe("m.session_on_new_primary", "MDONE");
}

// ---------- X: a cross-node tree from the phone on Cloudflare ----------

const gitEnv = (env) => ({ PATH: process.env.PATH, HOME: env.HOME ?? dirs.home1, GIT_CONFIG_NOSYSTEM: "1", ...Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith("GIT_") || k.startsWith("ALETHIO_"))) });
/**
 * git as the root's agent. Node 1 binds a session token to its agent's processes, and trusts only
 * this e2e process besides (`--unsafe-trust-peer-pid`), so git's HTTP goes through a relay in this
 * process to the loopback server, with the agent's own credential helper and token.
 */
let gitRelay = null;
async function gitRelayBase() {
  if (gitRelay) return gitRelay;
  const srv = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const headers = Object.fromEntries(["authorization", "content-type", "content-encoding", "accept", "git-protocol"].filter((h) => req.headers[h]).map((h) => [h, req.headers[h]]));
      const r = await fetch(`${loopback}${req.url}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
      res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => ["content-type", "cache-control", "www-authenticate"].includes(k))));
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      if (!res.headersSent) res.writeHead(502).end(String(e));
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  gitRelay = `http://127.0.0.1:${srv.address().port}`;
  return gitRelay;
}
async function gitAs(env, cwd, ...args) {
  const relay = await gitRelayBase();
  // The worktree lists an empty helper (clearing inherited ones) before the node's: take the last.
  const helper = execFileSync("git", ["-C", cwd, "config", "--get-regexp", "^credential\\..*\\.helper$"], { encoding: "utf8" }).trim().split("\n").map((l) => l.replace(/^\S+\s*/, "")).filter(Boolean).at(-1);
  const cfg = ["-c", `url.${relay}/.insteadOf=${loopback}/`, ...(helper ? ["-c", `credential.${relay}.helper=${helper}`] : [])];
  const proc = spawn("git", [...cfg, "-C", cwd, ...args], { env: gitEnv(env), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  proc.stdout.on("data", (d) => (out += d));
  proc.stderr.on("data", (d) => (out += d));
  const code = await new Promise((r) => proc.on("exit", (c) => r(c)));
  return { code, out };
}

async function scenarioX() {
  const NP = `np-${randomBytes(4).toString("hex")}`;
  const NK = `nk-${randomBytes(4).toString("hex")}`;
  const taps = new Map();
  const created = await pageFetch(cfPage, "/api/sessions", "POST", { client_request_id: rid(), prompt: "Run the shell command `python3 -c 'import time; time.sleep(90)'` exactly as written, in the foreground, and wait until it exits (never in the background), then reply with the word READY.", node: ids.n1, harness: "claude-code", model: MODEL, effort: "low", repo: { provider: "remote", repo: "demo", base: "refs/heads/main" }, approval_floor: "escalation", nodes: [ids.n1, ids.n2], on_offline: null, move_after_ms: null });
  if (created.status !== 200) throw new Fail(`X root create ${created.status} ${JSON.stringify(created.body)}`);
  const rootS = created.body.session;
  ids.xRoot = rootS;
  const rp = await until("the root's agent", async () => {
    const s = await summaryOf(R.url, rootS);
    if (s && TERMINAL.has(s.state)) throw new Inconclusive(`the root ended ${s.state} before the spawn`);
    return s && ["running", "awaiting_approval"].includes(s.state) ? agentProcess(rootS, "claude-code") : null;
  }, 180_000);
  const gitToken = rp.env.ALETHIO_GIT_AUTH;
  if (!gitToken) throw new Fail("the root's agent has no ALETHIO_GIT_AUTH");
  (secrets.tokens ??= []).push(rp.token);
  writeFileSync(join(rp.worktree, "parent.txt"), `${NP}\n`);
  const brief = { goal: `Read the file parent.txt. Create the file kid.txt whose content is the text of parent.txt followed by a new line with ${NK}. Then reply KDONE.`, acceptance: [{ id: "k1", text: `kid.txt holds ${NK}`, check: { kind: "file_contains", path: "kid.txt", text: NK } }], report: "one line", roster: [] };
  const spawned = await hub(rp.token, "agents__spawn", { name: "kid", harness: "codex", model: MODEL, effort: "low", node: "n2", workspace: "fork", brief });
  if (spawned.isError) throw new Fail(`agents__spawn: ${spawned.text.slice(0, 300)}`);
  // The root's own approval cards wait until kid's work is merged, so its last turn checkpoints kid.txt.
  let sawCodex = false;
  let kidS = null;
  let kidLog = [];
  let kck = null;
  const t0 = Date.now();
  await until("kid to finish and push", async () => {
    try {
      if (docker("top", N2_NAME).includes("codex")) sawCodex = true;
    } catch {}
    kidS ??= (await sessionsOn(R.url)).find((s) => s.tree?.root === rootS && s.tree?.name === "kid")?.session;
    if (!kidS) return null;
    await tapApprovals(cfPage, R.url, [kidS], taps);
    const k = await summaryOf(R.url, kidS);
    kidLog = await events(R.url, kidS);
    kck = kidLog.filter((e) => isCheckpoint(e) && e.payload.pushed).at(-1)?.payload ?? null;
    if (k && TERMINAL.has(k.state) && !kck && Date.now() - t0 > 60_000) throw new Inconclusive(`kid ended ${k.state} with no pushed checkpoint`);
    return kck && k && TERMINAL.has(k.state);
  }, 600_000, 2000);
  const fetch1 = await gitAs(rp.env, rp.worktree, "fetch", "origin", `refs/heads/alethio/${ulidOf(kidS)}`);
  // The root commits its own parent.txt first (the fork snapshot did not touch its HEAD), then merges kid's branch.
  const asRoot = { ...rp.env, GIT_AUTHOR_NAME: "root", GIT_AUTHOR_EMAIL: "root@example.invalid", GIT_COMMITTER_NAME: "root", GIT_COMMITTER_EMAIL: "root@example.invalid" };
  const own = (await gitAs(asRoot, rp.worktree, "add", "-A")).code === 0 ? await gitAs(asRoot, rp.worktree, "commit", "-q", "-m", "parent") : { code: 1, out: "add failed" };
  const merge = await gitAs(asRoot, rp.worktree, "merge", "--no-edit", "FETCH_HEAD");
  // The root's own branch, pushed as the root: the pusher segment comes from its token.
  const pushRoot = await gitAs(asRoot, rp.worktree, "push", "origin", `HEAD:refs/heads/alethio/${ulidOf(rootS)}`);
  const remoteV = await gitAs(rp.env, rp.worktree, "remote", "-v");
  const gitOut = `${fetch1.out}\n${own.out}\n${merge.out}\n${pushRoot.out}\n${remoteV.out}`;
  writeFileSync(join(dirs.logs, "x-root-git.txt"), gitOut);
  expect("x.root_merged", fetch1.code === 0 && merge.code === 0 && pushRoot.code === 0 && existsSync(join(rp.worktree, "kid.txt")), gitOut.slice(0, 400));
  const done = await until("the tree done", async () => {
    await tapApprovals(cfPage, R.url, [rootS], taps);
    const all = (await sessionsOn(R.url)).filter((s) => s.tree?.root === rootS);
    return all.length >= 2 && all.every((s) => TERMINAL.has(s.state)) ? all : null;
  }, 300_000, 2000);
  const rootLog = await events(R.url, rootS);
  if (!rootLog.some((e) => e.type === "result" && /READY/i.test(e.payload.text ?? ""))) throw new Inconclusive("the root never answered READY");

  const kidPl = kidLog.find((e) => e.type === "placement")?.payload;
  const rootSum = done.find((s) => s.session === rootS);
  const n2Sessions = new Set(n2Rows("SELECT DISTINCT session FROM outbox").map((r) => r.session));
  const n1Sessions = new Set(sqlite(n1.db(), "SELECT DISTINCT session FROM outbox").map((r) => r.session));
  expect("x.two_machines", rootSum.node === ids.n1 && kidPl?.node === ids.n2 && kidPl.reason === "requested" && sawCodex && n2Sessions.has(kidS) && !n1Sessions.has(kidS), `root on ${rootSum.node}, kid placement ${JSON.stringify(kidPl)}, codex seen ${sawCodex}`);

  // node 1's `repo clone` goes to its enrollment URL, L, now a replica: let it catch up first.
  await lagZero(R.url);
  const refs = (await call(R.url, "/api/repos/demo/refs")).body ?? [];
  const refNames = (Array.isArray(refs) ? refs : refs.refs ?? []).map((r) => r.name ?? r.ref ?? r[0]);
  const snap = refNames.find((n) => n.startsWith(`refs/heads/alethio/snap/${ulidOf(rootS)}/`));
  const clone = join(dirs.repos, "x-clone");
  execFileSync(NODE_BIN, ["repo", "clone", "demo", clone, "--data", dirs.node1], { encoding: "utf8", env: { PATH: process.env.PATH } });
  // The clone took every ref the remote advertises (upload-pack shows all of them) into refs/remotes/origin.
  let ok = true;
  const why = [];
  try {
    git(clone, "fsck", "--full", "--strict");
    const snapRef = snap.replace("refs/heads/", "refs/remotes/origin/");
    const kidRef = `refs/remotes/origin/alethio/${ulidOf(kidS)}`;
    const kidTip = git(clone, "rev-parse", kidRef);
    if (git(clone, "show", `${snapRef}:parent.txt`).trim() !== NP) (ok = false), why.push("parent.txt at snap");
    // kid's branch carries the root's parent.txt from the snapshot, and its own kid.txt.
    const kt = git(clone, "show", `${kidRef}:kid.txt`);
    if (!kt.includes(NK)) (ok = false), why.push(`kid.txt ${kt}`);
    if (git(clone, "show", `${kidRef}:parent.txt`).trim() !== NP) (ok = false), why.push("parent.txt on kid's branch");
    observe("x.kid_read_parent", kt.includes(NP));
    if (spawnSync("git", ["-C", clone, "merge-base", "--is-ancestor", snapRef, kidRef]).status !== 0) (ok = false), why.push("snap not an ancestor");
    if (kck.pushed?.commit !== kidTip && kck.commit !== kidTip) (ok = false), why.push(`kid checkpoint ${kck.commit} vs tip ${kidTip}`);
    if (!git(clone, "show", `refs/remotes/origin/alethio/${ulidOf(rootS)}:kid.txt`).includes(NK)) (ok = false), why.push("the root's branch lacks kid.txt");
  } catch (e) {
    ok = false;
    why.push(String(e.message).slice(0, 200));
  }
  const accepted = kidLog.some((e) => e.type === "validation" && e.payload.verdict === "accept");
  expect("x.shared_code", ok && !!snap && accepted, `snap ${snap}, accept ${accepted}, ${why.join("; ")}`);
  const tokens = [rp.token, gitToken];
  const allEvents = JSON.stringify([...rootLog, ...kidLog]);
  expect("x.no_token_in_git_or_events", tokens.every((t) => !gitOut.includes(t) && !allEvents.includes(t)), "a session token appeared");
  const spend = done.reduce((n, s) => n + s.spend_nanousd, 0);
  observe("x.nanousd", spend);
  xSpend = spend;
  if (spend > CEILING.x) throw new Fail(`spend ceiling x ${spend}`);
  const approvals = [...rootLog, ...kidLog].filter((e) => e.type === "approval");
  const tapped = [...taps.values()].reduce((a, b) => a + b, 0);
  observe("x.taps", tapped);
  expect("x.approvals_from_phone", approvals.every((e) => e.actor.kind === "device" || e.actor.kind === "user") && approvals.length >= tapped, `${approvals.length} approvals, ${tapped} taps, actors ${[...new Set(approvals.map((e) => e.actor.kind))]}`);
  expect("x.logs_dense", [rootLog, kidLog].every((l) => l.every((e, i) => e.seq === i + 1)) && rootLog.some((e) => e.type === "mcp_call" && JSON.stringify(e.payload).includes("agents__spawn")));
  await cfPage.goto(`/trees/${ulidOf(rootS)}`);
  await cfPage.locator("[data-testid=tree-agent]").nth(1).waitFor({ timeout: 15_000 });
  // The tree and the session list (which names each agent's machine) load separately.
  await cfPage.locator('[data-testid=tree-agent][data-node]:not([data-node=""])').nth(1).waitFor({ timeout: 15_000 }).catch(() => {});
  const agents = await cfPage.locator("[data-testid=tree-agent]").evaluateAll((els) => els.map((e) => `${e.dataset.name}:${e.dataset.node}`));
  await shot(cfPage, "x-tree");
  await cfPage.goto(`/s/${ulidOf(kidS)}`);
  const blockNode = await cfPage.locator("[data-testid=block-placement]").first().getAttribute("data-node", { timeout: 15_000 }).catch(() => null);
  await shot(cfPage, "x-kid");
  expect("p.tree_machines", agents.some((a) => a.startsWith("root:") && (a.endsWith(ids.n1) || a.endsWith(":n1"))) && agents.some((a) => a.startsWith("kid:") && (a.endsWith(ids.n2) || a.endsWith(":n2"))) && (blockNode === ids.n2 || blockNode === "n2"), `${agents} block ${blockNode}`);
  await lagZero(R.url);
  const lrefs = (await call(DEP.local.url, "/api/repos/demo/refs")).body;
  expect("x.local_refs_equal", JSON.stringify(lrefs) === JSON.stringify(refs), "L's demo refs differ from CF's");
}

// ---------- H: planned hand-off from the phone, Cloudflare to local ----------

async function scenarioH() {
  const s1 = await holder(R.url, cfPage, "H");
  ids.s1 = s1.session;
  const w = s1.writer.start();
  await sleep(20_000);
  if (!w.acked.size) throw new Fail(`writer acked nothing on CF: ${JSON.stringify(w.errors.slice(0, 3))}`);
  const posts = [];
  const onReq = (r) => r.method() === "POST" && r.url().includes("/api/replication/") && posts.push(r.url());
  cfPage.on("request", onReq);
  await cfPage.goto("/replication");
  await cfPage.locator("[data-testid=repl-handoff][data-to=local]").click({ timeout: 20_000 });
  await sleep(1000);
  const beforeConfirm = posts.length;
  await shot(cfPage, "h-confirm");
  const t0 = Date.now();
  await cfPage.getByTestId("repl-confirm").click({ timeout: 10_000 });
  cfPage.off("request", onReq);
  expect("h.two_taps", beforeConfirm === 0 && posts.length >= 1, `${beforeConfirm} requests before confirm, ${posts.length} after`);
  await until("L primary", async () => (await statusOn(DEP.local.url))?.self?.role === "primary" && (await statusOn(R.url))?.self?.role === "replica", 180_000, 500).catch(async (e) => {
    await dumpRepl("h");
    throw e;
  });
  // The pause ends at the first ack after the hand-off; until then it is still open and no gap between acks shows it.
  const t1 = Date.now();
  await until("a writer ack after the hand-off", () => w.ackedAt.some((t) => t > t1) || w.errors.length > 0, 60_000, 200).catch(() => null);
  observe("h.write_pause_ms", w.longestGapMs(t0 - 10_000));
  const hh = (await statusOn(R.url))?.last_handoff;
  observe("h.handoff", { handoff_ms: hh ? Date.parse(hh.ended_at) - Date.parse(hh.started_at) : null, ...hh });
  expect("h.phases", hh?.to === "local" && hh.outcome === "assumed" && hh.phases.join(",") === "fence,drain,assume", JSON.stringify(hh));
  await sleep(5000);
  await w.pause();
  const ls = await statusOn(DEP.local.url);
  expect("h.old_primary_sync", ls.deployments.some((d) => d.cp.cp === R.cp && d.cp.sync), JSON.stringify(ls.deployments.map((d) => d.cp)));
  await lagZero(DEP.local.url);
  await writerOnBoard("h", DEP.local.url, w, s1.session);
  const log = await outboxInLog("h", DEP.local.url, s1.session);
  const ep = log.filter((e) => e.type === "epoch").at(-1)?.payload;
  expect("h.epoch_event", ep?.mode === "handoff" && ep.primary === "local" && ep.epoch % 16 === 1, JSON.stringify(ep));
  await until("n2 back on L", async () => (await nodesOn(DEP.local.url)).find((n) => n.node === ids.n2)?.online, 90_000);
  const cps2 = await until("n2's local row at its bridge URL", () => {
    const rows = n2Rows("SELECT cp, url FROM cps");
    return rows.some((r) => r.cp === "local" && r.url === DEP.local.lan) ? rows : null;
  }, 30_000).catch(() => n2Rows("SELECT cp, url, source, last_ok_at FROM cps"));
  expect("h.n2_bridge", cps2.some((r) => r.cp === "local" && r.url === DEP.local.lan), JSON.stringify(cps2));
  // n2's return rewrites every session row it reports on: compare once those writes are on CF.
  await lagZero(DEP.local.url);
  await digestsEqual("h", [LOCAL_FILES, CF_PAGES]);
  await w.stop();
  await cancelSession(DEP.local.url, s1.session);
  for (const [label, node, harness] of [["n1", ids.n1, "pi"], ["n2", ids.n2, "codex"]]) {
    const r = await pageFetch(page, "/api/sessions", "POST", { client_request_id: rid(), prompt: "Reply with the word HDONE.", node, harness, model: MODEL, effort: harness === "codex" ? "low" : null, repo: harness === "codex" ? { provider: "remote", repo: "demo", base: "refs/heads/main" } : { provider: "node_local", node, name: "scratch" }, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null });
    if (r.status !== 200) throw new Fail(`HDONE ${label} ${r.status} ${JSON.stringify(r.body)}`);
    const s = await untilState(DEP.local.url, r.body.session, TERMINAL, 180_000);
    const said = (await events(DEP.local.url, r.body.session)).some((e) => e.type === "result" && /HDONE/i.test(e.payload.text ?? ""));
    if (!said) throw new Inconclusive(`HDONE on ${label}: ${s.state}`);
    if (label === "n2") expect("h.n2_session_on_l", n2Rows("SELECT 1 FROM outbox WHERE session = ?", [r.body.session]).length > 0);
  }
}

// ---------- F: force-promote with L gated and paused ----------

async function scenarioF() {
  const s3 = await holder(DEP.local.url, page, "F");
  ids.s3 = s3.session;
  const w = s3.writer.start();
  const tf = await hub(s3.proc.token, "board__add", { task: "t-f", title: "t-f", files: [] });
  if (tf.isError) throw new Fail(`board__add t-f: ${tf.text}`);
  await sleep(3000);
  await lagZero(DEP.local.url);
  const t0 = Date.now();
  await gate(false);
  await sleep(3000);
  process.kill(L.pid, "SIGSTOP");
  const stopped = Date.now();
  const cfReplication = async () => {
    await cfPage.goto("/replication");
    return cfPage.locator("[data-testid=repl-force][data-enabled=true]").waitFor({ timeout: 5000 }).then(() => true).catch(() => false);
  };
  await until("CF offers force", cfReplication, 60_000, 1000);
  await shot(cfPage, "f-force-offered");
  const lag = (await statusOn(R.url)).force.lag_entries;
  const forced = await agentctl(["promote", "--to", R.cp, "--cp", R.url, "--force", "--acknowledge-lag", String(lag)]);
  observe("f.force", forced);

  const claimP = hub(s3.proc.token, "board__claim", { task: "t-f" }).then((r) => ({ ...r, at: Date.now() }));
  const dismissP = pageFetch(page, `/api/work-items/${ids.workItems?.[0]}/dismiss`, "POST", {}).catch((e) => ({ status: 0, body: String(e) }));
  await sleep(2000);
  process.kill(L.pid, "SIGCONT");
  const acks = { registry: null, repo: null, a2a: null };
  const fName = `f-${randomBytes(3).toString("hex")}`;
  await sleep(1000);
  acks.registry = await pageFetch(page, `/api/registry/items/skill/${fName}`, "PUT", { kind: "skill", name: fName, description: "f", body: "f" });
  acks.repo = await pageFetch(page, "/api/repos/f-repo", "PUT", { trunk: "main" });
  acks.a2a = await pageFetch(page, "/api/a2a/endpoints/reverser/tokens", "POST", {});
  if (acks.a2a.body?.token) secrets.a2a = acks.a2a.body.token;
  await sleep(5000);
  const ackedWhileGated = [...w.acked.values()].filter((a) => a.at >= t0).length;
  observe("f.acked_while_gated", ackedWhileGated);
  observe("f.local_acks", { registry: acks.registry.status, repo: acks.repo.status, a2a: acks.a2a.status });
  await gate(true);
  const claim = await claimP;
  const dismiss = await dismissP;
  observe("f.claim_reply", claim.text.slice(0, 120));
  await until("L deposed and following CF", async () => (await statusOn(DEP.local.url))?.self?.role === "replica", 120_000, 1000);
  const quarantine = [];
  for (const cls of ["UserDO", "RegistryDO", "SessionDO", "SwarmDO", "TaskBoardDO", "TopicDO", "RepoDO"]) {
    const dir = join(dirs["cp-local"], `control-plane-${cls}`);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".sqlite") && x !== "metadata.sqlite")) {
      try {
        const db = new DatabaseSync(join(dir, f), { readOnly: true });
        for (const r of db.prepare("SELECT entry, resent_at, outcome FROM repl_quarantine").all()) quarantine.push({ cls, ...r, cmd: JSON.parse(r.entry).cmds?.[0] ?? null });
        db.close();
      } catch {}
    }
  }
  await until("every parked command re-sent", async () => {
    const pending = [];
    for (const cls of ["UserDO", "RegistryDO", "SessionDO", "SwarmDO", "TaskBoardDO", "TopicDO", "RepoDO"]) {
      const dir = join(dirs["cp-local"], `control-plane-${cls}`);
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".sqlite") && x !== "metadata.sqlite")) {
        try {
          const db = new DatabaseSync(join(dir, f), { readOnly: true });
          pending.push(...db.prepare("SELECT 1 FROM repl_quarantine WHERE outcome IS NULL").all());
          db.close();
        } catch {}
      }
    }
    return pending.length === 0;
  }, 90_000, 2000);
  const final = [];
  for (const q of quarantine) final.push(q);
  const reread = [];
  for (const cls of ["UserDO", "RegistryDO", "SessionDO", "SwarmDO", "TaskBoardDO", "TopicDO", "RepoDO"]) {
    const dir = join(dirs["cp-local"], `control-plane-${cls}`);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".sqlite") && x !== "metadata.sqlite")) {
      try {
        const db = new DatabaseSync(join(dir, f), { readOnly: true });
        for (const r of db.prepare("SELECT entry, resent_at, outcome FROM repl_quarantine").all()) reread.push({ cls, ...r, cmd: JSON.parse(r.entry).cmds?.[0] ?? null });
        db.close();
      } catch {}
    }
  }
  writeFileSync(join(dirs.logs, "f-quarantine.json"), JSON.stringify(reread, null, 1));
  const withCmd = reread.filter((q) => q.cmd);
  const resent = withCmd.filter((q) => q.outcome !== "unacked");
  const count = (o) => resent.filter((q) => q.outcome === o).length;
  observe("f.parked", reread.length);
  observe("f.resent_applied", count("applied"));
  observe("f.resent_already_present", count("already_present"));
  observe("f.not_resendable", count("not_resendable"));
  const nr = resent.filter((q) => q.outcome === "not_resendable");
  expect("f.park_and_resend", resent.length > 0 && resent.every((q) => q.resent_at && ["applied", "already_present", "not_resendable"].includes(q.outcome)) && nr.length === 1 && nr[0].cmd.method === "mintA2aToken" && withCmd.filter((q) => q.outcome === "unacked").every((q) => !q.resent_at), JSON.stringify(withCmd.map((q) => `${q.cls}.${q.cmd.method}:${q.outcome}`)).slice(0, 600));
  const parkedWrites = resent.filter((q) => q.cls === "TaskBoardDO" || q.cls === "SwarmDO").length;
  expect("f.parked_covers_acks", parkedWrites >= 1 && resent.some((q) => q.cmd.method === "put") && resent.some((q) => q.cmd.method === "createRepo" || q.cmd.method === "registerObject"), `${parkedWrites} board/swarm entries parked`);
  const cs = await statusOn(R.url);
  expect("f.cf_primary", cs.self.role === "primary" && cs.epoch % 16 === 2, JSON.stringify(cs.self) + cs.epoch);
  await cfPage.goto("/replication");
  await cfPage.locator("[data-testid=repl-reissue]").first().waitFor({ timeout: 15_000 }).catch(() => {});
  const reissue = await cfPage.locator("[data-testid=repl-reissue]").evaluateAll((els) => els.map((e) => e.dataset.method)).catch(() => []);
  await shot(cfPage, "f-reissue");
  expect("p.reissue_listed", reissue.includes("mintA2aToken"), JSON.stringify(reissue));
  await until("n1 linked to CF", async () => (await nodesOn(R.url)).find((n) => n.node === ids.n1 && n.online && n.cp === R.cp), 90_000);
  await sleep(5000);
  await w.pause();
  await lagZero(R.url);
  await writerOnBoard("f", R.url, w, s3.session);
  const tasks = await boardTasks(R.url, s3.session);
  const tfTask = tasks.filter((t) => t.id === "t-f");
  const claimOk = /claim t-f: ok/.test(claim.text);
  observe("f.claim_outcome", claimOk ? "ok" : claim.text.slice(0, 120));
  expect("f.claim_once", tfTask.length === 1 && (!claimOk || tfTask[0].claimed_by !== null), `an ok claim must be on CF: ${JSON.stringify(tfTask)} claim ${claim.text.slice(0, 80)}`);
  const parkedClaims = withCmd.filter((q) => (q.cls === "TaskBoardDO" && q.cmd.method === "write" && q.cmd.args?.w?.op === "claim") || (q.cls === "SwarmDO" && q.cmd.method === "coord" && q.cmd.args?.tool === "board__claim"));
  observe("f.parked_claims", parkedClaims.length);
  expect("f.claims_never_parked_acked", parkedClaims.every((q) => q.outcome === "unacked" && !q.resent_at), JSON.stringify(parkedClaims.map((q) => `${q.cls}:${q.outcome}`)));
  const reg = (await call(R.url, "/api/registry")).body?.items ?? [];
  const repos = ((await call(R.url, "/api/repos")).body ?? []).map((r) => r.repo);
  expect("f.no_loss", (acks.registry.status !== 200 || reg.filter((i) => i.name === fName).length === 1) && (acks.repo.status !== 200 || repos.filter((r) => r === "f-repo").length === 1), `registry ${acks.registry.status} ${reg.filter((i) => i.name === fName).length}, repo ${acks.repo.status} ${repos}`);
  if (dismiss.status !== 200) await pageFetch(cfPage, `/api/work-items/${ids.workItems?.[0]}/dismiss`, "POST", {});
  const wi = ((await call(R.url, "/api/work-items")).body ?? []).filter((x) => x.id === ids.workItems?.[0]);
  expect("f.dismissed_once", wi.length === 1 && wi[0].state === "dismissed", `${dismiss.status} ${JSON.stringify(wi)}`);
  const log = await outboxInLog("f", R.url, s3.session);
  const ep = log.filter((e) => e.type === "epoch").at(-1)?.payload;
  expect("f.epoch_event", ep?.mode === "force" && ep.forced_from?.cp === "local" && ep.epoch % 16 === 2, JSON.stringify(ep));
  const reordered = log.filter((e) => e.node_seq != null).reduce((n, e, i, a) => n + (i && a[i - 1].node_seq > e.node_seq ? 1 : 0), 0);
  observe("f.reordered", reordered);
  const leak = JSON.stringify(reread).includes(secrets.a2a ?? "\u0000none");
  expect("f.no_secret_in_quarantine", !leak);
  await digestsEqual("f", [LOCAL_FILES, CF_PAGES]);
  await w.stop();
  await cancelSession(R.url, s3.session);
  await cfPage.goto(`/s/${ulidOf(s3.session)}`);
  const mode = await cfPage.locator("[data-testid=block-epoch]").last().getAttribute("data-mode", { timeout: 15_000 }).catch(() => null);
  await shot(cfPage, "f-s3-epoch");
  expect("p.epoch_block_force", mode === "force", `${mode}`);
  const fd = await pageFetch(cfPage, "/api/sessions", "POST", { client_request_id: rid(), prompt: "Reply with the word FDONE.", node: ids.n1, harness: "pi", model: MODEL, effort: null, repo: { provider: "node_local", node: ids.n1, name: "scratch" }, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null });
  if (fd.status !== 200) throw new Fail(`FDONE ${fd.status} ${JSON.stringify(fd.body)}`);
  const fs = await untilState(R.url, fd.body.session, TERMINAL, 180_000);
  if (!(await events(R.url, fd.body.session)).some((e) => e.type === "result" && /FDONE/i.test(e.payload.text ?? ""))) throw new Inconclusive(`FDONE: ${fs.state}`);
  void stopped;
  void final;
}

// ---------- P: the phone, at the end, against the primary ----------

async function scenarioP() {
  const pg = cfUsed ? cfPage : page;
  const base = cfUsed ? R.url : DEP.local.url;
  const online = async () => {
    await pg.goto("/machines");
    await pg.locator("[data-testid=machine]").nth(1).waitFor({ timeout: 15_000 });
    const rows = await machines(pg);
    return rows.filter((r) => r.online === "true").length >= 2 ? rows : null;
  };
  const rows = await until("both machines online after F's force", online, 90_000, 2000).catch(() => machines(pg));
  expect("p.machines", rows.filter((r) => r.online === "true").length >= 2, JSON.stringify(rows));
  await shot(pg, "p-machines");
  await pg.goto("/replication");
  const self = await pg.getByTestId("repl-self").getAttribute("data-role", { timeout: 15_000 }).catch(() => null);
  const deps = await pg.locator("[data-testid=repl-deployment]").evaluateAll((els) => els.map((e) => `${e.dataset.cp}:${e.dataset.lag}:${e.dataset.sync}`)).catch(() => []);
  await shot(pg, "p-replication");
  expect("p.replication", self === "primary" && (!cfUsed || deps.some((d) => d.startsWith("local:"))), `${self} ${deps}`);
  await pg.goto("/inbox");
  const items = await pg.locator("[data-testid=work-item]").first().waitFor({ timeout: 15_000 }).then(() => pg.locator("[data-testid=work-item]").count()).catch(() => 0);
  await shot(pg, "p-inbox");
  expect("p.inbox", items >= 1 || !ONLY.has("g"), `${items}`);
  void base;
}

// ---------- Z: secret scan and cleanup ----------

async function dumpEvents(label, base) {
  const out = [];
  for (const s of await sessionsOn(base).catch(() => [])) out.push(...(await events(base, s.session).catch(() => [])));
  writeFileSync(join(dirs.logs, `events-${label}.json`), JSON.stringify(out));
  return out.length;
}

async function scanSecrets() {
  const literals = [SENTINEL, REPL_SECRET, SEAL_KEY, secrets.source, secrets.a2a, ...(secrets.tickets ?? []), ...(secrets.tokens ?? [])].filter(Boolean);
  // Everything in the run dir but node 1's own secret store (node.sqlite holds the provider key by design).
  const paths = readdirSync(RUN).filter((d) => d !== "node1").map((d) => join(RUN, d));
  paths.push(...readdirSync(dirs.node1).filter((f) => !f.startsWith("node.sqlite")).map((f) => join(dirs.node1, f)));
  const r = spawnSync(join(root, "scripts/secret-scan.sh"), [...literals.flatMap((l) => ["--literal", l]), ...paths], { encoding: "utf8" });
  const text = `${r.stdout}${r.stderr}`.trim();
  expect("z.secret_scan", r.status === 0 && text.split("\n").at(-1).startsWith("OK") && !text.includes("No such file"), text.split("\n").slice(-5).join(" | "));
}

async function scenarioZ(cfUsed) {
  observe("z.events_local", await dumpEvents("local", DEP.local.url).catch(() => 0));
  if (cfUsed) {
    observe(`z.events_${R.cp}`, await dumpEvents(R.cp, R.url).catch(() => 0));
    await dumpCfLogs().catch((e) => observe("z.cf_logs", `FAIL ${e.message}`));
  }
  writeFileSync(join(dirs.logs, "L.log"), logs.L.join("\n"));
  if (L2) writeFileSync(join(dirs.logs, "L2.log"), logs.L2.join("\n"));
  if (celldUp) {
    const r = spawnSync("docker", ["logs", CELLD.name], { encoding: "utf8" });
    writeFileSync(join(dirs.logs, "celld.log"), `${r.stdout ?? ""}${r.stderr ?? ""}`);
  }
  writeFileSync(join(dirs.logs, "n1.log"), logs.n1.map((l) => l.line).join("\n"));
  writeFileSync(join(dirs.logs, "relay.log"), logs.relay.join("\n"));
  writeFileSync(join(dirs.logs, "forward.log"), logs.fwd.join("\n"));
  {
    const r = spawnSync("docker", ["logs", N2_NAME], { encoding: "utf8" });
    writeFileSync(join(dirs.logs, "n2.log"), `${r.stdout ?? ""}${r.stderr ?? ""}`);
  }
  await scanSecrets();
}

/** CF's repl_log entries of every object, pulled with the replication secret, into logs/ for the scan. */
/**
 * CF's repl_log entries of every object, read with the replication secret, into logs/ for the scan;
 * and the rows they wrote there, estimated as one log row plus one row per change.
 */
async function dumpCfLogs() {
  const list = await replSecretCall(R.url, "/repl/UserDO/user%3Adefault/objects");
  const { set } = (await replSecretCall(R.url, "/repl/_/hello", { probe: [] })).body ?? {};
  const out = [];
  let rows = 0;
  for (const o of list.body ?? []) {
    const entries = [];
    let schema = 0;
    for (let after = { seq: 0, epoch: 0, sha: "0".repeat(64) }, i = 0; i < 200; i++) {
      const r = await replSecretCall(R.url, `/repl/${o.class}/${encodeURIComponent(o.name)}/pull`, { set, from: "e2e", schema, seen: 0, after, max_bytes: 4 << 20 });
      if (r.body?.reason === "schema_mismatch" && r.body.schema !== schema) {
        schema = r.body.schema;
        i--;
        continue;
      }
      const page = r.body?.entries ?? [];
      entries.push(...page);
      if (!page.length) break;
      after = { seq: page.at(-1).seq, epoch: page.at(-1).epoch, sha: page.at(-1).sha };
    }
    rows += entries.reduce((n, e) => n + 1 + (Array.isArray(e.changes) ? e.changes.length : 0), 0);
    out.push({ name: o.name, entries });
  }
  writeFileSync(join(dirs.logs, `${R.cp}-repl-log.json`), JSON.stringify(out));
  observe("z.cf_logs_pulled", `${out.length} objects, ${out.reduce((n, o) => n + o.entries.length, 0)} entries`);
  cfRowsEstimate = rows;
}

let cfRowsEstimate = null;
/** Each scenario attempt's start and end, for the rows each wrote on Cloudflare. */
const scenarioWindows = [];
/** z.cf_row_budget: the rows alethio-dev wrote from setup to the wipe, measured, against the budget. */
async function cfRowBudget() {
  const until = new Date().toISOString();
  const m = await measureCfRows({ script: CF_NAME, since: cfWindow.since, until, lastWrite: cfWindow.wiped, settleMs: 3_600_000 });
  const retried = scenarioWindows.filter((w) => w.name.includes("#")).length;
  const budget = CF_ROW_BUDGET + retried * CF_ROWS_PER_RETRY;
  const ratio = cfRowsEstimate ? ` (${(m.rows / cfRowsEstimate).toFixed(1)}x)` : "";
  observe("cf_rows_written", `${m.rows} measured (GraphQL durableObjectsPeriodicGroups, ${CF_NAME}, ${cfWindow.since}..${until}, ${m.settled ? `settled after ${m.waited_s} s` : `still incomplete after ${m.waited_s} s of analytics delay`}); estimated ${cfRowsEstimate ?? "n/a"} from the log CF holds${ratio}; budget ${budget} (${CF_ROW_BUDGET} + ${retried} retries x ${CF_ROWS_PER_RETRY})`);
  observe("cf_rows_polls", `wipe at ${cfWindow.wiped}; ${(m.changes ?? []).map(([t, rows, last]) => `${t}s ${rows} to ${last?.slice(11, 16) ?? "none"}`).join(", ")}`);
  const by = byWindow(m.minutes ?? {}, scenarioWindows.filter((w) => w.until));
  observe("cf_rows_by_scenario", Object.entries(by).map(([k, v]) => `${k}=${v}`).join(" ") || "none");
  const why = m.rows > budget ? `${m.rows} measured > ${budget}` : `analytics reported ${m.rows} rows and had not settled after ${m.waited_s} s, the wait's bound`;
  expect("z.cf_row_budget", budgetVerdict(m, budget) === "ok", why);
}

async function cleanup(cfUsed) {
  if (opt.keep) {
    observe("z.kept", `${N2_NAME}, ${N2_IMAGE}, Cloudflare data`);
    return;
  }
  if (!cfDeployed) return;
  const r = await cleanupCf({
    name: CF_NAME,
    wipeUntil: cfLeft.wipeUntil,
    isQuota: (e) => e instanceof Quota,
    wipe: async () => {
      cfWindow.wiped = new Date().toISOString();
      return (await agentctlCf(["wipe", "--cp", CF_URL], `${REPL_SECRET}\n`)).wiped;
    },
    redeploy: () => agentctl(["deploy", "cloudflare", "--name", CF_NAME, "--cp-id", "cf", "--cp-index", "2", "--repl-secret-stdin", "--seal-key-stdin"], `${REPL_SECRET}\n${SEAL_KEY}\n`),
    wipeStatus: async () => (await replSecretCall(CF_URL, "/admin/wipe")).status,
  });
  if (r.data === "deleted") observe("z.cf_objects_wiped", r.wiped);
  if (r.disabled !== null) expect("z.cf_wipe_disabled", r.disabled === 404, `${r.disabled}`);
  if (r.closed_after_ms !== null) observe("z.cf_wipe_closed_after_ms", r.closed_after_ms);
  failures.push(...r.failures);
  temporary.find((t) => t[0] === "cloudflare-data")?.push(r.data);
  cfLeft.kept = r.kept;
  void cfUsed;
}

/** The KEPT line's words for alethio-dev: deployed or not by this run, and whether its wipe binding is still open. */
function keptCf() {
  if (!cfLeft.deployed) return `${CF_NAME} (not deployed by this run)`;
  if (opt.keep) return `${CF_NAME} (--keep: data and the wipe binding ALETHIO_WIPE_UNTIL=${cfLeft.wipeUntil} kept)`;
  return cfLeft.kept ?? `${CF_NAME} (wipe binding ALETHIO_WIPE_UNTIL=${cfLeft.wipeUntil} still open: cleanup did not reach it)`;
}

async function stopAll() {
  await browser?.close().catch(() => {});
  await n1?.stop().catch(() => {});
  await L?.stop().catch(() => {});
  await L2?.stop().catch(() => {});
  for (const h of [relay, relay2, fwd]) h?.proc.kill();
  if (opt.keep) return;
  const created = docker("ps", "-a", "--format", "{{.Names}}").split("\n").filter((n) => n === N2_NAME || n === CELLD.name || /^alethio-[0-9a-z]{26}$/i.test(n));
  for (const c of created) {
    spawnSync("docker", ["rm", "-f", c]);
    if (c !== N2_NAME && c !== CELLD.name) temporary.push(["container", c, "deleted"]);
  }
  temporary.find((t) => t[1] === CELLD.name)?.push("deleted");
  temporary.find((t) => t[1] === N2_NAME)?.push("deleted");
  spawnSync("docker", ["rmi", "-f", N2_IMAGE]);
  temporary.find((t) => t[1] === N2_IMAGE)?.push("deleted");
  spawnSync("docker", ["builder", "prune", "-af"]);
}

// ---------- main ----------

async function main() {
  await setup();
  const runScenario = async (name, f, modelDriven) => {
    for (let attempt = 1; ; attempt++) {
      const w = { name: attempt === 1 ? name : `${name}#${attempt}`, since: new Date().toISOString(), until: null };
      scenarioWindows.push(w);
      try {
        const v = await f().finally(() => (w.until = new Date().toISOString()));
        observe(`${name}.tries`, attempt);
        return v ?? true;
      } catch (e) {
        if (e instanceof Quota) throw e;
        if (e instanceof Inconclusive && modelDriven && attempt === 1 && retries < 2) {
          retries++;
          observe(`${name}.inconclusive`, e.message);
          continue;
        }
        observe(`${name}.tries`, attempt);
        observe(`${name}.error`, String(e.stack ?? e).split("\n").slice(0, 3).join(" | ").slice(0, 600));
        if (e instanceof Inconclusive) inconclusive.push(`${name}: ${e.message}`);
        else failures.push(`${name}: ${e.stack?.split("\n").slice(0, 3).join(" ") ?? e}`);
        return null;
      }
    }
  };
  let retries = 0;
  if (ONLY.has("k")) await runScenario("k", scenarioK, false);
  if (ONLY.has("n")) await runScenario("n", scenarioN, true);
  if (ONLY.has("w")) await runScenario("w", scenarioW, true);
  if (ONLY.has("g")) await runScenario("g", scenarioG, false);
  const m = ONLY.has("m") ? await runScenario("m", scenarioM, true) : null;
  if (ONLY.has("x") && m) await runScenario("x", scenarioX, true);
  if (ONLY.has("h") && m) await runScenario("h", scenarioH, true);
  if (ONLY.has("f") && m) await runScenario("f", scenarioF, true);
  if (ONLY.has("p")) await runScenario("p", scenarioP, false);
}

/** Every session's spend, by session id over each deployment that answers (the highest report wins). */
async function runSpend() {
  const spend = new Map();
  for (const base of [DEP.local.url, R.url]) {
    const list = await sessionsOn(base).catch(() => []);
    for (const s of Array.isArray(list) ? list : []) spend.set(s.session, Math.max(spend.get(s.session) ?? 0, s.spend_nanousd));
  }
  return [...spend.values()].reduce((a, b) => a + b, 0);
}

let cfUsed = false;
let total = 0;
let xSpend = 0;
try {
  await main();
} catch (e) {
  if (e instanceof Quota) inconclusive.push(`quota ${e.message}`);
  else failures.push(`harness: ${e.stack ?? e}`);
} finally {
  total = await runSpend().catch(() => 0);
  await scenarioZ(cfUsed).catch((e) => failures.push(`z: ${e.message}`));
  // Every peer of the set stops before Cloudflare is wiped: a replica, Celld or a node still talking
  // to alethio-dev re-creates the objects it touches, and no later wipe sees them.
  await stopAll().catch((e) => failures.push(`stop: ${e.message}`));
  await cleanup(cfUsed);
  if (!SKIP_CF && cfWindow.since) await cfRowBudget().catch((e) => failures.push(`z.cf_row_budget: ${e.message}`));
  for (const t of temporary) console.log(`TEMPORARY ${t[0]} ${t[1]} ${t[2] ?? (opt.keep ? "kept: --keep" : "kept: cleanup did not reach it")}`);
  console.log(`KEPT ${keptCf()}, m0-2-portability, ${IMAGES.map((i) => i.ref.split("@")[0]).join(", ")}`);
}
if (SKIP_CF) {
  for (const leg of CF_LEGS) console.log(`INCONCLUSIVE quota ${leg}: not run (--skip-cf; the Durable Objects free-tier daily row limit)`);
  console.log("RUN LATER (after 00:00 UTC, when the Durable Objects free tier resets): scripts/e2e-m4.sh   # every scenario, l2 replaced by alethio-dev");
  console.log("RUN LATER (Cloudflare legs alone): scripts/e2e-m4.sh --only m,x,h,f,p");
}
observe("total_nanousd", total);
expect("total_nanousd_covers_x", total >= xSpend, `${total} < x ${xSpend}`);
if (total > RUN_CEILING) failures.push(`spend ceiling: ${total}`);
if (inconclusive.some((x) => x.startsWith("quota"))) console.log(`VERDICT: INCONCLUSIVE ${inconclusive.find((x) => x.startsWith("quota"))}`);
else if (failures.length) console.log(`VERDICT: FAIL ${failures.join("; ")}`);
else if (inconclusive.length) console.log(`VERDICT: INCONCLUSIVE ${inconclusive.join("; ")}`);
else if (SKIP_CF) console.log(`VERDICT: INCONCLUSIVE quota: ${CF_LEGS.length} Cloudflare legs not run (--skip-cf); LOCAL PASS: every other check held, with l2 in Cloudflare's place${blocked.length ? ` (BLOCKED: ${blocked.join(", ")})` : ""}`);
else console.log(`VERDICT: PASS every M4 acceptance check held${blocked.length ? ` (BLOCKED: ${blocked.join(", ")})` : ""}`);
// 2: everything that ran passed, but the Cloudflare legs were skipped.
process.exit(failures.length || inconclusive.length ? 1 : SKIP_CF ? 2 : 0);
