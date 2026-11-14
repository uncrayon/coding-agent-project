// The hermetic leg's stack (docs/M5.2-PLAN.md §6 "Hermetic leg"): the control plane on workerd, a node
// built with `test-fake-upstream` whose gateway profile points at fake-anthropic.mjs and whose OpenAI
// base is fake-openai.mjs, the canaries in a fake HOME, and the spend guards. The real user's files
// and keys are never touched: HOME is under the run dir and every credential is a made-up value.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { plantCanaries } from "./canaries.mjs";
import { startFakeAnthropic } from "./fake-anthropic.mjs";
import { createOauthHalf } from "./fake-openai-oauth.mjs";
import { startFakeOpenai } from "./fake-openai.mjs";
import { ControlPlane, root, sleep } from "./lib.mjs";
import { OutboundObserver, processTree } from "./m52-guards.mjs";

/** The keyed providers' Responses bases on the fake OpenAI: not the plan route, so no bearer or shaping rules apply. */
const KEYED_PREFIX = /^\/(deepseek|openrouter)$/;

/**
 * The run's caps and B's and Q's short pauses (§1.7 `--plan-data`): the node takes `caps` and the top-level `*_s`
 * timings only. The caps are high so no scenario runs into another's calls; Q's cap steps restart with `Q_CAPS`.
 */
export const PLAN_DATA = Object.freeze({
  caps: { max_calls_per_turn: 100, max_inflight_per_session: 2, max_calls_per_hour_node: 1000 },
  after_turn_grace_s: 1,
  sign_in_timeout_s: 20,
  refresh_wait_s: 10,
  refresh_when_left_s: 120,
  unavailable_recheck_s: 2,
  unavailable_recheck_max_s: 4,
  unknown_retry_after_s: 3,
  pause_after_usage_limit_s: 4,
});

/** Q's caps (§6 Q): a fourth call in a turn and a sixth in the node's hour fail. */
export const Q_CAPS = Object.freeze({ max_calls_per_turn: 3, max_calls_per_hour_node: 5 });

/** `lines` of `ports` free on loopback, or the first one that is not. */
export async function portsFree(base, count) {
  for (let p = base; p < base + count; p++) {
    const free = await new Promise((ok) => {
      const s = createServer().once("error", () => ok(false)).listen(p, "127.0.0.1", () => s.close(() => ok(true)));
    });
    if (!free) return p;
  }
  return null;
}

/** The node's env: the M0-3 allowlist, HOME in the run, and the test switch that points OpenAI at the fake. */
export function nodeEnvFor({ home, openaiUrl, codexHome = null }) {
  const keep = ["PATH", "LANG"];
  const env = Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  return { ...env, LANG: env.LANG ?? "C.UTF-8", HOME: home, ALETHIO_TEST_OPENAI: openaiUrl, ...(codexHome ? { CODEX_HOME: codexHome } : {}) };
}

/** The bundled gateway profile with both providers' bases moved to the fakes. */
export function fakeGatewayProfile(rootDir, anthropicUrl, openaiUrl) {
  const profile = JSON.parse(readFileSync(join(rootDir, "apps/node/data/gateway-profile.json"), "utf8"));
  for (const p of profile.providers) p.base = { anthropic_messages: `${anthropicUrl}/${p.id}`, openai_responses: `${openaiUrl}/${p.id}/v1` };
  return profile;
}

/** Plan-data file text: the generated overlay. */
export const planDataText = (overlay = PLAN_DATA) => `${JSON.stringify(overlay, null, 2)}\n`;

/** Control-plane SQLite readers, by `node:sqlite`, read-only. */
export function cpRows(cpDir, doName, sql, params = []) {
  const dir = join(cpDir, `control-plane-${doName}`);
  const rows = [];
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite");
  } catch {
    return rows;
  }
  for (const f of files) {
    let db;
    try {
      db = new DatabaseSync(join(dir, f), { readOnly: true });
      rows.push(...db.prepare(sql).all(...params));
    } catch {
    } finally {
      db?.close();
    }
  }
  return rows;
}

/** The node's capabilities as `NodeDO` stored them from its hello or last `capabilities` frame. */
export function nodeCapabilities(cpDir, node = null) {
  const sql = "SELECT value FROM meta WHERE key = 'capabilities' AND (?1 IS NULL OR (SELECT value FROM meta WHERE key = 'node') IN (?1, json_quote(?1)))";
  const row = cpRows(cpDir, "NodeDO", sql, [node])[0];
  return row ? JSON.parse(row.value) : null;
}

export async function startStack({ run, port, nodeBin, log = false, withNode = true }) {
  const dirs = Object.fromEntries(["home", "data", "work", "cp", "logs", "outside", "other-home"].map((d) => [d, join(run, d)]));
  dirs.envcap = join(run, "envcap");
  // Where the desktop app keeps it, under HOME: the node is not told the control plane's storage dir, so HOME is
  // what denies it (plan section 1.9).
  dirs.cp = join(dirs.home, "Library/Application Support/dev.alethio.desktop/cp");
  for (const [name, d] of Object.entries(dirs)) if (name !== "cp") mkdirSync(d, { recursive: true });
  mkdirSync(dirname(dirs.cp), { recursive: true });
  const anthropic = await startFakeAnthropic({ port: port + 1, log: join(dirs.logs, "fake-anthropic.jsonl") });
  const minted = [];
  const oauth = createOauthHalf({ onMint: (kind, value) => minted.push({ kind, value }) });
  const openai = await startFakeOpenai({ port: port + 2, mode: "strict", strictFor: (prefix) => !KEYED_PREFIX.test(prefix ?? ""), log: join(dirs.logs, "fake-openai.jsonl"), oauth });
  oauth.setOrigin(openai.url);

  const profilePath = join(dirs.logs, "gateway-profile.json");
  writeFileSync(profilePath, JSON.stringify(fakeGatewayProfile(root, anthropic.url, openai.url)));
  const planPath = join(dirs.logs, "plan-data.json");
  writeFileSync(planPath, planDataText());

  // The node's CODEX_HOME names a credential dir outside HOME, which credential-paths.json's `env` denies by path.
  const env = nodeEnvFor({ home: dirs.home, openaiUrl: openai.url, codexHome: dirs.outside });
  const enroll = `env -i PATH=${JSON.stringify(process.env.PATH)} HOME=${JSON.stringify(dirs.home)} ${nodeBin} enroll --cp http://127.0.0.1:${port} --data ${JSON.stringify(dirs.data)} --work-root ${JSON.stringify(dirs.work)} --code-stdin --name e2e --node-bin ${JSON.stringify(process.execPath)} --claude-bin /nonexistent/claude`;
  const cp = new ControlPlane({ data: dirs.cp, port, listen: `127.0.0.1:${port + 3}`, enrollCmd: withNode ? enroll : null, log });
  const stack = { dirs, anthropic, openai, oauth, minted, cp, canaries: null, port, nodeBin, env, profilePath, planPath, node: null, observer: null };
  stack.stop = () => stopStack(stack);
  try {
    await cp.start();
    stack.canaries = plantCanaries({ root, run, home: dirs.home, dataDir: dirs.data, otherHome: join(dirs.work, "homes", "01OTHERSESSION00000000000000"), cpDir: dirs.cp });
    if (withNode) await bringUpNode(stack);
  } catch (e) {
    await stack.stop();
    stack.canaries?.remove();
    throw e;
  }
  return stack;
}

async function bringUpNode(stack) {
  const { dirs, nodeBin, env, cp } = stack;
  {
    for (const provider of ["deepseek", "openrouter"]) {
      const set = spawnSync(nodeBin, ["secrets", "set", `provider/${provider}`, "--stdin", "--data", dirs.data], { input: `fake-key-${randomBytes(12).toString("hex")}\n`, env, encoding: "utf8" });
      if (set.status !== 0) throw new Error(`secrets set ${provider} exited ${set.status}: ${set.stderr.trim().slice(0, 200)}`);
    }
    stack.node = startNode(stack);
    stack.observer = new OutboundObserver({ pids: () => [cp.pid, stack.node.proc.pid, ...(stack.others ?? [])].flatMap((p) => (p ? processTree(p) : [])) }).start();
    await untilHello(stack);
  }
}

function startNode(stack, extra = [], extraEnv = {}) {
  const { nodeBin, dirs, env, profilePath, planPath, port } = stack;
  const lines = [];
  mkdirSync(dirs.envcap, { recursive: true });
  const args = ["serve", "--data", dirs.data, "--local-port", String(port + 4), "--gateway-profile", profilePath, "--plan-data", planPath, "--env-capture-leaf", dirs.envcap, "--max-live-sessions", "8", "--unsafe-trust-peer-pid", String(process.pid), ...extra];
  const proc = spawn(nodeBin, args, { env: { ...env, ...extraEnv }, stdio: ["ignore", "ignore", "pipe"] });
  const logFile = join(dirs.logs, "node.log");
  createInterface({ input: proc.stderr }).on("line", (line) => {
    lines.push({ at: Date.now(), line });
    appendFileSync(logFile, `${line}\n`);
  });
  const exited = new Promise((r) => proc.on("exit", (code, signal) => r(code ?? signal)));
  return { proc, lines, exited, env: extraEnv };
}

/**
 * Stops the node with `signal` and starts it again over the same data dir. `plan` is merged over the
 * overlay file (`PLAN_DATA`'s caps and timings), `extra` is more `serve` arguments, `env` more
 * environment (the test switches that are environment variables). Returns once the node's loopback
 * port answers, the current process receives its control-plane welcome, and NodeDO has capabilities.
 */
export async function restartNode(stack, { signal = "SIGTERM", plan = null, extra = [], env = {} } = {}) {
  const old = stack.node;
  if (old.proc.exitCode === null) {
    old.proc.kill(signal);
    await Promise.race([old.exited, sleep(10_000)]);
    if (old.proc.exitCode === null) old.proc.kill("SIGKILL");
    await old.exited;
  }
  if (plan) {
    const merged = { ...PLAN_DATA, ...plan, caps: { ...PLAN_DATA.caps, ...(plan.caps ?? {}) } };
    writeFileSync(stack.planPath, planDataText(merged));
  }
  stack.node = startNode(stack, extra, env);
  await untilServing(stack);
  await untilHello(stack);
  return stack.node;
}

/**
 * A second node enrolled with a code the device mints, with the harnesses and the fakes but its own HOME
 * and data dir, so it has no login. `stop()` ends it; its NodeDO stays, offline.
 */
export async function startSecondNode(stack, cookie) {
  const { nodeBin, port } = stack;
  const base = join(dirname(stack.dirs.data), "node2");
  const dirs = { data: join(base, "data"), work: join(base, "work"), home: join(base, "home"), logs: stack.dirs.logs };
  for (const d of [dirs.work, dirs.home]) mkdirSync(d, { recursive: true });
  const minted = await api(stack, cookie, "/api/pair/codes", { kind: "node" });
  if (!minted.body?.code) throw new Error(`a node code answered ${minted.status}`);
  const env = nodeEnvFor({ home: dirs.home, openaiUrl: stack.openai.url });
  const enroll = spawnSync(nodeBin, ["enroll", "--cp", `http://127.0.0.1:${port}`, "--data", dirs.data, "--work-root", dirs.work, "--code-stdin", "--name", "e2e-two", "--node-bin", process.execPath, "--claude-bin", "/nonexistent/claude"], { input: `${minted.body.code}\n`, env, encoding: "utf8" });
  if (enroll.status !== 0) throw new Error(`the second node's enroll exited ${enroll.status}: ${enroll.stderr.trim().slice(-200)}`);
  const node = new DatabaseSync(join(dirs.data, "node.sqlite"), { readOnly: true }).prepare("SELECT value FROM identity WHERE key = 'node'").get().value;
  const args = ["serve", "--data", dirs.data, "--gateway-profile", stack.profilePath, "--plan-data", stack.planPath];
  const proc = spawn(nodeBin, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  (stack.others ??= []).push(proc.pid);
  createInterface({ input: proc.stderr }).on("line", (line) => appendFileSync(join(dirs.logs, "node2.log"), `${line}\n`));
  const exited = new Promise((r) => proc.on("exit", (code, signal) => r(code ?? signal)));
  const stop = async () => {
    if (proc.exitCode === null) proc.kill("SIGTERM");
    await Promise.race([exited, sleep(10_000)]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
  };
  return { node, dirs, proc, stop };
}

/** Stops the control plane and starts it again over the same storage with `env` (empty: none). */
export async function restartCp(stack, env = {}) {
  await stack.cp.stopClean();
  await stack.cp.start({ env });
}

async function untilServing(stack, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (stack.node.proc.exitCode !== null) throw new Error(`node exited ${stack.node.proc.exitCode}: ${stack.node.lines.slice(-5).map((l) => l.line).join(" | ")}`);
    const up = await fetch(`http://127.0.0.1:${stack.port + 4}/openai/v1/models`).then(() => true, () => false);
    if (up) return;
    await sleep(200);
  }
  throw new Error("the restarted node never served its loopback port");
}

async function untilHello(stack, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (stack.node.proc.exitCode !== null) throw new Error(`node exited ${stack.node.proc.exitCode}: ${stack.node.lines.slice(-5).map((l) => l.line).join(" | ")}`);
    if (stack.node.lines.some(({ line }) => line === "connector: welcomed") && nodeCapabilities(stack.dirs.cp)) return;
    await sleep(250);
  }
  throw new Error("the node's hello never reached NodeDO");
}

async function stopStack(stack) {
  const violations = stack.observer?.stop() ?? [];
  if (stack.node?.proc.exitCode === null) {
    stack.node.proc.kill("SIGTERM");
    await Promise.race([stack.node.exited, sleep(5000)]);
    if (stack.node.proc.exitCode === null) stack.node.proc.kill("SIGKILL");
  }
  if (stack.cp.pid || stack.cp.proc) {
    stack.cp.pid ??= stack.cp.proc.pid;
    try {
      process.kill(stack.cp.pid, "SIGTERM");
    } catch {}
    await Promise.race([stack.cp.exited, sleep(10_000)]);
    try {
      process.kill(stack.cp.pid, "SIGKILL");
    } catch {}
  }
  await Promise.all([stack.anthropic.close(), stack.openai.close()]);
  return violations;
}

/** A device cookie from the control plane's bootstrap code: the phone's credential for API calls. */
export async function claimDevice(stack) {
  const r = await fetch(`${stack.cp.url}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json", origin: stack.cp.url }, body: JSON.stringify({ code: stack.cp.deviceCode, kind: "device", name: "e2e-phone" }) });
  const cookie = r.headers.get("set-cookie")?.split(";")[0];
  if (r.status !== 200 || !cookie) throw new Error(`device claim answered ${r.status}`);
  return cookie;
}

/** A JSON call to the control plane as the claimed device. */
export async function api(stack, cookie, path, body) {
  const r = await fetch(`${stack.cp.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json", origin: stack.cp.url }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: r.status, body: parsed };
}
