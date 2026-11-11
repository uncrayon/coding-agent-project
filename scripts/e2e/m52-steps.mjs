// Helpers the scenarios share (docs/M5.2-PLAN.md §6): the step runner that turns an unbuilt unit into a
// PENDING line, the node CLI, raw HTTP to the node's loopback port, the fake sign-in, scripted sessions.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { api, nodeCapabilities } from "./m52-stack.mjs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The OpenAI harnesses of `login-policy.json`, so no count assumes a harness the user dropped at G1. */
export const openaiHarnesses = (root) => JSON.parse(readFileSync(join(root, "packages/protocol/data/login-policy.json"), "utf8")).providers.openai.harnesses;

export const labels = (root) => JSON.parse(readFileSync(join(root, "packages/protocol/data/login-policy.json"), "utf8")).labels.openai;

/**
 * Runs `fn` as step `id`, or prints why it cannot: PENDING for each `needs` unit not in the tree,
 * SKIP on Linux for a `macOnly` step, and a failed check for an exception.
 */
export async function step(ctx, id, { needs = [], macOnly = false }, fn) {
  const { report, units, platform } = ctx;
  if (ctx.onlySteps && !ctx.onlySteps.has(id)) return;
  if (macOnly && platform !== "mac") return report.skip(id, "linux_no_sandbox");
  const missing = [...new Set(needs)].filter((u) => !units[u]);
  if (missing.length) return report.waiting(id, missing.join("+"));
  try {
    await fn();
  } catch (e) {
    report.expect(`${id} ran to its end`, false, String(e?.message ?? e).slice(0, 240));
  }
}

export async function until(what, ms, f, every = 250) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
    await sleep(every);
  }
}

/** `alethio-node <args> --data <dir>` with the node's env; stdout, stderr and the exit status. */
export function cli(ctx, args, { input } = {}) {
  const { nodeBin, stack } = ctx;
  const r = spawnSync(nodeBin, [...args, "--data", stack.dirs.data], { env: stack.env, input, encoding: "utf8", timeout: 60_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/**
 * `cli` without blocking the run. Every command that makes the node call a fake in this process (sign-out's
 * revocation, Check, a sign-in) must use this one: `spawnSync` freezes the event loop the fakes run on.
 */
export function cliAsync(ctx, args) {
  return new Promise((ok) => {
    const p = spawn(ctx.nodeBin, [...args, "--data", ctx.stack.dirs.data], { env: ctx.stack.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("exit", (status) => ok({ status, stdout, stderr, out: stdout + stderr }));
  });
}

const nodeDb = (ctx) => new DatabaseSync(join(ctx.stack.dirs.data, "node.sqlite"), { readOnly: true });

/** The node's identity row values by key; the token is the test's own enrollment token. */
export function identity(ctx, key) {
  const db = nodeDb(ctx);
  try {
    return db.prepare("SELECT value FROM identity WHERE key = ?").get(key)?.value ?? null;
  } finally {
    db.close();
  }
}

/** The names of the node's stored secrets (never values). */
export function secretNames(ctx) {
  const db = nodeDb(ctx);
  try {
    return db.prepare("SELECT name FROM secrets").all().map((r) => r.name);
  } finally {
    db.close();
  }
}

/** A raw HTTP call to the node's loopback port, with any Host header. */
export function nodeHttp(ctx, path, { method = "GET", headers = {}, host } = {}) {
  return new Promise((ok, fail) => {
    const req = request({ host: "127.0.0.1", port: ctx.stack.port + 4, path, method, headers: { ...(host ? { host } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", fail);
    req.setTimeout(10_000, () => req.destroy(new Error("timeout")));
    req.end();
  });
}

/**
 * A loopback call carrying a live session's own token, made from this process, which the stack's node trusts
 * with `--unsafe-trust-peer-pid`. An agent's shell cannot make it: Pi's and Codex's shell calls run in process
 * groups of their own, which peer binding refuses (`peer_mismatch`), and dsh's shell gets no token. The token
 * comes from the env-capture leaf's output and stays in memory.
 */
export async function asSession(ctx, session, path, { method = "POST", body = null, headers = {} } = {}) {
  const file = join(ctx.stack.dirs.envcap, `${session.slice(session.indexOf(":") + 1)}.env`);
  const pair = existsSync(file) ? readFileSync(file, "latin1").split("\0").find((kv) => kv.startsWith("ALETHIO_GATEWAY_TOKEN=")) : null;
  if (!pair) throw new Error(`no captured session token for ${session}`);
  const r = await fetch(`http://127.0.0.1:${ctx.stack.port + 4}${path}`, {
    method,
    headers: { authorization: `Bearer ${pair.slice(pair.indexOf("=") + 1)}`, ...(body === null ? {} : { "content-type": "application/json" }), ...headers },
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  }).catch((e) => ({ status: 0, text: async () => String(e?.message ?? e), headers: new Headers() }));
  return { status: r.status, body: await r.text(), headers: r.headers };
}

/** A minimal streaming Responses body for the plan route. */
export const planBody = (model = "gpt-5.5") => ({ model, stream: true, store: false, input: [{ role: "user", content: "x" }] });

/** `/admin/logins/...` paths named in the node's sources, so the route list is the code's, not a copy. */
export function adminRoutes(root) {
  const text = ["apps/node/src/local_http.rs", "apps/node/src/logins/mod.rs"].map((f) => (existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8") : "")).join("\n");
  return [...new Set([...text.matchAll(/"(\/admin\/logins(?:\/[a-z_-]+)*)"/g)].map((m) => m[1]))].sort();
}

/** The offers of the named harnesses for `openai`, from the capabilities `NodeDO` holds. */
export function offers(ctx, harnesses) {
  const caps = nodeCapabilities(ctx.stack.dirs.cp, identity(ctx, "node"));
  return Object.fromEntries(harnesses.map((h) => {
    const info = caps?.harnesses?.find((x) => x.id === h);
    return [h, info?.logins?.find((l) => l.provider === "openai") ?? null];
  }));
}

/** Waits until every harness' `openai` offer reads `state`. */
export const untilOffers = (ctx, harnesses, state, ms = 30_000) =>
  until(`every openai offer ${state}`, ms, () => {
    const o = offers(ctx, harnesses);
    return harnesses.every((h) => o[h]?.state === state) && o;
  });

/** `logins chatgpt sign-in --consent-background-use` against the fake: its `open_browser` JSON line carries the URL, the fake approves, the node's listener completes it. */
export async function signInThroughFake(ctx, { hold = false } = {}) {
  const { nodeBin, stack } = ctx;
  const proc = spawn(nodeBin, ["logins", "chatgpt", "sign-in", "--consent-background-use", "--data", stack.dirs.data], { env: stack.env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  proc.stdout.on("data", (d) => (out += d));
  proc.stderr.on("data", (d) => (out += d));
  let exited = false;
  const done = new Promise((r) => proc.on("exit", (code) => {
    exited = true;
    r(code);
  }));
  const lines = () => out.split("\n").map(parseLine).filter(Boolean);
  const url = await until("the authorize URL or the command's end", 20_000, () => lines().find((s) => s?.step === "open_browser")?.url ?? (exited ? "none" : null));
  if (url === "none") return { url: null, approve: null, result: await done, out, lines, cancel: () => {} };
  const approve = async () => {
    const auth = await fetch(url, { redirect: "manual" });
    const back = auth.headers.get("location");
    if (!back) throw new Error(`the fake answered ${auth.status} with no redirect`);
    await fetch(back).catch(() => {});
    return await done;
  };
  return { url, approve: hold ? approve : null, result: hold ? null : await approve(), out, lines, cancel: () => proc.kill("SIGTERM") };
}

const parseLine = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

/** The last `failed` step of a sign-in's output, or null. */
export const failedStep = (attempt) => attempt.lines().findLast((s) => s.step === "failed") ?? null;

/** A prompt the fake OpenAI answers with `tools` shell calls of `script`, then a closing reply. */
export const shellPrompt = (script, tools = 1) => `[[fake:tool=${tools}]][[fake:cmd=echo ${Buffer.from(script).toString("base64")} | base64 -d | sh]]`;

/** A scripted session through the API: one shell script run by the harness' own shell tool. */
export async function scriptedSession(ctx, { harness, plan = false, script = "true", model, conversation = false, prompt: given = null }) {
  const { stack, cookie } = ctx;
  const node = identity(ctx, "node");
  const b64 = Buffer.from(script).toString("base64");
  const cmd = `echo ${b64} | base64 -d | sh`;
  // Claude Code and dsh on the gateway talk to the fake Anthropic upstream, the others to the fake Responses one.
  const anthropic = harness === "claude-code" || (harness === "dsh" && !plan);
  const prompt = given ?? (anthropic ? `[[fake:bash=${cmd}]]` : `[[fake:tool=1]][[fake:cmd=${cmd}]]`);
  const body = {
    client_request_id: `e2e-${randomBytes(6).toString("hex")}`, prompt, node, harness, model: model ?? (plan ? "gpt-5.5" : "deepseek-flash"), effort: null,
    repo: { provider: "node_local", node, name: "scratch" }, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null, ...(conversation ? { conversation } : {}),
    ...(plan ? { source: { kind: "login", provider: "openai" } } : {}),
  };
  const created = await api(stack, cookie, "/api/sessions", body);
  if (!created.body?.session) ctx.refusedCreate = `${harness}${plan ? " plan" : ""} create answered ${created.status} ${JSON.stringify(created.body).slice(0, 160)}`;
  return { created, session: created.body?.session ?? null, prompt };
}

export async function untilSessionEnds(ctx, session, ms = 120_000) {
  if (!session) throw new Error(`no session to wait for: ${ctx.refusedCreate ?? "no create was refused"}`);
  return until(`${session} to end its turn`, ms, async () => {
    const list = (await api(ctx.stack, ctx.cookie, "/api/sessions")).body ?? [];
    const s = list.find((x) => x.session === session);
    return s && ["idle", "done", "failed", "cancelled"].includes(s.state) ? s : null;
  }, 1000);
}

/** Every event of a session as one JSON string, for byte searches and `rc_` markers. */
export async function eventsText(ctx, session) {
  const ulid = session.slice(session.indexOf(":") + 1);
  let text = "";
  for (let after = 0; ; ) {
    const { status, body } = await api(ctx.stack, ctx.cookie, `/api/sessions/${ulid}/events?after=${after}&limit=1000`);
    if (status !== 200) throw new Error(`events answered ${status}`);
    text += JSON.stringify(body.events);
    if (!body.events.length || body.events.at(-1).seq >= body.last_seq) return text;
    after = body.events.at(-1).seq;
  }
}

