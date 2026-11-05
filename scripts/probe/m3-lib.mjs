// Shared pieces of the M3 probe: an ACP client over a harness's stdio, an in-process MCP stand-in
// for the hub, the four harness launch configs (mirroring apps/node/src/launch.rs), and a /proc
// scanner that resolves each loopback connection to the process and process group that opened it.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";

export const root = join(import.meta.dirname, "../..");
export const MODEL = "deepseek-flash";

export const writeFile = (p, text) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
};
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function startLine(cmd, args, env, match) {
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

export const killGroup = (child) => {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {}
};

/** Newline-delimited JSON-RPC over a child's stdio. */
export class Rpc {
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
      this.exited = code ?? sig;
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

/**
 * The hub stand-in: Streamable HTTP, JSON responses, no SSE. `tools` is a list of
 * `{ name, description, inputSchema, call(args) -> Promise<result> }`. Every message and every
 * tools/call (with when the client hung up, if it did) goes to `log`.
 */
export async function startMcp({ tools, log }) {
  const calls = [];
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
    } catch {
      body = null;
    }
    const at = Date.now();
    if (req.method !== "POST") {
      log({ at, http_method: req.method });
      res.writeHead(405).end();
      return;
    }
    const msgs = Array.isArray(body) ? body : [body];
    const out = [];
    for (const m of msgs) {
      if (!m || typeof m !== "object") continue;
      log({ at, method: m.method ?? null, protocolVersion: m.params?.protocolVersion ?? null, tool: m.params?.name ?? null, batch: Array.isArray(body), remotePort: req.socket.remotePort });
      if (m.id === undefined) continue;
      const reply = (result) => out.push({ jsonrpc: "2.0", id: m.id, result });
      const fail = (code, message) => out.push({ jsonrpc: "2.0", id: m.id, error: { code, message } });
      if (m.method === "initialize") {
        reply({ protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "alethio", version: "0.0.0" } });
      } else if (m.method === "ping") {
        reply({});
      } else if (m.method === "tools/list") {
        reply({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      } else if (m.method === "tools/call") {
        const t = tools.find((x) => x.name === m.params?.name);
        const call = { at, name: m.params?.name, args: m.params?.arguments ?? null, closed_after_ms: null, answered_after_ms: null };
        calls.push(call);
        req.socket.once("close", () => {
          if (call.answered_after_ms === null) call.closed_after_ms = Date.now() - at;
        });
        if (!t) fail(-32602, `unknown tool ${m.params?.name}`);
        else {
          try {
            reply(await t.call(m.params?.arguments ?? {}, call));
          } catch (e) {
            reply({ isError: true, content: [{ type: "text", text: String(e.message) }] });
          }
        }
        call.answered_after_ms = Date.now() - at;
        call.socket_open = !res.destroyed && !req.socket.destroyed;
      } else {
        fail(-32601, `Method not found: ${m.method}`);
      }
    }
    if (!out.length) {
      res.writeHead(202).end();
      return;
    }
    if (res.destroyed) return;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(body) ? out : out[0]));
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  return { port: http.address().port, calls, close: () => new Promise((r) => http.close(r)) };
}

// ---------- /proc peer resolution ----------

function parseNetTcp(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .slice(1)
    .filter(Boolean)
    .map((l) => l.trim().split(/\s+/))
    .map((f) => ({ local: parseInt(f[1].split(":")[1], 16), remote: parseInt(f[2].split(":")[1], 16), st: f[3], inode: f[9] }));
}

const pgrpOf = (pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
  } catch {
    return null;
  }
};
const cmdOf = (pid) => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).slice(0, 2).map((x) => x.split("/").at(-1)).join(" ");
  } catch {
    return null;
  }
};

/** Polls /proc every 300 ms; every ESTABLISHED client socket to one of `ports` is resolved once. */
export function watchPeers(ports) {
  const seen = new Map();
  const tick = () => {
    const want = new Map();
    for (const s of [...parseNetTcp("/proc/net/tcp"), ...parseNetTcp("/proc/net/tcp6")]) {
      if (s.st === "01" && ports.includes(s.remote) && !seen.has(s.inode)) want.set(s.inode, s);
    }
    if (!want.size) return;
    for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
      let fds;
      try {
        fds = readdirSync(`/proc/${pid}/fd`);
      } catch {
        continue;
      }
      for (const fd of fds) {
        let link;
        try {
          link = readlinkSync(`/proc/${pid}/fd/${fd}`);
        } catch {
          continue;
        }
        const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
        if (inode && want.has(inode) && !seen.has(inode)) {
          const s = want.get(inode);
          seen.set(inode, { port: s.remote, pid: Number(pid), pgrp: pgrpOf(pid), cmd: cmdOf(pid) });
        }
      }
    }
  };
  const timer = setInterval(tick, 300);
  return { stop: () => (clearInterval(timer), tick(), [...seen.values()]) };
}

// ---------- harness launch configs (apps/node/src/launch.rs) ----------

const nm = (h, pkg) => join(root, "apps/node/harness", h, "node_modules", pkg);
const tomlStr = (v) => JSON.stringify(v);

export function baseEnv(home) {
  const env = { PATH: process.env.PATH, LANG: process.env.LANG ?? "C.UTF-8", HOME: home, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };
  for (const k of ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"]) if (process.env[k]) env[k] = process.env[k];
  return env;
}

export function codexToml({ local, effort, extra = [] }) {
  return [
    `model = "${MODEL}"`,
    `model_provider = "alethio"`,
    ...(effort ? [`model_reasoning_effort = "${effort}"`] : []),
    `approval_policy = "on-request"`,
    `sandbox_mode = "workspace-write"`,
    ...extra,
    ``,
    `[model_providers.alethio]`,
    `name = "alethio"`,
    `base_url = ${tomlStr(`${local}/openai/v1`)}`,
    `env_key = "ALETHIO_GATEWAY_TOKEN"`,
    `wire_api = "responses"`,
    ``,
    `[features]`,
    `shell_snapshot = false`,
    ``,
  ].join("\n");
}

/**
 * One harness launch. `ctx`: { home, cwd, local (gateway origin), mcpUrl, token, effort, codexExtra, codexToml }.
 * Returns { cmd, args, env, mcpServers (for session/new), meta, config: [[id, value]], homeFiles: [[rel, text]] }.
 */
export const HARNESS = {
  "claude-code": (c) => ({
    cmd: process.execPath,
    args: [join(nm("claude-code", "@agentclientprotocol/claude-agent-acp"), "dist/index.js")],
    env: {
      ...baseEnv(c.home),
      CLAUDE_CONFIG_DIR: join(c.home, ".claude"),
      CLAUDE_CODE_EXECUTABLE: "/opt/node22/bin/claude",
      ANTHROPIC_BASE_URL: `${c.local}/anthropic`,
      ANTHROPIC_AUTH_TOKEN: c.token,
      ANTHROPIC_MODEL: MODEL,
      ANTHROPIC_DEFAULT_OPUS_MODEL: MODEL,
      ANTHROPIC_DEFAULT_SONNET_MODEL: MODEL,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: MODEL,
      ANTHROPIC_SMALL_FAST_MODEL: MODEL,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      TERM: "dumb",
    },
    mcpServers: [httpEntry(c)],
    meta: { claudeCode: { options: { strictMcpConfig: true, effort: c.effort ?? "low" } } },
    config: [["mode", c.claudeMode ?? "default"]],
    homeFiles: [],
  }),
  codex: (c) => ({
    cmd: process.execPath,
    args: [join(nm("codex", "@agentclientprotocol/codex-acp"), "dist/index.js")],
    env: { ...baseEnv(c.home), CODEX_HOME: join(c.home, ".codex"), ALETHIO_GATEWAY_TOKEN: c.token, NO_BROWSER: "1", INITIAL_AGENT_MODE: c.codexMode ?? "workspace-write" },
    mcpServers: [httpEntry(c)],
    meta: null,
    config: [],
    homeFiles: [[".codex/config.toml", c.codexToml ?? codexToml({ local: c.local, effort: c.effort ?? "low", extra: c.codexExtra ?? [] })]],
  }),
  dsh: (c) => ({
    cmd: process.execPath,
    args: [join(nm("dsh", "@deepseek-ai/dsh"), "lib/bin.js"), "--profile", "acp"],
    env: {
      ...baseEnv(c.home),
      DSH_HOME: join(c.home, ".dsh"),
      DSH_AGENTS_HOME: join(c.home, ".agents"),
      DSH_TELEMETRY_DISABLED: "1",
      DEEPSEEK_BASE_URL: `${c.local}/anthropic`,
      DEEPSEEK_API_KEY: c.token,
    },
    mcpServers: [httpEntry(c)],
    meta: null,
    config: [
      ["model", JSON.stringify(["deepseek-official", MODEL])],
      ["reasoning_effort", c.effort ?? "low"],
    ],
    homeFiles: [],
  }),
  pi: (c) => ({
    cmd: process.execPath,
    args: [join(nm("pi", "pi-acp"), "dist/index.js")],
    env: { ...baseEnv(c.home), PI_ACP_PI_COMMAND: join(root, "apps/node/harness/pi/node_modules/.bin/pi"), ALETHIO_GATEWAY_TOKEN: c.token },
    mcpServers: [],
    meta: null,
    config: [],
    homeFiles: [
      [".pi/agent/models.json", JSON.stringify({ providers: { alethio: { baseUrl: `${c.local}/openai/v1`, api: "openai-responses", apiKey: "$ALETHIO_GATEWAY_TOKEN", models: [{ id: MODEL, name: MODEL, reasoning: true, contextWindow: 128000, maxTokens: 8192 }] } } }, null, 2)],
      [".pi/agent/settings.json", JSON.stringify({ defaultProvider: "alethio", defaultModel: MODEL, defaultThinkingLevel: c.effort ?? "low", quietStartup: true, skills: c.piSkills ?? [join(c.cwd, ".agents/skills")] }, null, 2)],
      [".pi/agent/mcp.json", JSON.stringify({ mcpServers: { alethio: { url: c.mcpUrl, exposure: "direct", headers: { Authorization: "Bearer ${ALETHIO_GATEWAY_TOKEN}" } } } }, null, 2)],
    ],
  }),
};

function httpEntry(c) {
  return { type: "http", name: "alethio", url: c.mcpUrl, headers: [{ name: "Authorization", value: `Bearer ${c.token}` }] };
}

/** The tool names a harness exposes for a hub tool `<server>__<tool>` (M2 P0). */
export const exposed = (harness, tool) => (harness === "codex" ? `${tool} (in the mcp__alethio namespace)` : `mcp__alethio__${tool}`);
