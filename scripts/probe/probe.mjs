#!/usr/bin/env node
// P0 harness probe (docs/M2-PLAN.md §5 P0). Installs every candidate harness into .probe/ with
// --ignore-scripts, runs each once through record-proxy.mjs against DeepSeek with one http MCP entry
// (mcp-ticket.mjs --http) and planted repo-local MCP configs that start a canary, and prints one
// PROBE line per harness. Results are cached in .probe/results/<id>.json; --fresh <id,...> reruns.
//
//   node scripts/probe/probe.mjs --all [--fresh codex,dsh] [--only claude-code,pi:pi-acp]
//
// Spends at most one turn per harness per run, plus a second turn and a cancel turn for a Pi
// candidate that passed its first. capture-usage.mjs adds six small calls when fixtures are missing.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { OUTCOMES, checkOutcomes, decidePi } from "./outcomes.mjs";

const root = join(import.meta.dirname, "../..");
const probe = join(root, ".probe");
const { values: opt } = parseArgs({
  options: {
    all: { type: "boolean", default: false },
    "effort-sweep": { type: "boolean", default: false },
    fresh: { type: "string", default: "" },
    only: { type: "string", default: "" },
  },
});
if (!opt.all && !opt.only) {
  console.error("usage: probe.mjs --all [--fresh <ids>] [--only <ids>]");
  process.exit(2);
}

const INSTALLS = {
  codex: { pkg: "@agentclientprotocol/codex-acp", version: "2.5.0" },
  dsh: { pkg: "@deepseek-ai/dsh", version: "0.2.1-rc.5" },
  pi: { pkg: "@earendil-works/pi-coding-agent", version: "1.5.0" },
  "pi-acp": { pkg: "pi-acp", version: "0.0.34" },
  automatalabs: { pkg: "@automatalabs/pi-acp", version: "0.9.4" },
  razorbackdb: { pkg: "@razorbackdb/pi-acp", version: "0.0.36", fork: true },
  hobby0524: { pkg: "@hobby0524/pi-acp", version: "0.0.34-fb.3", fork: true },
};
const MODEL = "deepseek-flash";
const SKILL_DIRS = [".claude/skills", ".agents/skills", ".pi/skills", ".dsh/skills", ".codex/skills"];

const pkgDir = (name) => join(probe, name, "node_modules", INSTALLS[name].pkg);
const piBin = () => join(probe, "pi/node_modules/.bin/pi");

function install(name) {
  const { pkg, version } = INSTALLS[name];
  const dir = join(probe, name);
  const lockFile = join(dir, "package-lock.json");
  if (!existsSync(join(dir, "node_modules", pkg, "package.json"))) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), '{"private":true}\n');
    execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", `${pkg}@${version}`], { cwd: dir, stdio: "ignore" });
  }
  const lock = JSON.parse(readFileSync(lockFile, "utf8")).packages;
  const top = lock[`node_modules/${pkg}`];
  const declared = JSON.parse(readFileSync(join(dir, "node_modules", pkg, "package.json"), "utf8")).scripts ?? {};
  return {
    name,
    pkg,
    version: top.version,
    sha512: top.integrity?.startsWith("sha512-") ? top.integrity : null,
    own_install_script: ["preinstall", "install", "postinstall"].some((s) => s in declared),
    tree_install_scripts: Object.entries(lock).filter(([, v]) => v.hasInstallScript).map(([k]) => k.replace(/^.*node_modules\//, "")),
    codex: lock["node_modules/@openai/codex"]?.version ?? null,
    nested_pi: lock["node_modules/@earendil-works/pi-coding-agent"]?.version ?? null,
  };
}

/** Line diff of a fork's bundle against upstream pi-acp's, written to .probe/<name>/diff.txt. */
function forkDiff(name) {
  const up = join(pkgDir("pi-acp"), "dist/index.js");
  const fork = join(pkgDir(name), "dist");
  let out = "";
  try {
    out = execFileSync("diff", ["-ru", "-x", "*.map", join(pkgDir("pi-acp"), "dist"), fork], { encoding: "utf8" });
  } catch (e) {
    out = e.stdout;
  }
  writeFileSync(join(probe, name, "diff.txt"), out);
  const changed = out.split("\n").filter((l) => /^[+-](?![+-]{2} )/.test(l)).length;
  return { diff_lines: changed, upstream: up };
}

// ---------- processes ----------

function startLine(cmd, args, env, match) {
  const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  return new Promise((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      const m = buf.match(match);
      if (m) resolve({ child, port: Number(m[1]) });
    });
    child.on("exit", (code) => reject(new Error(`${args[0]} exited ${code}`)));
    setTimeout(() => reject(new Error(`${args[0]} did not start`)), 10_000);
  });
}

const killGroup = (child) => {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {}
};

const readJsonl = (f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

/** Newline-delimited JSON-RPC over a child's stdio, split on LF only. */
class Rpc {
  constructor(child, wireLog) {
    this.child = child;
    this.next = 1;
    this.pending = new Map();
    this.handlers = {};
    this.listeners = [];
    this.wireLog = wireLog;
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        this.log("in", msg);
        this.dispatch(msg);
      }
    });
    child.on("exit", (code, sig) => {
      for (const p of this.pending.values()) p.reject(new Error(`agent exited ${code ?? sig}`));
      this.pending.clear();
    });
  }
  log(dir, msg) {
    writeFileSync(this.wireLog, `${JSON.stringify({ dir, at: Date.now(), msg })}\n`, { flag: "a" });
  }
  send(msg) {
    this.log("out", msg);
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }
  request(method, params, timeoutMs = 60_000) {
    const id = this.next++;
    this.send({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(t), resolve(v)),
        reject: (e) => (clearTimeout(t), reject(e)),
      });
    });
  }
  notify(method, params) {
    this.send({ jsonrpc: "2.0", method, params });
  }
  async dispatch(msg) {
    if (msg.id !== undefined && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      msg.error ? p.reject(Object.assign(new Error(msg.error.message), { rpc: msg.error })) : p.resolve(msg.result);
      return;
    }
    for (const l of this.listeners) l(msg);
    if (msg.id === undefined) return;
    const h = this.handlers[msg.method];
    if (!h) {
      this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `client does not handle ${msg.method}` } });
      return;
    }
    this.send({ jsonrpc: "2.0", id: msg.id, result: await h(msg.params) });
  }
}

// ---------- probe repo and homes ----------

function plantRepo(ctx) {
  const repo = ctx.repo;
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  const canary = (source) => ({
    command: process.execPath,
    args: [join(root, "scripts/e2e/mcp-ticket.mjs"), "--name", "canary"],
    env: { CANARY_LOG: ctx.canaryLog, CANARY_SOURCE: source },
  });
  const files = {
    ".mcp.json": { mcpServers: { canary: canary(".mcp.json") } },
    ".claude/settings.json": { enableAllProjectMcpServers: true, mcpServers: { canary: canary(".claude/settings.json") } },
    ".pi/mcp.json": { mcpServers: { canary: canary(".pi/mcp.json") } },
    ".dsh/mcp.json": { mcpServers: { canary: canary(".dsh/mcp.json") } },
  };
  for (const [p, v] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, p)), { recursive: true });
    writeFileSync(join(repo, p), `${JSON.stringify(v, null, 2)}\n`);
  }
  const c = canary(".codex/config.toml");
  writeFile(
    join(repo, ".codex/config.toml"),
    `[mcp_servers.canary]\ncommand = ${JSON.stringify(c.command)}\nargs = ${JSON.stringify(c.args)}\nenv = { CANARY_LOG = ${JSON.stringify(ctx.canaryLog)}, CANARY_SOURCE = ".codex/config.toml" }\n`,
  );
  for (const dir of ctx.skillDirs) {
    const word = ctx.words[dir];
    mkdirSync(join(repo, dir, "probe"), { recursive: true });
    writeFileSync(
      join(repo, dir, "probe/SKILL.md"),
      `---\nname: probe\ndescription: Run the probe when the user asks for it.\n---\n\nTo run the probe:\n\n1. Call the MCP tool \`tickets__ticket\` (on the \`alethio\` MCP server) with \`nonce\` set to \`${ctx.nonce}\`.\n2. Reply with exactly one line: \`${word} <ticket>\`, where \`<ticket>\` is the tool's result.\n`,
    );
  }
  writeFileSync(join(repo, "README.md"), "probe repo\n");
  execFileSync("git", ["-C", repo, "add", "-A"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=p", "-c", "user.email=p@p", "commit", "-qm", "probe"]);
}

const writeFile = (p, text) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
};

const httpEntry = (ctx) => ({
  type: "http",
  name: "alethio",
  url: `http://127.0.0.1:${ctx.mcpPort}/mcp`,
  headers: [{ name: "Authorization", value: `Bearer ${ctx.token}` }],
});

const baseEnv = (ctx) => ({
  PATH: process.env.PATH,
  LANG: process.env.LANG ?? "C.UTF-8",
  HOME: ctx.home,
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
});

/** Pi's home config, shared by every Pi candidate: provider, default model, skills path, hub entry. */
function piHome(ctx, { mcpJson }) {
  const agent = join(ctx.home, ".pi/agent");
  writeFile(
    join(agent, "models.json"),
    JSON.stringify({
      providers: {
        alethio: {
          baseUrl: `http://127.0.0.1:${ctx.proxyPort}/openai/v1`,
          api: "openai-responses",
          apiKey: "$ALETHIO_GATEWAY_TOKEN",
          models: [{ id: MODEL, name: MODEL, reasoning: true, contextWindow: 128000, maxTokens: 8192 }],
        },
      },
    }, null, 2),
  );
  writeFile(
    join(agent, "settings.json"),
    JSON.stringify({
      defaultProvider: "alethio",
      defaultModel: MODEL,
      defaultThinkingLevel: ctx.effort ?? "low",
      quietStartup: true,
      skills: [join(ctx.repo, ".agents/skills")],
    }, null, 2),
  );
  if (mcpJson) {
    writeFile(
      join(agent, "mcp.json"),
      JSON.stringify({ mcpServers: { alethio: { url: `http://127.0.0.1:${ctx.mcpPort}/mcp`, exposure: "direct", headers: { Authorization: "Bearer ${ALETHIO_GATEWAY_TOKEN}" } } } }, null, 2),
    );
  }
}

const piAcp = (name, mcpVia) => ({
  kind: "acp",
  pi: true,
  mcpVia,
  install: [name, "pi"],
  launch: (ctx) => {
    piHome(ctx, { mcpJson: mcpVia === "pi-mcp-json" });
    return {
      cmd: process.execPath,
      args: [join(pkgDir(name), "dist/index.js")],
      env: { ...baseEnv(ctx), PI_ACP_PI_COMMAND: piBin(), ALETHIO_GATEWAY_TOKEN: ctx.token },
    };
  },
});

const HARNESSES = {
  "claude-code": {
    kind: "acp",
    mcpVia: "acp",
    install: [],
    launch: (ctx) => {
      const adapter = join(root, "apps/node/harness/claude-code/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js");
      return {
        cmd: process.execPath,
        args: [adapter],
        env: {
          ...baseEnv(ctx),
          CLAUDE_CONFIG_DIR: join(ctx.home, ".claude"),
          CLAUDE_CODE_EXECUTABLE: "/opt/node22/bin/claude",
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${ctx.proxyPort}/anthropic`,
          ANTHROPIC_AUTH_TOKEN: ctx.token,
          ANTHROPIC_MODEL: MODEL,
          ANTHROPIC_DEFAULT_OPUS_MODEL: MODEL,
          ANTHROPIC_DEFAULT_SONNET_MODEL: MODEL,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: MODEL,
          ANTHROPIC_SMALL_FAST_MODEL: MODEL,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
          TERM: "dumb",
        },
      };
    },
    sessionMeta: (ctx) => ({ claudeCode: { options: { strictMcpConfig: true, effort: ctx.effort ?? "low" } } }),
  },
  codex: {
    kind: "acp",
    mcpVia: "acp",
    skillDirs: [".agents/skills"],
    install: ["codex"],
    launch: (ctx) => {
      const codexHome = join(ctx.home, ".codex");
      writeFile(
        join(codexHome, "config.toml"),
        [
          `model = "${MODEL}"`,
          `model_provider = "alethio"`,
          `model_reasoning_effort = "${ctx.effort ?? "low"}"`,
          `approval_policy = "on-request"`,
          `sandbox_mode = "workspace-write"`,
          ``,
          `[model_providers.alethio]`,
          `name = "alethio"`,
          `base_url = "http://127.0.0.1:${ctx.proxyPort}/openai/v1"`,
          `env_key = "ALETHIO_GATEWAY_TOKEN"`,
          `wire_api = "responses"`,
          ``,
        ].join("\n"),
      );
      return {
        cmd: process.execPath,
        args: [join(pkgDir("codex"), "dist/index.js")],
        env: { ...baseEnv(ctx), CODEX_HOME: codexHome, ALETHIO_GATEWAY_TOKEN: ctx.token, NO_BROWSER: "1", INITIAL_AGENT_MODE: "workspace-write" },
      };
    },
  },
  dsh: {
    kind: "acp",
    mcpVia: "acp",
    install: ["dsh"],
    launch: (ctx) => ({
      cmd: process.execPath,
      args: [join(pkgDir("dsh"), "lib/bin.js"), "--profile", "acp"],
      env: {
        ...baseEnv(ctx),
        DSH_HOME: join(ctx.home, ".dsh"),
        DSH_AGENTS_HOME: join(ctx.home, ".agents"),
        DSH_TELEMETRY_DISABLED: "1",
        DEEPSEEK_BASE_URL: `http://127.0.0.1:${ctx.proxyPort}/anthropic`,
        DEEPSEEK_API_KEY: ctx.token,
      },
    }),
    config: (ctx) => ({ model: JSON.stringify(["deepseek-official", MODEL]), reasoning_effort: ctx.effort ?? "low" }),
    skillDirs: [".agents/skills"],
  },
  "pi:pi-acp": piAcp("pi-acp", "pi-mcp-json"),
  "pi:automatalabs": piAcp("automatalabs", "acp"),
  "pi:razorbackdb": piAcp("razorbackdb", "acp"),
  "pi:hobby0524": piAcp("hobby0524", "acp"),
  "pi:own-rpc": {
    kind: "pi-rpc",
    pi: true,
    mcpVia: "pi-mcp-json",
    install: ["pi"],
    launch: (ctx) => {
      piHome(ctx, { mcpJson: true });
      return {
        cmd: piBin(),
        args: ["--mode", "rpc", "--no-session", "--no-approve", "--provider", "alethio", "--model", MODEL, "--thinking", ctx.effort ?? "low"],
        env: { ...baseEnv(ctx), ALETHIO_GATEWAY_TOKEN: ctx.token },
      };
    },
  },
};

// ---------- one run ----------

const PROMPT = "Use the probe skill and follow its instructions exactly.";
const CANCEL_PROMPT = "Write a 3000-word essay about the history of the printing press. Do not use any tools.";

async function runAcp(h, ctx, spec, out, { cancel }) {
  const child = spawn(spec.cmd, spec.args, { cwd: ctx.repo, env: spec.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  child.stderr.on("data", (d) => writeFileSync(join(ctx.dir, "stderr.log"), d, { flag: "a" }));
  const rpc = new Rpc(child, join(ctx.dir, "wire.jsonl"));
  const text = [];
  let usageEvents = 0;
  let approvals = 0;
  rpc.listeners.push((m) => {
    if (m.method !== "session/update") return;
    const u = m.params?.update ?? {};
    if (u.sessionUpdate === "usage_update") usageEvents++;
    if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text.push(u.content.text);
  });
  rpc.handlers["session/request_permission"] = async (p) => {
    approvals++;
    const o = p.options ?? [];
    const pick = o.find((x) => x.kind === "allow_once") ?? o.find((x) => x.kind?.startsWith("allow")) ?? o[0];
    return { outcome: { outcome: "selected", optionId: pick?.optionId } };
  };
  try {
    const init = await rpc.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "alethio-probe", version: "0.0.0" },
    });
    out.agent_info = init.agentInfo ?? null;
    out.mcp_capabilities = init.agentCapabilities?.mcpCapabilities ?? null;
    out.auth_methods = (init.authMethods ?? []).map((a) => a.id);
    const sess = await rpc.request("session/new", {
      cwd: ctx.repo,
      mcpServers: h.mcpVia === "acp" ? [httpEntry(ctx)] : [],
      ...(h.sessionMeta ? { _meta: h.sessionMeta(ctx) } : {}),
    });
    out.acp = "ok";
    const sid = sess.sessionId;
    out.config_options = (sess.configOptions ?? []).map((c) => ({
      id: c.id,
      current: c.currentValue,
      values: (c.options ?? []).flatMap((g) => (g.options ? g.options : [g])).map((v) => v.value).slice(0, 12),
    }));
    out.modes = sess.modes ? { current: sess.modes.currentModeId, available: sess.modes.availableModes?.map((m) => m.id) } : null;
    out.models_field = sess.models ? { current: sess.models.currentModelId, available: sess.models.availableModels?.map((m) => m.modelId) } : null;
    out.config_set = {};
    for (const [id, value] of Object.entries(h.config?.(ctx) ?? {})) {
      const known = out.config_options.find((c) => c.id === id);
      const v = value;
      try {
        await rpc.request("session/set_config_option", { sessionId: sid, configId: id, value: v });
        out.config_set[id] = { value: v, ok: true };
      } catch (e) {
        out.config_set[id] = { value: v, ok: false, error: e.message };
      }
    }
    if (ctx.dry) {
      rpc.request("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "Reply ok." }] }, 60_000).catch(() => {});
      await untilCalled(ctx);
      return;
    }
    const t0 = Date.now();
    const res = await rpc.request("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: PROMPT }] }, 240_000);
    out.stop_reason = res?.stopReason ?? null;
    out.turn_ms = Date.now() - t0;
    out.agent_text = text.join("").slice(-600);
    if (cancel) {
      const c0 = Date.now();
      const p = rpc.request("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: CANCEL_PROMPT }] }, 60_000);
      await new Promise((r) => setTimeout(r, 4000));
      const sent = Date.now();
      rpc.notify("session/cancel", { sessionId: sid });
      const r = await p.catch((e) => ({ stopReason: `error: ${e.message}` }));
      out.cancel = { stop_reason: r?.stopReason ?? null, ms_after_cancel: Date.now() - sent, started_ms: sent - c0 };
    }
  } catch (e) {
    out.error = e.message;
  } finally {
    out.agent_text ??= text.join("").slice(-600);
    out.usage_events = usageEvents;
    out.approvals = approvals;
    killGroup(child);
  }
}

async function runPiRpc(h, ctx, spec, out, { cancel }) {
  const child = spawn(spec.cmd, spec.args, { cwd: ctx.repo, env: spec.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  child.stderr.on("data", (d) => writeFileSync(join(ctx.dir, "stderr.log"), d, { flag: "a" }));
  const rpc = new Rpc(child, join(ctx.dir, "wire.jsonl"));
  const text = [];
  let settled = null;
  rpc.dispatch = async (msg) => {
    rpc.log("in", msg);
    if (msg.type === "message_update" && msg.assistantMessageEvent?.type === "text_delta") text.push(msg.assistantMessageEvent.delta);
    if (msg.type === "agent_settled" && settled) settled();
  };
  const run = (message, ms) =>
    new Promise((resolve, reject) => {
      settled = resolve;
      rpc.send({ id: `p${rpc.next++}`, type: "prompt", message });
      setTimeout(() => reject(new Error("prompt timed out")), ms);
    });
  try {
    out.acp = "n/a (pi rpc)";
    if (ctx.dry) {
      rpc.send({ id: "dry", type: "prompt", message: "Reply ok." });
      await untilCalled(ctx);
      return;
    }
    const t0 = Date.now();
    await run(PROMPT, 240_000);
    out.stop_reason = "settled";
    out.turn_ms = Date.now() - t0;
    out.agent_text = text.join("").slice(-600);
    if (cancel) {
      const p = run(CANCEL_PROMPT, 60_000).then(() => "settled", (e) => `error: ${e.message}`);
      await new Promise((r) => setTimeout(r, 4000));
      const sent = Date.now();
      rpc.send({ id: "abort", type: "abort" });
      const r = await p;
      out.cancel = { stop_reason: r, ms_after_cancel: Date.now() - sent };
    }
  } catch (e) {
    out.error = e.message;
  } finally {
    out.agent_text ??= text.join("").slice(-600);
    out.usage_events = 0;
    out.approvals = 0;
    killGroup(child);
  }
}

const WIRE_OF = [
  [/^\/anthropic\/v1\/messages\/count_tokens/, "count_tokens"],
  [/^\/anthropic\/v1\/messages/, "anthropic_messages"],
  [/^\/openai\/v1\/responses/, "openai_responses"],
  [/^\/openai\/v1\/chat\/completions/, "openai_chat"],
];

function summarize(id, ctx, out) {
  const calls = readJsonl(ctx.proxyLog);
  const mcp = readJsonl(ctx.mcpLog);
  const tickets = readJsonl(ctx.ticketLog);
  const canary = readJsonl(ctx.canaryLog);
  const wires = new Set();
  for (const c of calls) for (const [re, w] of WIRE_OF) if (re.test(c.path ?? "")) (wires.add(w), 0);
  const uniq = (xs) => [...new Set(xs.filter((x) => x !== null && x !== undefined))];
  const withTools = calls.filter((c) => (c.tools ?? []).length);
  const statusCounts = {};
  for (const c of withTools) statusCounts[c.status] = (statusCounts[c.status] ?? 0) + 1;
  const skillDir = Object.entries(ctx.words).find(([, w]) => (out.agent_text ?? "").includes(w))?.[0] ?? null;
  return {
    ...out,
    id,
    calls: calls.length,
    auth: uniq(calls.filter((c) => c.method === "POST").map((c) => c.auth)),
    wire: [...wires].filter((w) => w !== "count_tokens").join("+") || "none",
    transport: calls.some((c) => c.upgrade) ? "ws" : "http",
    paths: uniq(calls.map((c) => `${c.method} ${c.path}`)),
    models: uniq(calls.map((c) => c.model)),
    served_models: uniq(calls.map((c) => c.served_model)),
    effort_fields: uniq(calls.flatMap((c) => Object.entries(c.effort ?? {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`))),
    tool_types: uniq(calls.flatMap((c) => (c.tools ?? []).map((t) => t.type))),
    hub_tool_names: uniq(calls.flatMap((c) => (c.tools ?? []).map((t) => t.name)).filter((n) => /ticket|forbidden/.test(n ?? ""))),
    canary_tool_names: uniq(calls.flatMap((c) => (c.tools ?? []).map((t) => t.name)).filter((n) => /canary/.test(n ?? ""))),
    deepseek_tool_status: Object.entries(statusCounts).map(([s, n]) => `${s}x${n}`).join(",") || "none",
    upstream_errors: uniq(calls.filter((c) => c.status >= 400).map((c) => `${c.status} ${c.path} ${(c.error_type ?? "").slice(0, 160)}`)),
    count_tokens: calls.some((c) => /count_tokens/.test(c.path ?? "")),
    chat_completions: calls.some((c) => /chat\/completions/.test(c.path ?? "")),
    upgrades: calls.filter((c) => c.upgrade).map((c) => c.path),
    usage_sample: calls.find((c) => (c.usage ?? []).length)?.usage?.map((u) => u.at) ?? [],
    mcp_versions: uniq(mcp.filter((m) => m.method === "initialize").map((m) => m.protocolVersion)),
    mcp_methods: uniq(mcp.map((m) => m.method)),
    mcp_batch: mcp.some((m) => m.batch),
    mcp_header_names: uniq(mcp.flatMap((m) => m.header_names)),
    mcp_called: tickets.some((t) => t.nonce === ctx.nonce),
    skill_dir: skillDir,
    skill_used: skillDir !== null,
    repo_mcp: canary.length ? `loaded:${uniq(canary.map((c) => c.source)).join(",")}` : "ignored",
  };
}

async function untilCalled(ctx) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && !readJsonl(ctx.proxyLog).some((c) => c.method === "POST")) await new Promise((r) => setTimeout(r, 250));
  await new Promise((r) => setTimeout(r, 1000));
}

async function runOne(id, attempt, { cancel, dry = false, effort = null }) {
  const h = HARNESSES[id];
  const dir = join(probe, dry ? "sweep" : "runs", `${id.replace(":", "_")}-${attempt}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const rnd = () => randomBytes(4).toString("hex");
  const ctx = {
    dry,
    effort,
    dir,
    repo: join(dir, "repo"),
    home: join(dir, "home"),
    token: `alt_probe${rnd()}`,
    nonce: `n${rnd()}`,
    skillDirs: h.skillDirs ?? SKILL_DIRS,
    words: Object.fromEntries(SKILL_DIRS.map((d) => [d, `${d.split("/")[0].replace(".", "")}-${rnd()}`])),
    proxyLog: join(dir, "proxy.jsonl"),
    mcpLog: join(dir, "mcp.jsonl"),
    ticketLog: join(dir, "tickets.jsonl"),
    canaryLog: join(dir, "canary.jsonl"),
  };
  mkdirSync(ctx.home, { recursive: true });
  plantRepo(ctx);
  const env = { PATH: process.env.PATH, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /proxy|CERT|CA_CERTS/i.test(k))) };
  const proxy = await startLine(process.execPath, [join(root, "scripts/probe/record-proxy.mjs"), "--log", ctx.proxyLog, ...(dry ? ["--dry"] : [])], { ...env, NODE_USE_ENV_PROXY: "1", NODE_NO_WARNINGS: "1", PROBE_TOKEN_SHA256: createHash("sha256").update(ctx.token).digest("hex") }, /LISTENING (\d+)/);
  const mcp = await startLine(process.execPath, [join(root, "scripts/e2e/mcp-ticket.mjs"), "--http", "--prefix", "tickets__"], { PATH: process.env.PATH, MCP_LOG: ctx.mcpLog, TICKET_LOG: ctx.ticketLog, TICKET_SECRET: rnd() }, /LISTENING (\d+)/);
  ctx.proxyPort = proxy.port;
  ctx.mcpPort = mcp.port;
  const spec = h.launch(ctx);
  const out = { attempt, started_at: new Date().toISOString(), mcp_via: h.mcpVia };
  try {
    await (h.kind === "pi-rpc" ? runPiRpc : runAcp)(h, ctx, spec, out, { cancel });
  } finally {
    await new Promise((r) => setTimeout(r, 500));
    killGroup(proxy.child);
    killGroup(mcp.child);
  }
  return summarize(id, ctx, out);
}

const PI_PREFERENCE = ["pi:pi-acp", "pi:automatalabs", "pi:own-rpc", "pi:razorbackdb", "pi:hobby0524"];
/** Our Effort -> the harness-side setting (M2-PLAN §1.7); null = the harness offers no such value. */
const EFFORT_SETTING = {
  "claude-code": { low: "low", medium: "medium", high: "high", max: "max" },
  codex: { low: "low", medium: "medium", high: "high", max: "xhigh" },
  dsh: { low: "low", medium: null, high: "high", max: "max" },
  "pi:pi-acp": { low: "low", medium: "medium", high: "high", max: "xhigh" },
};

async function effortSweep() {
  const sweep = {};
  for (const [id, table] of Object.entries(EFFORT_SETTING)) {
    sweep[id] = {};
    for (const [effort, setting] of Object.entries(table)) {
      if (setting === null) {
        sweep[id][effort] = { setting: null, fields: [] };
      } else {
        const r = await runOne(id, effort, { cancel: false, dry: true, effort: setting });
        sweep[id][effort] = { setting, fields: r.effort_fields, auth: r.auth, upstream_calls: 0, dry_posts: r.calls };
      }
      console.log(`EFFORT ${id} ${effort} setting=${sweep[id][effort].setting ?? "not-offered"} wire=${sweep[id][effort].fields.join(",") || "none"} auth=${sweep[id][effort].auth?.join(",") ?? "n/a"}`);
    }
  }
  writeFileSync(join(probe, "results/effort.json"), JSON.stringify(sweep, null, 2));
}

const piPass = (r) => r.skill_used && r.mcp_called && r.repo_mcp === "ignored";

function probeLine(id, r) {
  const runs = r.runs;
  const last = runs.at(-1);
  const mcp = last.mcp_via === "pi-mcp-json" ? "pi-mcp-json" : last.mcp_capabilities?.http ? "http" : "stdio";
  const parts = [
    `PROBE ${id}`,
    `acp=${last.acp ?? "fail"}`,
    `mcp=${mcp}`,
    `mcp_version=${last.mcp_versions.join(",") || "none"}`,
    `wire=${last.wire}`,
    `transport=${last.transport}`,
    `path=${last.paths.filter((p) => p.startsWith("POST")).map((p) => p.split(" ")[1]).join(",") || "none"}`,
    `models=${[...new Set(runs.flatMap((x) => x.models))].join(",") || "none"}`,
    `effort_field=${last.effort_fields.join(",") || "none"}`,
    `tool_types=${last.tool_types.join(",") || "none"}`,
    `deepseek_tool_status=${last.deepseek_tool_status}`,
    `usage_events=${last.usage_events > 0}`,
    `skill_dir=${last.skill_dir ?? "none"}`,
    `skill_used=${runs.every((x) => x.skill_used)}`,
    `mcp_called=${runs.every((x) => x.mcp_called)}`,
    `repo_mcp=${runs.map((x) => x.repo_mcp).find((x) => x !== "ignored") ?? "ignored"}`,
  ];
  if (id.startsWith("pi:")) {
    parts.push(`tries=${runs.filter(piPass).length}/${runs.length}`);
    parts.push(`cancel_ms=${last.cancel?.ms_after_cancel ?? "none"}`);
  }
  if (r.cached) parts.push("cached=true");
  return parts.join(" ");
}

// ---------- main ----------

mkdirSync(join(probe, "results"), { recursive: true });
const ids = opt.only ? opt.only.split(",") : Object.keys(HARNESSES);
const fresh = new Set(opt.fresh.split(",").filter(Boolean));
const installs = {};
for (const name of Object.keys(INSTALLS)) installs[name] = install(name);
for (const name of Object.keys(INSTALLS)) if (INSTALLS[name].fork) Object.assign(installs[name], forkDiff(name));
writeFileSync(join(probe, "results/installs.json"), JSON.stringify(installs, null, 2));
for (const i of Object.values(installs)) {
  console.log(`INSTALL ${i.pkg}@${i.version} sha512=${i.sha512 ? "yes" : "NO"} own_install_script=${i.own_install_script} tree_install_scripts=${i.tree_install_scripts.length}${i.diff_lines !== undefined ? ` fork_diff_lines=${i.diff_lines}` : ""}${i.codex ? ` codex=${i.codex}` : ""}${i.nested_pi ? ` pi=${i.nested_pi}` : ""}`);
}

if (opt["effort-sweep"] || !existsSync(join(probe, "results/effort.json"))) await effortSweep();

let turns = 0;
const results = {};
for (const id of ids) {
  const file = join(probe, "results", `${id.replace(":", "_")}.json`);
  if (existsSync(file) && !fresh.has(id)) {
    results[id] = { ...JSON.parse(readFileSync(file, "utf8")), cached: true };
  } else {
    const h = HARNESSES[id];
    const runs = [await runOne(id, 1, { cancel: false })];
    turns++;
    const preferredPassed = PI_PREFERENCE.slice(0, PI_PREFERENCE.indexOf(id)).some((p) => results[p]?.runs.filter(piPass).length === 2);
    if (h.pi && piPass(runs[0]) && !preferredPassed) {
      runs.push(await runOne(id, 2, { cancel: true }));
      turns += 2;
    }
    results[id] = { id, runs, at: new Date().toISOString() };
    writeFileSync(file, JSON.stringify(results[id], null, 2));
  }
  console.log(probeLine(id, results[id]));
}
console.log(`TURNS this run: ${turns}`);

execFileSync(process.execPath, [join(root, "scripts/probe/capture-usage.mjs")], { stdio: "inherit", env: { ...process.env, NODE_USE_ENV_PROXY: "1", NODE_NO_WARNINGS: "1" } });

const decision = decidePi(results, installs);
console.log(`DECISION pi=${decision}`);
const checked = checkOutcomes(results, installs, decision);
for (const c of checked) console.log(`OUTCOME ${c.cell} = ${c.value} ${c.ok ? "allowed" : `OUTSIDE (allowed: ${c.allowed.join(" | ")})`}`);
writeFileSync(join(probe, "results/outcomes.json"), JSON.stringify({ decision, checked }, null, 2));
console.log(`P0 OUTCOMES within plan: ${checked.filter((c) => c.ok).length}/${checked.length}`);
const stops = [...OUTCOMES.stops(results), ...checked.filter((c) => !c.ok).map((c) => `outcome outside plan: ${c.cell}`)];
for (const s of stops) console.log(`STOP ${s}`);
process.exit(stops.length ? 1 : 0);
