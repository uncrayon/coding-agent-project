// The keyed live check: every bundled harness on DeepSeek and on OpenRouter, through the built app's own
// node binary, Node.js runtime and harness trees, with the real provider keys. The control plane runs on
// workerd from this checkout (m52-stack's ControlPlane), the device drives sessions over the API.
//
//   (set -a; . <repo>/.env; set +a; node scripts/e2e/live-keyed.mjs --app <path to Alethio.app>)
//
// The keys arrive only as DEEPSEEK_API_KEY and OPENROUTER_API_KEY. They are taken out of this process's
// environment before any child starts, reach the node only on `secrets set --stdin`, and are deleted with
// the temporary data dir at the end. Exit 0 when every row passes or is skipped, 1 on a failure, 2 when
// the run may not start.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { ControlPlane, root, sleep } from "./lib.mjs";
import { OutboundObserver, processTree } from "./m52-guards.mjs";
import { eventsOf, ulidOf } from "./m52-observe.mjs";
import { api, claimDevice, nodeCapabilities, portsFree } from "./m52-stack.mjs";

export const KEY_VARS = { deepseek: "DEEPSEEK_API_KEY", openrouter: "OPENROUTER_API_KEY" };
export const MODELS = [
  { id: "deepseek-flash", provider: "deepseek" },
  { id: "openrouter/deepseek-v4.1-flash", provider: "openrouter" },
];
export const HARNESSES = ["codex", "pi", "dsh", "claude-code"];
export const ALLOWED_HOSTS = ["api.deepseek.com", "openrouter.ai"];
export const OPENAI_HOSTS = ["api.openai.com", "auth.openai.com", "chatgpt.com", "ab.chatgpt.com"];
export const BUDGET = { sessions: 8, turns: 16 };
const ENDED = ["idle", "done", "failed", "cancelled"];
const SIGNED_IN = ["signed_in", "unavailable", "expired"];
const TURN_MS = 240_000;

/** Each turn's prompt and the check its outcome must pass; a check returns null or the failure's first line. */
export const TURNS = [
  {
    step: "turn1_pong",
    prompt: "Reply with exactly the word PONG.",
    check: ({ answer }) => (/PONG/.test(answer) ? null : `answer has no PONG: ${JSON.stringify(answer.slice(0, 120))}`),
  },
  {
    step: "turn2_hello",
    prompt: "Create a file named hello.txt containing hi, then reply DONE.",
    check: ({ file }) => (file === null ? "no hello.txt in the session's worktree" : file.trim() === "hi" ? null : `hello.txt holds ${JSON.stringify(file.slice(0, 40))}`),
  },
];

// ---------- pure parts, unit tested ----------

/** Names of the key variables that are missing or empty in `env`. */
export const missingKeys = (env) => Object.values(KEY_VARS).filter((k) => !env[k]);

/** The rows to run: each harness by each model, harnesses that are not ready skipped with the reason. */
export function planRows(states) {
  const rows = [];
  for (const harness of HARNESSES) {
    const st = states[harness];
    const skip = st?.state === "ready" ? null : harness === "claude-code" && (!st || st.state === "not_installed") ? "claude_code_not_installed" : `${harness}_${st?.state ?? "absent"}`;
    for (const m of MODELS) rows.push({ harness, model: m.id, provider: m.provider, verdict: skip ? "SKIP" : null, step: skip, error: null, sessions: [] });
  }
  return rows;
}

/** The final answer of a turn's events: the `result` text, else the answer-channel chunks. */
export function answerOf(events) {
  const result = events.filter((e) => e.type === "result").at(-1);
  if (result) return result.payload.text ?? "";
  return events.filter((e) => e.type === "message_chunk" && e.payload.channel !== "thought").map((e) => e.payload.text).join("");
}

/** null when the turn ended cleanly, else `{ step, error }` with the failure's first line. */
export function judgeTurn(turn, { state, events, file }) {
  if (state === null) return { step: `${turn.step}:timeout`, error: `no end of turn within ${TURN_MS / 1000} s` };
  const err = events.find((e) => e.type === "error");
  if (err) return { step: `${turn.step}:error_event`, error: firstLine(`${err.payload.where}: ${err.payload.message}`) };
  if (!["idle", "done"].includes(state)) {
    const status = events.filter((e) => e.type === "status").at(-1)?.payload;
    return { step: `${turn.step}:${state}`, error: firstLine(status?.detail ?? status?.stop_reason ?? state) };
  }
  const why = turn.check({ answer: answerOf(events), file });
  return why ? { step: turn.step, error: firstLine(why) } : null;
}

const firstLine = (s) => String(s).split("\n")[0].slice(0, 200);

/** Hostnames per provider from the gateway profile's base URLs. */
export function providerHosts(profile) {
  return Object.fromEntries(profile.providers.map((p) => [p.id, [...new Set(Object.values(p.base).map((u) => new URL(u).hostname))]]));
}

/** USD a provider reported in a call's raw usage (OpenRouter's `usage.cost`), for a call the gateway does not price. */
export const reportedUsd = (call) => (call.usage_raw?.objects ?? []).reduce((n, o) => n + (typeof o.usage?.cost === "number" ? o.usage.cost : 0), 0);

/** Calls, nano-USD and outcomes of `model_call` payloads, and the hosts their providers resolve to that are not allowed. */
export function callStats(calls, hosts) {
  const by = {};
  for (const c of calls) {
    const b = (by[c.provider] ??= { calls: 0, nanousd: 0, unpriced: 0, reported_usd: 0, outcomes: {} });
    b.calls++;
    if (c.cost) b.nanousd += c.cost.nanousd;
    else {
      b.unpriced++;
      b.reported_usd += reportedUsd(c);
    }
    b.outcomes[c.outcome] = (b.outcomes[c.outcome] ?? 0) + 1;
  }
  const used = [...new Set(calls.flatMap((c) => hosts[c.provider] ?? [`unknown-provider:${c.provider}`]))];
  return { calls: calls.length, nanousd: calls.reduce((n, c) => n + (c.cost?.nanousd ?? 0), 0), byProvider: by, hosts: used, offHosts: used.filter((h) => !ALLOWED_HOSTS.includes(h)) };
}

/** Non-loopback connections split by the addresses the allowed and the OpenAI hosts resolved to. */
export function classifyRemotes(conns, { allowed, openai }) {
  const ip = (remote) => remote.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  const out = { allowed: [], openai: [], other: [] };
  for (const c of conns) {
    const a = ip(c.remote);
    const bucket = allowed.has(a) ? "allowed" : openai.has(a) ? "openai" : "other";
    if (!out[bucket].some((x) => x.remote === c.remote && x.command === c.command)) out[bucket].push({ remote: c.remote, command: c.command });
  }
  return out;
}

/** Login rows of `logins status --json` that count as signed in. */
export const signedIn = (status) => (status?.logins ?? []).filter((l) => SIGNED_IN.includes(l.state));

/** The results table, one line per row. */
export function table(rows) {
  const lines = ["| harness | model | result | failing step | first line of the error |", "|---|---|---|---|---|"];
  for (const r of rows) lines.push(`| ${r.harness} | ${r.model} | ${r.verdict} | ${r.verdict === "PASS" ? "" : (r.step ?? "")} | ${(r.error ?? "").replaceAll("|", "\\|")} |`);
  return lines.join("\n");
}

/** Counts of each named literal's bytes in the files under `dirs`; names and counts only. */
export function literalHits(dirs, literals) {
  const needles = Object.entries(literals).filter(([, v]) => v).map(([k, v]) => [k, Buffer.from(v)]);
  const hits = Object.fromEntries(needles.map(([k]) => [k, []]));
  let files = 0;
  const visit = (p) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) for (const e of readdirSync(p)) visit(join(p, e));
    else if (st.isFile()) {
      files++;
      const buf = readFileSync(p);
      for (const [k, n] of needles) if (buf.includes(n)) hits[k].push(p);
    }
  };
  for (const d of dirs) visit(d);
  return { files, hits };
}

// ---------- the run ----------

const SYSTEM_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const PASSED = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE"];

/** The bundle's paths, the same ones the desktop shell's `Paths::from_resources` uses. */
function bundlePaths(app) {
  const res = join(app, "Contents/Resources/resources");
  return { res, nodeBin: join(res, "bin/alethio-node"), runtime: join(res, "node/bin/node"), harness: join(res, "harness"), profile: join(res, "gateway-profile.json") };
}

/** The desktop's `node_env`: the runtime's dir first on PATH, HOME, LANG, TMPDIR; HOME is the run's own. */
function nodeEnvFor(paths, home, tmp) {
  const env = { PATH: [dirname(paths.runtime), ...SYSTEM_PATH].join(":"), HOME: home, LANG: process.env.LANG ?? "C.UTF-8", TMPDIR: tmp };
  for (const k of PASSED) if (process.env[k]) env[k] = process.env[k];
  return env;
}

function scratchRepo(work, env) {
  const repo = join(work, "repos/scratch");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "README.md"), "# scratch\n");
  const genv = { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "live-keyed", GIT_AUTHOR_EMAIL: "live-keyed@localhost", GIT_COMMITTER_NAME: "live-keyed", GIT_COMMITTER_EMAIL: "live-keyed@localhost" };
  for (const args of [["init", "-q", "-b", "main"], ["add", "README.md"], ["commit", "-q", "-m", "scratch"]]) {
    const r = spawnSync("git", args, { cwd: repo, env: genv, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim()}`);
  }
}

async function resolveAll(hosts) {
  const set = new Set();
  for (const h of hosts) for (const a of await lookup(h, { all: true }).catch(() => [])) set.add(a.address);
  return set;
}

/** What a turn left in the session's worktree (`Workspace::worktree_path`): hello.txt's text and the top-level names. */
function worktreeView(work, ulid) {
  const wt = join(work, "worktrees", ulid);
  const names = existsSync(wt) ? readdirSync(wt).filter((n) => n !== ".git") : null;
  const file = existsSync(join(wt, "hello.txt")) ? readFileSync(join(wt, "hello.txt"), "utf8") : null;
  return { file, names };
}

class Run {
  constructor({ app, port, out, keys }) {
    this.paths = bundlePaths(app);
    this.port = port;
    this.out = out;
    this.keys = keys;
    this.logs = join(out, "logs");
    this.tmp = mkdtempSync(join(tmpdir(), "alethio-live-keyed-"));
    this.d = Object.fromEntries(["data", "home", "work", "harness", "tmp"].map((k) => [k, join(this.tmp, k)]));
    this.cpDir = join(out, "cp");
    this.budget = { ...BUDGET };
    this.sandboxSeen = [];
    this.argvByPid = new Map();
    this.inSessions = false;
  }

  log(line) {
    process.stdout.write(`${line}\n`);
    appendFileSync(join(this.logs, "run.log"), `${line}\n`);
  }

  async start() {
    for (const d of [this.logs, ...Object.values(this.d)]) mkdirSync(d, { recursive: true });
    for (const id of readdirSync(this.paths.harness)) symlinkSync(join(this.paths.harness, id), join(this.d.harness, id));
    this.env = nodeEnvFor(this.paths, this.d.home, this.d.tmp);
    scratchRepo(this.d.work, this.env);
    const q = JSON.stringify;
    const envPairs = Object.entries(this.env).map(([k, v]) => `${k}=${q(v)}`).join(" ");
    const enroll = `env -i ${envPairs} ${q(this.paths.nodeBin)} enroll --cp http://127.0.0.1:${this.port} --data ${q(this.d.data)} --work-root ${q(this.d.work)} --code-stdin --name live-keyed --models ${q(MODELS.map((m) => m.id).join(","))} --node-bin ${q(this.paths.runtime)} --claude-bin none --harness-dir ${q(this.d.harness)}`;
    this.cp = new ControlPlane({ data: this.cpDir, port: this.port, listen: `127.0.0.1:${this.port + 3}`, enrollCmd: enroll, log: false });
    this.stack = { cp: this.cp, dirs: { cp: this.cpDir, data: this.d.data } };
    await this.cp.start();
    this.cookie = await claimDevice(this.stack);
    this.nodeId = spawnSync(this.paths.nodeBin, ["identity", "--data", this.d.data], { env: this.env, encoding: "utf8" }).stdout.match(/^IDENTITY (\S+)/m)?.[1];
    if (!this.nodeId) throw new Error("alethio-node identity printed no IDENTITY line after enroll");
    for (const [provider, value] of Object.entries(this.keys)) {
      const set = spawnSync(this.paths.nodeBin, ["secrets", "set", `provider/${provider}`, "--stdin", "--data", this.d.data], { input: `${value}\n`, env: this.env, encoding: "utf8" });
      if (set.status !== 0) throw new Error(`secrets set ${provider} exited ${set.status}: ${firstLine(set.stderr)}`);
    }
    const names = spawnSync(this.paths.nodeBin, ["secrets", "list", "--data", this.d.data], { env: this.env, encoding: "utf8" }).stdout;
    this.log(`SECRETS ${names.split("\n").filter((l) => l.startsWith("SECRET provider/")).map((l) => l.slice("SECRET ".length)).join(",")}`);
    const args = ["serve", "--data", this.d.data, "--local-port", String(this.port + 4), "--harness-proxy-env", "drop", "--status-lines", "--claude-bin", "none", "--node-bin", this.paths.runtime, "--harness-dir", this.d.harness, "--gateway-test-limits", "max_calls=60,max_output_tokens=4096"];
    this.node = spawn(this.paths.nodeBin, args, { env: this.env, stdio: ["ignore", "pipe", "pipe"] });
    this.node.stdout.on("data", (b) => appendFileSync(join(this.logs, "node.stdout.log"), b));
    this.node.stderr.on("data", (b) => appendFileSync(join(this.logs, "node.log"), b));
    this.nodeExited = new Promise((r) => this.node.on("exit", (c, s) => r(c ?? s)));
    this.observer = new OutboundObserver({ pids: () => processTree(this.node.pid) }).start();
    this.treeTimer = setInterval(() => this.sampleTree(), 1000);
    this.treeTimer.unref();
    this.allowedIps = await resolveAll(ALLOWED_HOSTS);
    this.openaiIps = await resolveAll(OPENAI_HOSTS);
  }

  /** The node tree's argv by pid, to name a connection's process; and, while sessions run, any sandbox-exec in it. */
  sampleTree() {
    const tree = new Set(processTree(this.node.pid));
    const rows = spawnSync("ps", ["-A", "-ww", "-o", "pid=,command="], { encoding: "utf8" }).stdout.split("\n");
    for (const r of rows) {
      const m = r.trim().match(/^(\d+)\s+(.*)$/);
      if (!m || !tree.has(Number(m[1]))) continue;
      this.argvByPid.set(Number(m[1]), m[2].slice(0, 200));
      if (this.inSessions && /sandbox-exec/.test(m[2]) && !this.sandboxSeen.includes(m[2].slice(0, 120))) this.sandboxSeen.push(m[2].slice(0, 120));
    }
  }

  async harnessStates() {
    const end = Date.now() + 120_000;
    let states = {};
    while (Date.now() < end) {
      if (this.node.exitCode !== null) throw new Error(`node exited ${this.node.exitCode}`);
      states = Object.fromEntries((nodeCapabilities(this.cpDir)?.harnesses ?? []).map((h) => [h.id, { state: h.state, detail: h.detail ?? null }]));
      if (["codex", "pi", "dsh"].every((h) => states[h]?.state === "ready")) return states;
      await sleep(1000);
    }
    return states;
  }

  loginsStatus() {
    const r = spawnSync(this.paths.nodeBin, ["logins", "status", "--json", "--data", this.d.data], { env: this.env, encoding: "utf8", timeout: 30_000 });
    try {
      return JSON.parse(r.stdout);
    } catch {
      return { error: firstLine(r.stderr || `exit ${r.status}`) };
    }
  }

  /** Waits for a new terminal status after `before`, answering every approval request on the way. */
  async awaitTurn(session, before) {
    const answered = new Set();
    const end = Date.now() + TURN_MS;
    while (Date.now() < end) {
      const events = (await eventsOf(this, session)).filter((e) => e.seq > before);
      const decided = new Set(events.filter((e) => e.type === "approval").map((e) => e.payload.request_id));
      for (const req of events.filter((e) => e.type === "approval_request" && !decided.has(e.payload.request_id) && !answered.has(e.payload.request_id))) {
        const opt = req.payload.options.find((o) => o.kind === "allow_once") ?? req.payload.options.find((o) => o.kind?.startsWith("allow")) ?? req.payload.options[0];
        const r = await api(this.stack, this.cookie, `/api/sessions/${ulidOf(session)}/approvals`, { request_id: req.payload.request_id, option_id: opt.option_id });
        answered.add(req.payload.request_id);
        this.log(`APPROVAL ${ulidOf(session)} ${req.payload.request_id} ${opt.kind} -> ${r.status}`);
      }
      const ended = events.filter((e) => e.type === "status" && ENDED.includes(e.payload.state)).at(-1);
      if (ended) {
        await sleep(1500);
        const all = (await eventsOf(this, session)).filter((e) => e.seq > before);
        return { state: ended.payload.state, events: all, approvals: answered.size };
      }
      await sleep(1500);
    }
    return { state: null, events: (await eventsOf(this, session)).filter((e) => e.seq > before), approvals: answered.size };
  }

  /** One session of both turns on `row`; returns null on a pass or `{ step, error }`. */
  async session(row) {
    this.budget.sessions--;
    const created = await api(this.stack, this.cookie, "/api/sessions", {
      client_request_id: `lk-${randomBytes(6).toString("hex")}`, prompt: TURNS[0].prompt, node: this.nodeId, harness: row.harness, model: row.model, effort: null,
      repo: { provider: "node_local", node: this.nodeId, name: "scratch" }, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null, conversation: true,
    });
    const session = created.body?.session;
    if (created.status !== 200 || !session) return { step: "create", error: firstLine(`${created.status} ${JSON.stringify(created.body)}`) };
    const rec = { session, turns: [] };
    row.sessions.push(rec);
    this.log(`SESSION ${row.harness} ${row.model} ${session}`);
    let before = 0;
    for (const [i, turn] of TURNS.entries()) {
      this.budget.turns--;
      if (i > 0) {
        before = (await eventsOf(this, session)).at(-1)?.seq ?? 0;
        const sent = await api(this.stack, this.cookie, `/api/sessions/${ulidOf(session)}/messages`, { client_request_id: `lk-${randomBytes(6).toString("hex")}`, text: turn.prompt });
        if (sent.status !== 200) return { step: `${turn.step}:send`, error: firstLine(`${sent.status} ${JSON.stringify(sent.body)}`) };
      }
      const t = await this.awaitTurn(session, before);
      const { file, names } = worktreeView(this.d.work, ulidOf(session));
      const verdict = judgeTurn(turn, { ...t, file });
      rec.turns.push({ step: turn.step, state: t.state, approvals: t.approvals, answer: answerOf(t.events).slice(0, 200), file, worktree: names, verdict });
      this.log(`TURN ${row.harness} ${row.model} ${turn.step} state=${t.state} approvals=${t.approvals} answer=${JSON.stringify(answerOf(t.events).slice(-80))} worktree=${JSON.stringify(names)}${verdict ? ` FAIL ${verdict.step}: ${verdict.error}` : " ok"}`);
      if (verdict) return verdict;
    }
    return null;
  }

  async calls() {
    const all = [];
    for (const s of this.rows.flatMap((r) => r.sessions)) all.push(...(await eventsOf(this, s.session)).filter((e) => e.type === "model_call").map((e) => ({ ...e.payload, session: s.session })));
    return all;
  }

  async stop() {
    clearInterval(this.treeTimer);
    this.violations = this.observer?.stop() ?? [];
    if (this.node && this.node.exitCode === null) {
      this.node.kill("SIGTERM");
      await Promise.race([this.nodeExited, sleep(10_000)]);
      if (this.node.exitCode === null) this.node.kill("SIGKILL");
    }
    if (this.cp?.pid) await this.cp.stopClean().catch(() => {});
    writeFileSync(join(this.logs, "cp.log"), (this.cp?.lines ?? []).map((l) => l.line).join("\n"));
  }

  removeTemp() {
    rmSync(this.tmp, { recursive: true, force: true });
    return !existsSync(this.tmp);
  }
}

/** The harness-wide stop: a harness whose every model failed. */
const harnessDown = (rows, harness) => rows.filter((r) => r.harness === harness).every((r) => r.verdict === "FAIL");

async function main() {
  const { values: opt } = parseArgs({ options: { app: { type: "string" }, port: { type: "string", default: "9460" }, out: { type: "string" } } });
  const missing = missingKeys(process.env);
  if (missing.length) {
    console.error(`REFUSED missing_keys ${missing.join(",")}`);
    return 2;
  }
  if (!opt.app || !existsSync(bundlePaths(opt.app).nodeBin)) {
    console.error(`REFUSED no_app ${opt.app ?? "(no --app)"}`);
    return 2;
  }
  const keys = Object.fromEntries(Object.entries(KEY_VARS).map(([p, v]) => [p, process.env[v]]));
  for (const v of Object.values(KEY_VARS)) delete process.env[v];
  const port = Number(opt.port);
  const busy = await portsFree(port, 5);
  if (busy !== null) {
    console.error(`REFUSED port_busy ${busy}`);
    return 2;
  }
  const out = opt.out ?? join(root, ".e2e/live-keyed", new Date().toISOString().replace(/[-:]/g, "").slice(0, 15));
  mkdirSync(out, { recursive: true });
  const run = new Run({ app: opt.app, port, out, keys });
  const facts = {};
  let fatal = null;
  const onSignal = () => {
    run.removeTemp();
    process.exit(2);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    await run.start();
    const states = await run.harnessStates();
    run.log(`HARNESSES ${JSON.stringify(states)}`);
    facts.logins_before = run.loginsStatus();
    run.rows = planRows(states);
    run.inSessions = true;
    for (const row of run.rows) {
      if (row.verdict) continue;
      let v;
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (run.budget.sessions < 1 || run.budget.turns < TURNS.length) {
          v ??= { step: "budget", error: `out of budget after ${BUDGET.sessions - run.budget.sessions} sessions` };
          break;
        }
        v = await run.session(row);
        if (!v) break;
        run.log(`RETRY? ${row.harness} ${row.model} attempt ${attempt} failed at ${v.step}`);
      }
      Object.assign(row, v ? { verdict: "FAIL", ...v } : { verdict: "PASS", step: null, error: null });
      if (harnessDown(run.rows, row.harness)) {
        fatal = `${row.harness} failed on every model`;
        for (const r of run.rows) if (!r.verdict) Object.assign(r, { verdict: "NOT RUN", step: "stopped", error: fatal });
        break;
      }
    }
    facts.logins_after = run.loginsStatus();
    facts.calls = await run.calls();
  } catch (e) {
    fatal = firstLine(e?.message ?? e);
  } finally {
    await run.stop();
  }
  for (const r of run.rows ?? []) if (!r.verdict) Object.assign(r, { verdict: "NOT RUN", step: "stopped", error: fatal });
  const profile = JSON.parse(readFileSync(run.paths.profile, "utf8"));
  const stats = callStats(facts.calls ?? [], providerHosts(profile));
  const remotes = classifyRemotes((run.violations ?? []).map((v) => ({ ...v, command: run.argvByPid.get(v.pid) ?? v.command })), { allowed: run.allowedIps ?? new Set(), openai: run.openaiIps ?? new Set() });
  const loginsOn = [...signedIn(facts.logins_before), ...signedIn(facts.logins_after)];
  const scan = literalHits([run.out, run.d.work, run.d.home], keys);
  const removed = run.removeTemp();
  const rows = run.rows ?? [];
  const checks = [
    ["every model_call went to api.deepseek.com or openrouter.ai", stats.offHosts.length === 0, stats.hosts.join(",")],
    ["every model_call is on its row's provider", (facts.calls ?? []).every((c) => rows.find((r) => r.sessions.some((s) => s.session === c.session))?.provider === c.provider), ""],
    ["logins status shows nothing signed in", !facts.logins_before?.error && !facts.logins_after?.error && loginsOn.length === 0, JSON.stringify((facts.logins_after?.logins ?? []).map((l) => `${l.provider}:${l.state}`))],
    ["no harness ran under sandbox-exec", run.sandboxSeen.length === 0, run.sandboxSeen.join(" | ")],
    ["no node or harness connection to an OpenAI address", remotes.openai.length === 0, JSON.stringify(remotes.openai)],
    ["no key value in the run's files or the session trees", Object.values(scan.hits).every((h) => h.length === 0), JSON.stringify(Object.fromEntries(Object.entries(scan.hits).map(([k, h]) => [k, h.length])))],
    ["the temp data dir (and the stored keys) is removed", removed, run.tmp],
  ];
  const report = [
    "# live-keyed",
    "",
    table(rows),
    "",
    `calls ${stats.calls}, cost ${(stats.nanousd / 1e9).toFixed(6)} USD (priced calls only)`,
    ...Object.entries(stats.byProvider).map(([p, b]) => `- ${p}: ${b.calls} calls, ${(b.nanousd / 1e9).toFixed(6)} USD priced, ${b.unpriced} unpriced (${b.reported_usd.toFixed(6)} USD as the provider reported it), outcomes ${JSON.stringify(b.outcomes)}`),
    `sessions ${BUDGET.sessions - run.budget.sessions}, turns ${BUDGET.turns - run.budget.turns}`,
    `non-loopback connections: ${remotes.allowed.length} allowed, ${remotes.openai.length} OpenAI, ${remotes.other.length} other ${JSON.stringify(remotes.other)}`,
    `literal scan: ${scan.files} files`,
    "",
    ...checks.map(([what, ok, detail]) => `${ok ? "OK  " : "FAIL"} ${what}${detail ? ` (${detail})` : ""}`),
    ...(fatal ? ["", `FATAL ${fatal}`] : []),
  ].join("\n");
  writeFileSync(join(run.logs, "report.md"), `${report}\n`);
  writeFileSync(join(run.logs, "results.json"), JSON.stringify({ rows, stats, remotes, checks, fatal, logins: facts.logins_after ?? null }, null, 2));
  run.log(report);
  run.log(`LOGS ${run.logs}`);
  const failed = fatal || rows.some((r) => r.verdict === "FAIL" || r.verdict === "NOT RUN") || checks.some(([, ok]) => !ok) || !rows.some((r) => r.verdict === "PASS");
  return failed ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main();
