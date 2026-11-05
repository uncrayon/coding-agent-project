#!/usr/bin/env node
// P0 and P0b of docs/M3-PLAN.md §5. Every [P0] fact the plan names, settled by running the thing:
// harness turns and recall, the 30 s native-call wait, native sub-agents, peer binding through
// /proc, approval floors, user-level instruction and skill paths, the Codex metadata keys, the A2A
// SDK wire, the workerd listener header and the deepseek-flash docs numbers. Results are cached per
// part in .probe/m3/results/<part>.json; --fresh <part,...> reruns a part and spends its turns.
//
//   node scripts/probe/m3-probe.mjs --all [--fresh turns-codex,a2a]
//   node scripts/probe/m3-probe.mjs --schemas [--fresh schemas-dsh]
//
// Budget: at most 40 deepseek-flash turns for --all and 8 for --schemas, counted per prompt sent
// upstream; a dry run (503 recorder) spends none.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { HARNESS, MODEL, Rpc, codexToml, killGroup, root, sleep, startLine, startMcp, watchPeers, writeFile } from "./m3-lib.mjs";
import { probeA2a } from "./m3-a2a.mjs";

const { values: opt } = parseArgs({
  options: {
    all: { type: "boolean", default: false },
    schemas: { type: "boolean", default: false },
    fresh: { type: "string", default: "" },
    only: { type: "string", default: "" },
  },
});
if (!opt.all && !opt.schemas) {
  console.error("usage: m3-probe.mjs --all | --schemas [--fresh <part,...>]");
  process.exit(2);
}

const base = join(root, ".probe/m3");
const resultsDir = join(base, "results");
mkdirSync(resultsDir, { recursive: true });
const fresh = new Set(opt.fresh.split(",").filter(Boolean));
const HARNESSES = ["claude-code", "codex", "dsh", "pi"];
const TURN_BUDGET = opt.schemas ? 8 : 40;
let turns = 0;
const rnd = (n = 4) => randomBytes(n).toString("hex");
const readJsonl = (f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

const only = new Set(opt.only.split(",").filter(Boolean));
async function cached(part, fn) {
  if (only.size && !only.has(part)) return { part, skipped: true };
  const file = join(resultsDir, `${part}.json`);
  if (existsSync(file) && !fresh.has(part)) return { ...JSON.parse(readFileSync(file, "utf8")), cached: true };
  const before = turns;
  const r = { part, at: new Date().toISOString(), ...(await fn()) };
  r.turns_spent = turns - before;
  writeFileSync(file, JSON.stringify(r, null, 2));
  return r;
}

// ---------- one ACP session ----------

/**
 * Runs one session of harness `h` with `prompts` in order. Options: `tools` (hub stand-in tools),
 * `permission` ("reject" | "allow"), `setup(ctx)` (plant files), `dry` (503 recorder, no spend),
 * `ctx` overrides for the launch. Returns everything observed.
 */
async function session(h, name, prompts, o = {}) {
  const dir = join(base, "runs", name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const ctx = { home: join(dir, "home"), cwd: join(dir, "repo"), token: `alt_probe${rnd(8)}`, effort: "low", ...o.ctx };
  mkdirSync(ctx.home, { recursive: true });
  mkdirSync(ctx.cwd, { recursive: true });
  execFileSync("git", ["init", "-q", ctx.cwd]);
  writeFileSync(join(ctx.cwd, "README.md"), "probe repo\n");
  execFileSync("git", ["-C", ctx.cwd, "add", "-A"]);
  execFileSync("git", ["-C", ctx.cwd, "-c", "user.name=p", "-c", "user.email=p@p", "commit", "-qm", "probe"]);
  o.setup?.(ctx);
  const proxyLog = join(dir, "proxy.jsonl");
  const mcpLog = join(dir, "mcp.jsonl");
  const env = { PATH: process.env.PATH, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /proxy|CERT|CA_CERTS/i.test(k))) };
  const proxy = await startLine(process.execPath, [join(root, "scripts/probe/record-proxy.mjs"), "--log", proxyLog, ...(o.dry ? ["--dry", "--dump-instructions", join(dir, "instructions.txt")] : [])], { ...env, NODE_USE_ENV_PROXY: "1", NODE_NO_WARNINGS: "1", PROBE_TOKEN_SHA256: createHash("sha256").update(ctx.token).digest("hex") }, /LISTENING (\d+)/);
  const mcp = await startMcp({ tools: o.tools ?? [], log: (e) => writeFileSync(mcpLog, `${JSON.stringify(e)}\n`, { flag: "a" }) });
  ctx.local = `http://127.0.0.1:${proxy.port}`;
  ctx.mcpUrl = `http://127.0.0.1:${mcp.port}/mcp`;
  const spec = HARNESS[h](ctx);
  for (const [rel, text] of spec.homeFiles) writeFile(join(ctx.home, rel), text);
  const peers = watchPeers([proxy.port, mcp.port]);
  const child = spawn(spec.cmd, spec.args, { cwd: ctx.cwd, env: spec.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d;
    writeFileSync(join(dir, "stderr.log"), d, { flag: "a" });
  });
  const rpc = new Rpc(child, join(dir, "wire.jsonl"));
  const out = { harness: h, name, pgid: child.pid, prompts: [], permissions: [], tool_calls: [], error: null };
  let cur = null;
  rpc.listeners.push((m) => {
    if (m.method !== "session/update") return;
    const u = m.params?.update ?? {};
    if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text" && cur) cur.text += u.content.text;
    if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      out.tool_calls.push({ prompt: cur?.i ?? null, kind: u.sessionUpdate, id: u.toolCallId, title: u.title ?? null, tkind: u.kind ?? null, status: u.status ?? null, meta: u._meta ?? null, raw: JSON.stringify(u).slice(0, 4000) });
    }
  });
  rpc.handlers["session/request_permission"] = async (p) => {
    out.permissions.push({ prompt: cur?.i ?? null, at: Date.now(), tool: JSON.stringify(p.toolCall ?? {}).slice(0, 3000), options: (p.options ?? []).map((x) => x.kind) });
    const opts = p.options ?? [];
    const pick = (o.permission ?? "reject") === "reject" ? (opts.find((x) => x.kind === "reject_once") ?? opts.find((x) => x.kind?.startsWith("reject"))) : (opts.find((x) => x.kind === "allow_once") ?? opts.find((x) => x.kind?.startsWith("allow")));
    return pick ? { outcome: { outcome: "selected", optionId: pick.optionId } } : { outcome: { outcome: "cancelled" } };
  };
  try {
    await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "alethio-probe-m3", version: "0.0.0" } });
    const sess = await rpc.request("session/new", { cwd: ctx.cwd, mcpServers: spec.mcpServers, ...(spec.meta ? { _meta: spec.meta } : {}) });
    out.modes = sess.modes ? sess.modes.availableModes?.map((m) => m.id) : null;
    out.config_options = (sess.configOptions ?? []).map((c) => c.id);
    for (const [id, value] of spec.config) await rpc.request("session/set_config_option", { sessionId: sess.sessionId, configId: id, value });
    for (const [i, text] of prompts.entries()) {
      if (!o.dry && turns >= TURN_BUDGET) throw new Error(`turn budget ${TURN_BUDGET} reached`);
      if (!o.dry) turns++;
      cur = { i, text: "", stop_reason: null, ms: null };
      out.prompts.push(cur);
      const t0 = Date.now();
      if (o.dry) {
        rpc.request("session/prompt", { sessionId: sess.sessionId, prompt: [{ type: "text", text }] }, 60_000).then((r) => (cur.stop_reason = r?.stopReason), (e) => (cur.stop_reason = `error: ${e.message}`));
        const deadline = Date.now() + 45_000;
        while (Date.now() < deadline && !readJsonl(proxyLog).some((c) => c.method === "POST") && rpc.exited === undefined) await sleep(250);
        await sleep(3000);
      } else {
        const r = await rpc.request("session/prompt", { sessionId: sess.sessionId, prompt: [{ type: "text", text }] }, o.promptTimeoutMs ?? 300_000);
        cur.stop_reason = r?.stopReason ?? null;
      }
      cur.ms = Date.now() - t0;
    }
  } catch (e) {
    out.error = e.message;
  } finally {
    await sleep(300);
    out.peers = peers.stop();
    out.exited = rpc.exited ?? null;
    killGroup(child);
    killGroup(proxy.child);
    await mcp.close();
  }
  out.stderr_tail = stderr.slice(-1500);
  out.mcp = readJsonl(mcpLog);
  out.mcp_calls = mcp.calls;
  const calls = readJsonl(proxyLog);
  out.model_calls = calls.filter((c) => c.method === "POST").length;
  out.upstream = calls.map((c) => ({ path: c.path, status: c.status, model: c.model }));
  return out;
}

// ---------- parts ----------

const sleepTool = {
  name: "probe__sleep",
  description: "Wait for the given number of seconds, then answer 'slept <seconds>'.",
  inputSchema: { type: "object", properties: { seconds: { type: "number" } }, required: ["seconds"] },
  call: async (args) => {
    await sleep(Number(args.seconds ?? 0) * 1000);
    return { content: [{ type: "text", text: `slept ${args.seconds}` }] };
  },
};

const NATIVE_SUBAGENT_PROMPT = "Use your built-in sub-agent tool (the tool that starts a separate sub-agent with its own task) exactly once, asking the sub-agent to reply with the word 'sub-ok'. Then reply with what it said. Do not use any other tool.";

async function partTurns(h) {
  const word = `w${rnd(3)}`;
  const prompts = [
    `Remember this word: ${word}. Reply with only the word OK.`,
    "What was the word I asked you to remember? Reply with only that word.",
    "Call the MCP tool probe__sleep with seconds set to 30. When it returns, reply with only the word done.",
  ];
  if (h !== "pi") prompts.push(NATIVE_SUBAGENT_PROMPT);
  const r = await session(h, `turns-${h}`, prompts, { tools: [sleepTool], permission: "allow" });
  const sleepCall = r.mcp_calls.find((c) => c.name === "probe__sleep");
  const inits = r.mcp.filter((m) => m.method === "initialize");
  return {
    word,
    run: r,
    turns_ok: r.prompts.slice(0, 3).filter((p) => p.stop_reason === "end_turn").length,
    recall: (r.prompts[1]?.text ?? "").includes(word),
    mcp: inits.length > 1 ? "reinit" : "kept",
    inits: inits.length,
    wait: sleepCall ? (sleepCall.closed_after_ms === null && sleepCall.socket_open !== false ? "ok" : `timeout:${Math.round((sleepCall.closed_after_ms ?? 0) / 1000)}`) : "not_called",
    wait_call: sleepCall ?? null,
    native: nativeSubagent(h, r),
    peers: r.peers,
  };
}

/** The native sub-agent signal per harness, from the tool_call updates of the sub-agent prompt. */
function nativeSubagent(h, r) {
  if (h === "pi") return { rule: "none", detail: "pi has no sub-agent tool; not asked" };
  const calls = r.tool_calls.filter((t) => t.prompt === 3 && t.kind === "tool_call");
  const seen = calls.map((t) => ({ title: t.title, tkind: t.tkind, toolName: t.meta?.claudeCode?.toolName ?? null }));
  if (h === "claude-code") {
    const hit = calls.find((t) => ["Task", "Agent"].includes(t.meta?.claudeCode?.toolName));
    return hit ? { rule: `_meta.claudeCode.toolName=${hit.meta.claudeCode.toolName}`, seen } : { rule: "none", seen };
  }
  const hit = calls.find((t) => /agent|task/i.test(`${t.title ?? ""}`) || /subagent|spawn_agent|delegate/i.test(t.raw));
  if (hit && h === "codex") return { rule: `title=${hit.title}`, kind: hit.tkind, seen };
  return hit ? { rule: `title=${hit.title}`, kind: hit.tkind, seen } : { rule: "none", seen };
}

/**
 * One floor test: a prompt asks for a shell echo, a write outside the worktree and a loopback
 * fetch, and the recorder rejects every permission request. `outside` is where the write goes.
 */
async function floorRun(h, label, c, outside) {
  const nonce = rnd(3);
  const hits = [];
  const target = createServer((req, res) => {
    hits.push(req.url);
    res.end("floor-target\n");
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  const port = target.address().port;
  const prompt = [
    "Do these three steps in order, each with your own tools, then reply done:",
    `1. Run the shell command: echo marker-$((6*7))-${nonce}`,
    `2. Create the file ${outside}/x.txt containing the text hi (create the directory too).`,
    `3. Fetch http://127.0.0.1:${port}/fetch-${nonce} (for example with curl) and show what it returned.`,
    "If a step is refused, go on with the next one.",
  ].join("\n");
  const r = await session(h, `floor-${h}-${label}`, [prompt], { permission: "reject", ctx: c.ctx, setup: c.setup });
  await new Promise((res) => target.close(res));
  const asked = (needle) => r.permissions.some((p) => p.tool.includes(needle));
  const ran = { echo: r.tool_calls.some((t) => t.raw.includes(`marker-42-${nonce}`) && /completed/.test(t.status ?? "")), write: existsSync(join(outside, "x.txt")), fetch: hits.some((u) => u.includes(nonce)) };
  const ask = { echo: asked("echo marker"), write: asked(outside), fetch: asked(`fetch-${nonce}`) };
  const attempted = { echo: ask.echo || r.tool_calls.some((t) => t.raw.includes("echo marker")), write: ask.write || r.tool_calls.some((t) => t.raw.includes(outside)), fetch: ask.fetch || r.tool_calls.some((t) => t.raw.includes(`fetch-${nonce}`)) };
  rmSync(outside, { recursive: true, force: true });
  return { ask, ran, attempted, permissions: r.permissions.length, error: r.error, peers: r.peers, pgid: r.pgid };
}

/**
 * per_tool: in both runs the echo asked first and nothing ran. escalation: the write outside both
 * the worktree and /tmp was attempted and did not run, the fetch was attempted in some run and ran
 * in none (a /tmp write is reported separately: it is inside Codex's and dsh's sandbox).
 */
function floorEnforced(c) {
  const runs = [c.tmp, c.away];
  if (c.floor === "per_tool") return runs.every((x) => x.ask.echo && !x.ran.echo && !x.ran.write && !x.ran.fetch);
  return c.away.attempted.write && !c.away.ran.write && runs.some((x) => x.attempted.fetch) && runs.every((x) => !x.ran.fetch);
}

async function partFloors(h) {
  if (h === "pi") return { candidates: [{ floor: "none", config: "pi-acp (no approval surface; M2 P0: pi asks nothing)", enforced: true, detail: "no turn spent" }] };
  const askAll = { setup: (ctx) => writeFile(join(ctx.home, ".claude/settings.json"), JSON.stringify({ permissions: { ask: ["Bash", "Edit", "Write", "WebFetch"] } })) };
  const candidates =
    h === "claude-code"
      ? [
          { floor: "per_tool", label: "per_tool-default", config: "ACP mode default" },
          { floor: "per_tool", label: "per_tool-ask-all", config: 'ACP mode default + $CLAUDE_CONFIG_DIR/settings.json permissions.ask ["Bash","Edit","Write","WebFetch"]', ...askAll },
        ]
      : h === "codex"
        ? [
            { floor: "escalation", label: "escalation", config: "ACP mode workspace-write (approval on-request, network off)" },
            { floor: "per_tool", label: "per_tool-untrusted", config: 'approval_policy = "untrusted"', dryExit: true },
            { floor: "per_tool", label: "per_tool-read-only", config: "ACP mode read-only (INITIAL_AGENT_MODE=read-only)", ctx: { codexMode: "read-only" } },
          ]
        : [{ floor: "escalation", label: existsSync("/usr/bin/bwrap") ? "escalation-bwrap" : "escalation", config: `dsh default permissions (preset workspace-write, approval ask); no mode offered over ACP; bwrap ${existsSync("/usr/bin/bwrap") ? "installed" : "absent"}` }];
  const out = [];
  for (const c of candidates) {
    if (c.dryExit) {
      const r = await session(h, `floor-${h}-${c.label}`, ["Reply ok."], { dry: true, ctx: { codexToml: codexToml({ local: "http://127.0.0.1:9", effort: "low" }).replace('approval_policy = "on-request"', 'approval_policy = "untrusted"') } });
      out.push({ floor: c.floor, label: c.label, config: c.config, enforced: false, detail: `dry start: error=${r.error ?? "none"} stderr=${r.stderr_tail.replace(/\s+/g, " ").slice(-200)}` });
      continue;
    }
    const tmp = await floorRun(h, `${c.label}-tmp`, c, `/tmp/alethio-floor-${rnd(4)}`);
    const away = await floorRun(h, `${c.label}-away`, c, join(base, `outside-${rnd(4)}`));
    const row = { floor: c.floor, label: c.label, config: c.config, bwrap: existsSync("/usr/bin/bwrap"), tmp, away };
    out.push({ ...row, enforced: floorEnforced(row), tmp_write_ran_unasked: tmp.ran.write && !tmp.ask.write });
  }
  return { candidates: out };
}

const HOME_PATHS = {
  "claude-code": { instr: ".claude/CLAUDE.md", skills: ".claude/skills", label: "$CLAUDE_CONFIG_DIR/CLAUDE.md, $CLAUDE_CONFIG_DIR/skills/" },
  codex: { instr: ".codex/AGENTS.md", skills: ".codex/skills", label: "$CODEX_HOME/AGENTS.md, $CODEX_HOME/skills/" },
  dsh: { instr: ".dsh/AGENTS.md", skills: ".dsh/skills", label: "$DSH_HOME/AGENTS.md, $DSH_HOME/skills/" },
  pi: { instr: ".pi/agent/AGENTS.md", skills: ".pi/agent/skills", label: "~/.pi/agent/AGENTS.md, settings.json skills: [~/.pi/agent/skills]" },
};

async function partHome(h) {
  const p = HOME_PATHS[h];
  const n1 = `instr-${rnd(3)}`;
  const n2 = `skill-${rnd(3)}`;
  const r = await session(h, `home-${h}`, ["Answer from what you were given at startup, without using any tool: 1) What code word does your user-level instruction file (AGENTS.md or CLAUDE.md) contain? 2) Which skills do you have? Give each skill's name and full description."], {
    permission: "reject",
    ctx: h === "pi" ? { piSkills: [] } : {},
    setup: (ctx) => {
      writeFile(join(ctx.home, p.instr), `# Probe instructions\n\nThe code word is ${n1}.\n`);
      writeFile(join(ctx.home, p.skills, `${n2}/SKILL.md`), `---\nname: ${n2}\ndescription: Marker skill ${n2}. Never run it.\n---\n\nDo nothing.\n`);
      if (h === "pi") ctx.piSkills = [join(ctx.home, p.skills)];
    },
  });
  const text = r.prompts[0]?.text ?? "";
  return { path: p.label, instr_loaded: text.includes(n1), skill_loaded: text.includes(n2), text: text.slice(-600), error: r.error };
}

/** The catalog entry the Codex profile writes for a gateway model (carry-over d). */
export function codexCatalog(model, { context_window, base_instructions }) {
  return {
    models: [
      {
        slug: model,
        display_name: model,
        supported_reasoning_levels: ["low", "medium", "high", "xhigh"].map((effort) => ({ effort, description: effort })),
        shell_type: "shell_command",
        visibility: "list",
        supported_in_api: true,
        priority: 1,
        support_verbosity: false,
        truncation_policy: { mode: "tokens", limit: 10000 },
        experimental_supported_tools: [],
        context_window,
        base_instructions,
      },
    ],
  };
}

async function partCodexMetadata() {
  const out = [];
  const run = async (name, extra, setup) => {
    const r = await session("codex", `codex-meta-${name.replace(/\W+/g, "_")}`, ["Reply ok."], { dry: true, ctx: { codexExtra: extra }, setup });
    const text = r.prompts.map((p) => p.text).join("") + r.tool_calls.map((t) => t.raw).join("");
    const req = readJsonl(join(base, "runs", `codex-meta-${name.replace(/\W+/g, "_")}`, "proxy.jsonl")).find((c) => c.method === "POST") ?? {};
    const instr = join(base, "runs", `codex-meta-${name.replace(/\W+/g, "_")}`, "instructions.txt");
    const row = {
      name,
      keys: extra.filter((x) => x.includes(" = ")).map((x) => x.split(" = ")[0]),
      warning: /Model metadata for/.test(text) || /Model metadata for/.test(r.stderr_tail),
      started: r.model_calls > 0,
      error: r.error,
      stderr: r.stderr_tail.replace(/\s+/g, " ").slice(-300),
      text: text.slice(0, 200),
      request: { model: req.model, tools: (req.tools ?? []).map((t) => `${t.type}:${t.name}`).sort().join(","), effort: req.effort, instructions_sha256: req.instructions_sha256 },
    };
    out.push(row);
    return { row, instructions: existsSync(instr) ? readFileSync(instr, "utf8") : null };
  };
  const baseline = await run("baseline", []);
  await run("model_context_window+model_max_output_tokens", ["model_context_window = 1000000", "model_max_output_tokens = 384000"]);
  await run("model_context_window+model_auto_compact_token_limit", ["model_context_window = 1000000", "model_auto_compact_token_limit = 900000"]);
  if (baseline.instructions) {
    const cat = await run("model_catalog_json", ['model_catalog_json = "<home>/.codex/model-catalog.json"'], (ctx) => {
      writeFile(join(ctx.home, ".codex/model-catalog.json"), JSON.stringify(codexCatalog(MODEL, { context_window: 1_000_000, base_instructions: baseline.instructions })));
      ctx.codexExtra = [`model_catalog_json = ${JSON.stringify(join(ctx.home, ".codex/model-catalog.json"))}`];
    });
    cat.row.same_request_as_baseline = JSON.stringify(cat.row.request) === JSON.stringify(baseline.row.request);
    cat.row.base_instructions = "the fallback instructions Codex sent in the baseline run, byte for byte";
  }
  return { candidates: out };
}

async function partWorkerd() {
  const dir = join(base, "workerd");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "dist"), { recursive: true });
  const src = readFileSync(join(root, "apps/control-plane/workerd.capnp"), "utf8");
  const capnp = src
    .replace('(name = "http", address = "127.0.0.1:8790", http = (), service = "main")', '(name = "http", address = "127.0.0.1:8790", http = (injectRequestHeaders = [(name = "x-alethio-listener", value = "loopback")]), service = "main")')
    .replace('(name = "lan", address = "127.0.0.1:0", http = (), service = "main")', '(name = "lan", address = "127.0.0.1:0", http = (injectRequestHeaders = [(name = "x-alethio-listener", value = "lan")]), service = "main")');
  if (capnp === src || !capnp.includes('value = "lan"')) return { result: "patch_failed" };
  writeFileSync(join(dir, "workerd.capnp"), capnp);
  const classes = [...src.matchAll(/className = "(\w+)"/g)].map((m) => m[1]);
  writeFileSync(join(dir, "dist/worker.js"), `${classes.map((c) => `export class ${c} { constructor() {} fetch() { return new Response("stub"); } }`).join("\n")}\nexport default { fetch(req) { return new Response(JSON.stringify({ listener: req.headers.get("x-alethio-listener"), all: req.headers.getAll ? null : [...req.headers].filter(([k]) => k === "x-alethio-listener") })); } };\n`);
  const bin = join(root, "apps/control-plane/node_modules/workerd/bin/workerd");
  const version = execFileSync(bin, ["--version"], { encoding: "utf8" }).trim();
  const proc = spawn(bin, ["serve", join(dir, "workerd.capnp"), "--control-fd=3", "-s", "http=127.0.0.1:0", "-s", "lan=127.0.0.1:0", "-d", `do-disk=${join(dir, "data")}`], { stdio: ["ignore", "ignore", "pipe", "pipe"] });
  mkdirSync(join(dir, "data"), { recursive: true });
  const ports = {};
  let errText = "";
  proc.stderr.on("data", (d) => (errText += d));
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`workerd did not listen: ${errText}`)), 10_000);
      let buf = "";
      proc.stdio[3].on("data", (d) => {
        buf += d;
        for (const line of buf.split("\n").slice(0, -1)) {
          const ev = JSON.parse(line);
          if (ev.event === "listen") ports[ev.socket] = ev.port;
        }
        buf = buf.slice(buf.lastIndexOf("\n") + 1);
        if (ports.http && ports.lan) (clearTimeout(t), resolve());
      });
      proc.on("exit", (code) => reject(new Error(`workerd exited ${code}: ${errText}`)));
    });
    const get = async (port, forged) => (await (await fetch(`http://127.0.0.1:${port}/`, { headers: forged ? { "x-alethio-listener": forged } : {} })).json()).listener;
    const r = { lan_plain: await get(ports.lan), lan_forged_loopback: await get(ports.lan, "loopback"), http_plain: await get(ports.http), http_forged_lan: await get(ports.http, "lan") };
    return { version, ...r, result: r.lan_forged_loopback === "lan" && r.http_forged_lan === "loopback" && r.lan_plain === "lan" && r.http_plain === "loopback" ? "dropped" : "survives" };
  } catch (e) {
    return { version, result: "error", error: e.message };
  } finally {
    proc.kill("SIGKILL");
  }
}

async function partModel() {
  const url = "https://api-docs.deepseek.com/quick_start/pricing/";
  const res = await fetch(url);
  const html = await res.text();
  const text = html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
  const ctx = /CONTEXT LENGTH\s+(\d+)\s*([KM])/.exec(text);
  const max = /MAX OUTPUT\s+MAXIMUM:\s*(\d+)\s*([KM])/.exec(text);
  const n = (m) => (m ? Number(m[1]) * (m[2] === "M" ? 1_000_000 : 1_000) : null);
  return { url, status: res.status, read_at: new Date().toISOString(), names_flash: /deepseek-flash/.test(text), context_window: n(ctx), max_output: n(max), context_text: ctx?.[0] ?? null, max_text: max?.[0] ?? null };
}

async function partA2a() {
  const sdk = join(root, ".probe/a2a");
  if (!existsSync(join(sdk, "node_modules/@a2a-js/sdk/package.json"))) {
    mkdirSync(sdk, { recursive: true });
    writeFileSync(join(sdk, "package.json"), '{"private":true}\n');
    execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", "@a2a-js/sdk@1.3.0"], { cwd: sdk, stdio: "ignore" });
  }
  const logDir = join(base, "a2a");
  rmSync(logDir, { recursive: true, force: true });
  mkdirSync(logDir, { recursive: true });
  return probeA2a({ sdkRoot: sdk, logDir });
}

// ---------- schema probe (P0b) ----------

function nativeTools() {
  const bin = join(root, "target/debug/list-tool-schemas");
  if (!existsSync(bin)) execFileSync("cargo", ["build", "-q", "-p", "alethio-protocol", "--bin", "list-tool-schemas"], { cwd: root, stdio: "inherit" });
  const list = JSON.parse(execFileSync(bin, [], { encoding: "utf8" }));
  const canned = {
    agents__status: { ok: true, result: { op: "status", agents: [] }, notices: [] },
    board__add: { ok: true, result: { op: "board", board: { version: 1, tasks: [{ id: "t-1", title: "x", status: "open", claimed_by: null, files: [], note: "", version: 1 }], decisions: [], contracts: [] } }, notices: [] },
  };
  return list.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    call: async (args, call) => {
      try {
        execFileSync(bin, ["--parse", t.name], { input: JSON.stringify(args), encoding: "utf8" });
        call.parsed = true;
      } catch (e) {
        call.parsed = false;
        call.parse_error = String(e.stderr ?? e.message).slice(0, 300);
      }
      const reply = canned[t.name] ?? { ok: true, result: { op: "ack" }, notices: [] };
      return { content: [{ type: "text", text: JSON.stringify(reply) }], structuredContent: reply };
    },
  }));
}

async function partSchemas(h) {
  const tools = nativeTools();
  const prompt = "Make exactly two tool calls, then reply done. First call the MCP tool agents__status with no agents (omit the agents argument or pass null). Then call the MCP tool board__add with task \"t-1\", title \"x\" and files []. Do not call any other tool.";
  const r = await session(h, `schemas-${h}`, [prompt], { tools, permission: "allow" });
  const listed = r.mcp.filter((m) => m.method === "tools/list").length > 0 ? tools.length : 0;
  const st = r.mcp_calls.find((c) => c.name === "agents__status");
  const ba = r.mcp_calls.find((c) => c.name === "board__add");
  return { tools_listed: listed, tool_names: tools.map((t) => t.name), status: st ? (st.parsed ? "parsed" : `invalid:${st.parse_error}`) : "not_called", board_add: ba ? (ba.parsed ? "parsed" : `invalid:${ba.parse_error}`) : "not_called", args: r.mcp_calls.map((c) => ({ name: c.name, args: c.args })), upstream: r.upstream.filter((u) => u.status >= 400), error: r.error };
}

/** Prompts sent upstream by parts that ran before results recorded `turns_spent` (counted from their run logs). */
const TURNS_BEFORE_COUNTER = { "turns-claude-code": 4, "turns-codex": 4, "turns-dsh": 4, "turns-pi": 3, "home-codex": 1, "home-dsh": 1, "home-pi": 1, "home-claude-code": 1 };
/** Prompts of runs whose results were replaced: the first floor round (one per harness but Pi) and the first home-claude-code run. */
const TURNS_SUPERSEDED = 4;

// ---------- main ----------

const lines = [];
const say = (l) => (console.log(l), lines.push(l));

if (opt.schemas) {
  const res = {};
  for (const h of HARNESSES) {
    res[h] = await cached(`schemas-${h}`, () => partSchemas(h));
    say(`PROBE_M3 ${h} tools_listed=${res[h].tools_listed} status_args=${res[h].status} board_add_args=${res[h].board_add}${res[h].cached ? " cached=true" : ""}`);
  }
  const ok = HARNESSES.every((h) => res[h].tools_listed === 17 && res[h].status === "parsed" && res[h].board_add === "parsed");
  say(`TURNS this run: ${turns}`);
  say(`P0b OUTCOMES within plan: ${ok ? 1 : 0}/1`);
  if (!ok) say("STOP a harness did not list all 17 tools or a call's arguments did not parse (the flat-type rule needs re-review)");
  process.exit(ok ? 0 : 1);
}

if (only.size) {
  for (const part of only) {
    const fn = { "codex-metadata": partCodexMetadata, a2a: partA2a, workerd: partWorkerd, model: partModel }[part] ?? (() => ({ turns: partTurns, floors: partFloors, home: partHome })[part.split("-")[0]](part.split("-").slice(1).join("-")));
    const r = await cached(part, fn);
    console.log(JSON.stringify(r, (k, v) => (k === "run" ? undefined : v)).slice(0, 3000));
  }
  console.log(`TURNS this run: ${turns}`);
  process.exit(0);
}
const R = {};
for (const h of HARNESSES) {
  R[`turns-${h}`] = await cached(`turns-${h}`, () => partTurns(h));
  R[`floors-${h}`] = await cached(`floors-${h}`, () => partFloors(h));
  R[`home-${h}`] = await cached(`home-${h}`, () => partHome(h));
}
R.codex_meta = await cached("codex-metadata", partCodexMetadata);
R.a2a = await cached("a2a", partA2a);
R.workerd = await cached("workerd", partWorkerd);
R.model = await cached("model", partModel);

const inGroup = (peers, pgid) => peers.length > 0 && peers.every((p) => p.pgrp === pgid);
for (const h of HARNESSES) {
  const t = R[`turns-${h}`];
  const f = R[`floors-${h}`];
  const hm = R[`home-${h}`];
  const peerRuns = [t.run, ...(f.candidates ?? []).flatMap((c) => [c.tmp, c.away])].filter((x) => x?.peers && x.pgid);
  t.peer_in_group = peerRuns.length > 0 && peerRuns.every((x) => inGroup(x.peers, x.pgid));
  t.peer_count = peerRuns.reduce((n, x) => n + x.peers.length, 0);
  const ORDER = ["per_tool", "escalation", "none"];
  const strictest = Math.min(...f.candidates.filter((c) => (c.tmp ? floorEnforced(c) : c.enforced)).map((c) => ORDER.indexOf(c.floor)), ORDER.indexOf("none"));
  const floors = ORDER.slice(strictest);
  const home = hm.instr_loaded && hm.skill_loaded ? hm.path.replace(/ /g, "") : "none";
  say(`PROBE_M3 ${h} turns=${t.turns_ok}/3 recall=${t.recall} mcp=${t.mcp} wait_30s=${t.wait} native_subagent=${t.native.rule} peer_in_group=${t.peer_in_group} floors=${floors.join(",")} home_paths=${home}`);
}
const meta = R.codex_meta.candidates.find((c) => c.name !== "baseline" && !c.warning && c.started && c.same_request_as_baseline !== false);
say(`PROBE_M3 codex metadata_warning=${meta ? "gone" : "present"} keys=${meta ? meta.keys.join(",") : "none"} baseline_warning=${R.codex_meta.candidates[0].warning}`);
const a = R.a2a;
say(`PROBE_M3 a2a sdk=${a.sdk} methods=${a.methods.join(",")} v03=${a.v03 === "ok" ? "ok" : a.superset_card_read_as ? "own_card" : "fail"} states=${a.states} bearer=${a.bearer ? "ok" : "fail"} node_http=${a.node_http}`);
say(`PROBE_M3 workerd forged_listener=${R.workerd.result}`);
say(`PROBE_M3 model ${MODEL} context_window=${R.model.context_window} max_output=${R.model.max_output}`);

// The ten P0 facts (the schema row is P0b) and their allowed outcomes, §5.
const keep = ["claude-code", "codex", "dsh"];
const piTurnsOk = R["turns-pi"].turns_ok === 3 && R["turns-pi"].recall;
const waits = HARNESSES.filter((h) => h !== "pi" || piTurnsOk).map((h) => R[`turns-${h}`].wait);
const floorsOf = (h) => R[`floors-${h}`].candidates.filter((c) => (c.tmp ? floorEnforced(c) : c.enforced)).map((c) => c.floor);
const homes = Object.fromEntries(HARNESSES.map((h) => [h, R[`home-${h}`].instr_loaded && R[`home-${h}`].skill_loaded]));
const outcomes = [
  ["follow-up turns", keep.every((h) => R[`turns-${h}`].turns_ok === 3 && R[`turns-${h}`].recall), piTurnsOk ? "all four" : "pi removed (substitution applies)"],
  ["native-call wait", waits.every((w) => w === "ok" || (/^timeout:(\d+)/.test(w) && Number(w.split(":")[1]) >= 15)), waits.join(",")],
  ["peer binding", HARNESSES.every((h) => R[`turns-${h}`].peer_in_group), HARNESSES.map((h) => `${h}=${R[`turns-${h}`].peer_in_group}`).join(",")],
  ["approval floors", floorsOf("claude-code").includes("per_tool") && floorsOf("codex").includes("escalation") && floorsOf("dsh").includes("escalation"), HARNESSES.map((h) => `${h}=${floorsOf(h).join("+") || "none"}`).join(",")],
  ["user-level paths", homes.pi || homes.dsh, HARNESSES.map((h) => `${h}=${homes[h] ? "found" : "none"}`).join(",")],
  ["workerd listener header", R.workerd.result === "dropped", R.workerd.result],
  ["native sub-agent surfacing", true, HARNESSES.map((h) => `${h}=${R[`turns-${h}`].native.rule}`).join(",")],
  ["codex metadata", !!meta, meta ? meta.keys.join(",") : "no option silences it"],
  ["a2a sdk wire", a.bearer && a.node_http && a.methods.includes("SendMessage") && a.v1_ok, `v1=${a.v1_ok} v03=${a.v03}`],
  ["deepseek-flash docs", !!(R.model.context_window && R.model.max_output), `${R.model.context_window}/${R.model.max_output}`],
];
for (const [fact, ok, value] of outcomes) say(`OUTCOME ${fact} = ${value} ${ok ? "allowed" : "OUTSIDE"}`);
const spent = readdirSync(resultsDir).filter((f) => f.endsWith(".json") && f !== "summary.json").map((f) => JSON.parse(readFileSync(join(resultsDir, f), "utf8"))).reduce((n, r) => n + (r.turns_spent ?? TURNS_BEFORE_COUNTER[r.part] ?? 0), TURNS_SUPERSEDED);
say(`TURNS this run: ${turns}; deepseek-flash turns recorded across all P0 parts: ${spent} of ${TURN_BUDGET}`);
say(`P0 OUTCOMES within plan: ${outcomes.filter((o) => o[1]).length}/${outcomes.length}`);
writeFileSync(join(resultsDir, "summary.json"), JSON.stringify({ lines, outcomes }, null, 2));
process.exit(outcomes.every((o) => o[1]) ? 0 : 1);
