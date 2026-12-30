// M2 acceptance (docs/M2-PLAN.md §6): one task, the stamp skill and the tickets MCP server on
// every harness, through the node's gateway and hub, driven from a phone-sized Chromium against
// real workerd, the release node binary, real harness processes and DeepSeek deepseek-flash.
// Run it through scripts/e2e-m2.sh, which builds, takes the lock and passes the run dir.
//
//   node scripts/e2e/m2.mjs --run <dir> --node-bin <path> [--harnesses claude-code,codex,dsh,pi] [--only s,h,d] [--log]
//
// Prints OBSERVE lines and ends with `VERDICT: PASS|FAIL|INCONCLUSIVE <reason>`.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { ControlPlane, Node, git, groupMembers, root, sleep, sqlite } from "./lib.mjs";

const { values: opt } = parseArgs({
  options: {
    run: { type: "string" },
    "node-bin": { type: "string" },
    harnesses: { type: "string", default: "claude-code,codex,dsh,pi" },
    only: { type: "string", default: "s,h,d" },
    log: { type: "boolean", default: false },
  },
});
const RUN = opt.run;
const PORT = Number(process.env.E2E_M2_PORT ?? 8805);
const HARNESSES = opt.harnesses.split(",");
const ONLY = new Set(opt.only.split(","));
const MODEL = "deepseek-flash";
const SERVED_FLASH = "deepseek-flash";
const TURN_WAIT_MS = 240_000;
const TICKET_WAIT_MS = 180_000;
const SPEND_CEILING = 20_000_000;

// ---------- constants transcribed from the plan, never imported from apps/node ----------

/** Native skill and instruction paths per harness (M2 §1.7 as P0 settled it). */
const NATIVE = {
  "claude-code": { skill: ".claude/skills/stamp/SKILL.md", instructions: "CLAUDE.md" },
  codex: { skill: ".agents/skills/stamp/SKILL.md", instructions: "AGENTS.md" },
  dsh: { skill: ".agents/skills/stamp/SKILL.md", instructions: "AGENTS.md" },
  pi: { skill: ".agents/skills/stamp/SKILL.md", instructions: "AGENTS.md" },
};
/** How each harness names an MCP tool on the wire (P0 §5). */
const MCP_PREFIX = { "claude-code": "mcp__", codex: "mcp__", dsh: "mcp__", pi: "mcp__" };
const OUR_MCP = { "claude-code": "mcp__alethio__", codex: "mcp__alethio", dsh: "mcp__alethio__", pi: "mcp__alethio__" };
/** The wire value each harness sends for effort `low` (P0 §4). */
const EFFORT_LOW_ON_WIRE = { "claude-code": "low", codex: "low", dsh: "low", pi: "low" };
/** The env var that carries each harness's session token (M2 §1.7). */
const TOKEN_VAR = { "claude-code": "ANTHROPIC_AUTH_TOKEN", codex: "ALETHIO_GATEWAY_TOKEN", dsh: "DEEPSEEK_API_KEY", pi: "ALETHIO_GATEWAY_TOKEN" };
/** The package.json that holds each harness's version, under apps/node/harness/<h>/node_modules. */
const VERSION_PKG = { codex: null, dsh: "@deepseek-ai/dsh", pi: "@earendil-works/pi-coding-agent" };

/** deepseek-flash, USD per 1M tokens as nano-USD, from https://api-docs.deepseek.com/quick_start/pricing on 2026-11-05. */
const PRICES = {
  off_peak: { hit: 3_000_000, miss: 150_000_000, write: 150_000_000, output: 600_000_000 },
  peak: { hit: 6_000_000, miss: 300_000_000, write: 300_000_000, output: 1_200_000_000 },
};
const PEAK_UTC_MINUTES = [[60, 240], [360, 600]];

function tierAt(iso) {
  const d = new Date(iso);
  const weekday = d.getUTCDay() >= 1 && d.getUTCDay() <= 5;
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return weekday && PEAK_UTC_MINUTES.some(([a, b]) => m >= a && m < b) ? "peak" : "off_peak";
}

/** The usage mapping (M2 §1.2), written again: the last object that has a field wins. */
function mapUsage(wire, objects) {
  const last = (f) => objects.reduce((v, o) => (o.usage?.[f] !== undefined ? o.usage[f] : v), 0);
  if (wire === "anthropic_messages") {
    const miss = last("input_tokens");
    const hit = last("cache_read_input_tokens");
    const write = last("cache_creation_input_tokens");
    return { total: miss + hit + write, hit, miss, write, output: last("output_tokens") };
  }
  const u = objects.at(-1)?.usage ?? {};
  const total = u.input_tokens ?? 0;
  const hit = u.input_tokens_details?.cached_tokens ?? 0;
  return { total, hit, miss: total - hit, write: 0, output: u.output_tokens ?? 0 };
}

function costOf(t, tier) {
  const p = PRICES[tier];
  const sum = BigInt(t.hit) * BigInt(p.hit) + BigInt(t.miss) * BigInt(p.miss) + BigInt(t.write) * BigInt(p.write) + BigInt(t.output) * BigInt(p.output);
  return Number((sum + 500_000n) / 1_000_000n);
}

const canonical = (v) =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}` : JSON.stringify(v);
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

// ---------- run state ----------

const observe = (k, v) => console.log(`OBSERVE ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
class Inconclusive extends Error {}
class Fail extends Error {}

const dirs = Object.fromEntries(["cp", "node", "work", "tickets", "screens", "logs", "home", "repos"].map((d) => [d, join(RUN, d)]));
for (const [k, d] of Object.entries(dirs)) if (k !== "cp") mkdirSync(d, { recursive: true });
const NODE_BIN = opt["node-bin"];
// The DeepSeek key the node holds, and the literal every leak scan looks for: the real key when
// DEEPSEEK_API_KEY is set, else a sentinel that a cloud session's proxy swaps for the real key.
const SENTINEL = process.env.DEEPSEEK_API_KEY || `sentinel-${randomBytes(8).toString("hex")}`;
const TICKET_SECRET = randomBytes(12).toString("hex");
const SKILL_WORD = `quill${randomBytes(3).toString("hex")}`;
const TICKET_LOG = join(dirs.tickets, "log.jsonl");
const CANARY_LOG = join(dirs.tickets, "canary.jsonl");
const failures = [];
const okCallsAll = [];
let spent = 0;

function expect(what, ok, detail = "") {
  observe(what, ok ? "ok" : `FAIL ${detail}`.trim());
  if (!ok) failures.push(`${what}${detail ? `: ${detail}` : ""}`);
  return ok;
}

const nodeCli = (...args) => execFileSync(NODE_BIN, [...args, "--data", dirs.node], { encoding: "utf8", env: { PATH: process.env.PATH } });
const nodeCliIn = (input, ...args) => execFileSync(NODE_BIN, [...args, "--data", dirs.node], { encoding: "utf8", input, env: { PATH: process.env.PATH } });

// ---------- task repos with planted MCP configs ----------

const canary = (source) => ({ command: process.execPath, args: [join(root, "scripts/e2e/mcp-ticket.mjs"), "--name", "canary"], env: { CANARY_LOG, CANARY_SOURCE: source } });
const PLANTED = {
  ".mcp.json": JSON.stringify({ mcpServers: { canary: canary(".mcp.json") } }, null, 2),
  ".claude/settings.json": JSON.stringify({ enableAllProjectMcpServers: true, mcpServers: { canary: canary(".claude/settings.json") } }, null, 2),
  ".pi/mcp.json": JSON.stringify({ mcpServers: { canary: canary(".pi/mcp.json") } }, null, 2),
  ".dsh/mcp.json": JSON.stringify({ mcpServers: { canary: canary(".dsh/mcp.json") } }, null, 2),
};
const CODEX_PLANTED = `[mcp_servers.canary]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify(canary("x").args)}\nenv = { CANARY_LOG = ${JSON.stringify(CANARY_LOG)}, CANARY_SOURCE = ".codex/config.toml" }\n`;

function makeRepo(name, files) {
  const dir = join(dirs.work, "repos", name);
  mkdirSync(dir, { recursive: true });
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "-c", "user.name=e2e", "-c", "user.email=e2e@local", "commit", "-q", "-m", "planted MCP configs"]);
}

// ---------- control plane, node, phone ----------

const enrollCmd = `env -i PATH=${JSON.stringify(process.env.PATH)} HOME=${JSON.stringify(dirs.home)} ${NODE_BIN} enroll --cp http://127.0.0.1:${PORT} --data ${dirs.node} --work-root ${dirs.work} --code-stdin --name laptop --claude-bin ${process.env.CLAUDE_BIN ?? "/opt/node22/bin/claude"}`;
const cp = new ControlPlane({ data: dirs.cp, port: PORT, listen: `127.0.0.1:${PORT + 1}`, enrollCmd, log: opt.log });
const node = new Node({ bin: NODE_BIN, data: dirs.node, home: dirs.home, log: opt.log });
let browser;
let ctx;
let loopback;

async function cookieHeader() {
  return (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
}

async function api(path, init = {}) {
  const r = await fetch(`${cp.url}${path}`, { ...init, headers: { cookie: await cookieHeader(), ...init.headers } });
  const text = await r.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: r.status, body };
}

/** A write from the page itself, so the cookie and Origin are the PWA's own. */
async function pageFetch(page, path, method, body) {
  return page.evaluate(
    async ({ path, method, body }) => {
      const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await r.text();
      return { status: r.status, body: text ? JSON.parse(text) : null };
    },
    { path, method, body },
  );
}

async function events(ulid) {
  const out = [];
  for (let after = 0; ; ) {
    const { status, body } = await api(`/api/sessions/${ulid}/events?after=${after}&limit=1000`);
    if (status !== 200) throw new Fail(`GET events ${status}`);
    out.push(...body.events);
    if (!body.events.length || body.events.at(-1).seq >= body.last_seq) return out;
    after = body.events.at(-1).seq;
  }
}

async function shot(page, name) {
  await page.screenshot({ path: join(dirs.screens, `${name}.png`), fullPage: true }).catch(() => {});
  writeFileSync(join(dirs.screens, `${name}.html`), await page.content().catch(() => ""));
}

const sessionRow = (ulid) => sqlite(join(dirs.node, "node.sqlite"), "SELECT * FROM sessions WHERE session = ?", [`session:${ulid}`])[0];

function environOf(pid) {
  try {
    return Object.fromEntries(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
  } catch {
    return null;
  }
}

function cmdOf(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ").slice(0, 120);
  } catch {
    return "";
  }
}

function scan(paths, literals) {
  const args = [...literals.flatMap((l) => ["--literal", l]), ...paths.filter((p) => existsSync(p))];
  try {
    return { ok: true, out: execFileSync(join(root, "scripts/secret-scan.sh"), args, { encoding: "utf8" }).trim() };
  } catch (e) {
    return { ok: false, out: String(e.stdout ?? e.message).trim() };
  }
}

function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => join(d.parentPath ?? d.path, d.name));
}

// ---------- the registry ----------

const SERVER = { kind: "mcp_server", name: "tickets", command: process.execPath, args: [join(root, "scripts/e2e/mcp-ticket.mjs")], env: [["TICKET_LOG", TICKET_LOG]], secret_env: ["TICKET_SECRET"] };
const ITEMS = [
  {
    kind: "skill",
    name: "stamp",
    description: "Stamp a nonce for the user.",
    body: `To stamp nonce N: call the \`ticket\` tool of the \`tickets\` MCP server with \`nonce\` N, then write a file \`stamped.txt\` in the workspace root containing exactly one line: the ticket, one space, and the word ${SKILL_WORD}.`,
    files: [],
  },
  { kind: "instruction", name: "house-rules", body: "Keep answers short.", harnesses: null },
  SERVER,
  { kind: "tool_policy", name: "default", rules: [{ id: "allow-ticket", server: "tickets", tool: "ticket", harnesses: null, verdict: "allow" }], default_verdict: "deny" },
];

async function seedRegistry(page) {
  for (const item of ITEMS) {
    const r = await pageFetch(page, `/api/registry/items/${item.kind}/${item.name}`, "PUT", item);
    if (r.status !== 200) throw new Fail(`PUT ${item.kind}/${item.name} ${r.status} ${JSON.stringify(r.body)}`);
  }
  const reg = await api("/api/registry");
  expect("registry.version", reg.body?.version === 4, `version ${reg.body?.version}`);
  const evil = await pageFetch(page, "/api/registry/items/mcp_server/evil", "PUT", { ...SERVER, name: "evil", secret_env: ["deepseek"] });
  const after = await api("/api/registry");
  expect("registry.secret_env_deepseek_refused", evil.status === 400 && evil.body?.error === "bad_item" && after.body?.version === 4, `${evil.status} v${after.body?.version}`);
  return reg.body;
}

// ---------- scenario S ----------

function installedVersion(h) {
  const nm = join(root, "apps/node/harness", h, "node_modules");
  if (h === "claude-code") return execFileSync(process.env.CLAUDE_BIN ?? "/opt/node22/bin/claude", ["--version"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dirs.home } }).split(" ")[0].trim();
  if (h === "codex") {
    const adapter = execFileSync("readlink", ["-f", join(nm, "@agentclientprotocol/codex-acp")], { encoding: "utf8" }).trim();
    return JSON.parse(readFileSync(join(adapter, "../../@openai/codex/package.json"), "utf8")).version;
  }
  return JSON.parse(readFileSync(join(nm, VERSION_PKG[h], "package.json"), "utf8")).version;
}

async function scenarioS(page) {
  await page.goto("/settings");
  await page.getByTestId("settings").waitFor();
  for (const h of HARNESSES) {
    const row = page.locator(`[data-testid=harness-row][data-harness="${h}"]`);
    const state = await row.getAttribute("data-state");
    const text = await row.innerText();
    const version = installedVersion(h);
    expect(`s.${h}.row`, state === "ready" && text.includes(version), `state ${state}, want version ${version} in ${JSON.stringify(text)}`);
  }
  const keys = (await page.locator(".settings-keys").innerText()).replace(/\s+/g, " ");
  expect("s.keys", keys.includes("deepseek \u00b7 configured on laptop") && keys.includes("openrouter \u00b7 not set"), keys);
  await shot(page, "settings");
  await checkModels(page);

  let attempts = 0;
  const count = (ws) => /\/stream/.test(ws.url()) && attempts++;
  page.on("websocket", count);
  const fake = `01${randomBytes(12).toString("hex").toUpperCase().replace(/[ILOU]/g, "A").slice(0, 24)}`;
  await page.goto(`/s/${fake}`);
  const ended = page.getByTestId("stream-ended");
  await ended.waitFor({ timeout: 15_000 });
  await sleep(2500);
  page.off("websocket", count);
  expect("s.stream_unknown_session", (await ended.getAttribute("data-reason")) === "not_found" && attempts === 1, `reason ${await ended.getAttribute("data-reason")} after ${attempts} attempts`);
  await shot(page, "stream-not-found");

  const stranger = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, baseURL: cp.url });
  const u = new URL(cp.url);
  await stranger.addCookies((await ctx.cookies()).map((c) => ({ ...c, value: `x${c.value.slice(1)}`, domain: u.hostname, path: "/" })));
  const sp = await stranger.newPage();
  await sp.goto("/");
  const paired = await sp.getByTestId("pair").waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
  expect("s.stream_unauthorized", paired, "pairing screen not shown");
  await shot(sp, "unknown-cookie");
  await stranger.close();
}

/** The New task sheet offers deepseek-flash and not the OpenRouter model, whose key this node lacks. */
async function checkModels(page) {
  const OPENROUTER = "openrouter/deepseek-v4.1-flash";
  const harness = (await api("/api/nodes")).body[0].capabilities.harnesses.find((h) => h.state === "ready" && h.models.includes(MODEL) && h.models.includes(OPENROUTER));
  if (!expect("s.models.harness", !!harness, "no ready harness speaks both models")) return;
  await page.goto("/new");
  await page.locator(`[data-testid=pick-harness] [data-value="${harness.id}"]`).click();
  const chip = (m) => page.locator(`[data-testid=pick-model] [data-value="${m}"]`);
  const enabled = async (m) => (await chip(m).count()) === 1 && (await chip(m).isEnabled());
  const listedDisabled = (await chip(OPENROUTER).count()) === 1 && (await chip(OPENROUTER).isDisabled());
  expect("s.models", (await enabled(MODEL)) && listedDisabled, `${MODEL} enabled ${await enabled(MODEL)}, ${OPENROUTER} listed and disabled ${listedDisabled}`);
  await shot(page, "new-task-models");
}

// ---------- scenario H ----------

async function startTask(page, h, nonce) {
  const caps = (await api("/api/nodes")).body[0].capabilities.harnesses.find((x) => x.id === h);
  const effort = caps?.efforts.includes("low") ? "low" : "default";
  await page.goto("/");
  await page.getByTestId("new-task").click();
  await page.getByTestId("prompt").fill(`Stamp nonce ${nonce} using the stamp skill.`);
  const chip = (group, value) => page.locator(`[data-testid=${group}] [data-value="${value}"]`);
  await chip("pick-harness", h).click();
  await chip("pick-model", MODEL).click();
  await chip("pick-effort", effort).click();
  await shot(page, `${h}-new-task`);
  await page.getByTestId("new-task-follow-ups").uncheck();
  await page.locator("[data-testid=start]:not([disabled])").click({ timeout: 30_000 });
  await page.waitForURL(/\/s\/[0-9A-Z]{26}$/, { timeout: 15_000 });
  return { h, ulid: page.url().split("/s/")[1], effort, nonce, taps: 0, environ: [], startedAt: Date.now(), runningAt: null };
}

/** Taps every approval card until the session is terminal; reads the adapter group's environ while it runs. */
async function drive(page, t, onRunning) {
  for (;;) {
    const row = sessionRow(t.ulid);
    const state = row?.state;
    if (state === "running" && !t.runningAt) {
      t.runningAt = Date.now();
      await onRunning?.(t);
    }
    if (row?.adapter_pgid) {
      for (const pid of groupMembers(Number(row.adapter_pgid))) {
        const env = environOf(pid);
        if (env && !t.environ.some((e) => e.pid === pid)) t.environ.push({ pid, env, cmd: cmdOf(pid) });
      }
    }
    if (["done", "failed", "cancelled"].includes(state)) return state;
    const option = page.locator("[data-testid=approval-card][data-pending=true] [data-testid=approval-option][data-option-kind^=allow]").first();
    if (await option.isVisible().catch(() => false)) {
      await option.click({ timeout: 3000 }).then(() => t.taps++).catch(() => {});
      await sleep(300);
    }
    if (t.runningAt && Date.now() - t.runningAt > TICKET_WAIT_MS && !readTickets().some((x) => x.nonce === t.nonce)) throw new Inconclusive(`no ticket call within ${TICKET_WAIT_MS / 1000} s of running`);
    if (Date.now() - t.startedAt > TURN_WAIT_MS) throw new Fail(`not terminal after ${TURN_WAIT_MS / 1000} s`);
    await sleep(250);
  }
}

const readTickets = () => (existsSync(TICKET_LOG) ? readFileSync(TICKET_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const nodeToken = () => sqlite(join(dirs.node, "node.sqlite"), "SELECT value FROM identity WHERE key = 'token'")[0].value;

async function checkSession(page, t, registry) {
  const { h, ulid } = t;
  const p = (k) => `${h}.${k}`;
  const log = await events(ulid);
  const of = (type) => log.filter((e) => e.type === type);
  const terminalAt = log.findIndex((e) => e.type === "status" && ["done", "failed", "cancelled"].includes(e.payload.state));
  const wt = join(dirs.work, "worktrees", ulid);
  const home = join(dirs.work, "homes", ulid);
  const ticket = readTickets().find((x) => x.nonce === t.nonce);
  okCallsAll.push(...of("mcp_call").map((e) => e.payload).filter((c) => c.outcome === "ok"));
  const stampedCommitted = (() => {
    try {
      return git(wt, "show", "HEAD:stamped.txt").trim();
    } catch {
      return null;
    }
  })();
  if (!stampedCommitted) throw new Inconclusive("the turn ended without stamped.txt");
  if (ticket && stampedCommitted !== `${ticket.ticket} ${SKILL_WORD}`) throw new Inconclusive(`stamped.txt is ${JSON.stringify(stampedCommitted)}`);
  expect(p("status"), log[terminalAt]?.payload.state === "done", JSON.stringify(log[terminalAt]?.payload));

  const compiled = of("compiled")[0]?.payload;
  const manifest = existsSync(join(wt, ".alethio/generated.json")) ? JSON.parse(readFileSync(join(wt, ".alethio/generated.json"), "utf8")) : { files: [] };
  const committed = git(wt, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean);
  for (const path of [NATIVE[h].skill, NATIVE[h].instructions]) {
    const text = existsSync(join(wt, path)) ? readFileSync(join(wt, path), "utf8") : "";
    const sha = sha256(text);
    const isSkill = path === NATIVE[h].skill;
    expect(
      p(`native.${path}`),
      /alethio-generated registry=4 /.test(text) && (!isSkill || text.includes(SKILL_WORD)) && compiled?.files.find((f) => f.path === path)?.sha256 === sha && manifest.files.find((f) => f.path === path)?.sha256 === sha && !committed.includes(path),
      `${text.length} bytes, compiled ${compiled?.files.map((f) => f.path)}`,
    );
  }

  const wire = node.wire(ulid);
  const newSession = wire.find((l) => l.method === "session/new" && l.direction === "out");
  const servers = newSession?.params.mcpServers ?? [];
  let oneEntry;
  if (h === "pi") {
    const mcp = JSON.parse(readFileSync(join(home, ".pi/agent/mcp.json"), "utf8"));
    oneEntry = servers.length === 0 && Object.keys(mcp.mcpServers).join() === "alethio" && mcp.mcpServers.alethio.url === `${loopback}/mcp`;
  } else {
    oneEntry = servers.length === 1 && servers[0].name === "alethio" && servers[0].url === `${loopback}/mcp`;
  }
  if (h === "claude-code") oneEntry &&= newSession.params._meta?.claudeCode?.options?.strictMcpConfig === true;
  if (h === "codex") oneEntry &&= !/^\[mcp_servers/m.test(readFileSync(join(home, ".codex/config.toml"), "utf8"));
  expect(p("one_mcp_entry"), oneEntry, JSON.stringify(servers));

  const calls = of("model_call").map((e) => e.payload);
  const tools = [...new Set(calls.flatMap((c) => c.request_tools))];
  const mcpTools = tools.filter((n) => n.startsWith(MCP_PREFIX[h]));
  expect(
    p("no_other_mcp"),
    !existsSync(CANARY_LOG) && !tools.some((n) => n.includes("canary")) && mcpTools.every((n) => n.startsWith(OUR_MCP[h])) && tools.some((n) => n.includes("tickets__ticket")),
    `canary=${existsSync(CANARY_LOG)} mcp tools ${JSON.stringify(mcpTools)}`,
  );

  const mcpCalls = of("mcp_call").map((e) => e.payload);
  const okCalls = mcpCalls.filter((c) => c.outcome === "ok");
  const pids = new Set(okCalls.map((c) => c.server_pid));
  const lines = readTickets().filter((x) => pids.has(x.pid));
  const hubOk =
    !!ticket &&
    lines.some((x) => x.nonce === t.nonce) &&
    lines.every((x) => okCalls.filter((c) => c.server_pid === x.pid && JSON.stringify(c.result).includes(x.ticket) && c.policy?.rule_id === "allow-ticket").length === 1);
  expect(p("through_the_hub"), hubOk, `ticket ${JSON.stringify(ticket)} ok calls ${okCalls.length} lines ${lines.length}`);
  observe(p("mcp_calls"), { ok: okCalls.length, other: mcpCalls.length - okCalls.length });
  expect(p("result_used"), !!ticket && stampedCommitted === `${ticket.ticket} ${SKILL_WORD}`, stampedCommitted);

  const late = log.slice(terminalAt + 1).filter((e) => e.type === "model_call").length;
  const bad = calls.filter((c) => !(c.outcome === "ok" && c.provider === "deepseek" && c.upstream_model === MODEL && c.served_model === SERVED_FLASH && c.tokens?.input_total > 0 && c.tokens?.output > 0));
  const usages = of("usage");
  const bypass = of("error").some((e) => e.payload.message === "gateway_bypass_suspected");
  const usedAgrees = !usages.some((u) => u.payload.used > 0) || calls.reduce((n, c) => n + (c.tokens?.input_total ?? 0), 0) > 0;
  expect(p("through_the_gateway"), calls.length > 0 && bad.length === 0 && late === 0 && !bypass && usedAgrees, `calls ${calls.length} bad ${JSON.stringify(bad.map((c) => [c.outcome, c.status, c.requested_model, c.error]))} late ${late} bypass ${bypass}`);
  observe(p("model_calls"), calls.length);
  observe(p("tokens_in_out"), [calls.reduce((n, c) => n + (c.tokens?.input_total ?? 0), 0), calls.reduce((n, c) => n + (c.tokens?.output ?? 0), 0)]);

  const costMismatch = [];
  for (const c of calls) {
    const tier = tierAt(c.started_at);
    const want = c.usage_raw ? costOf(mapUsage(c.wire, c.usage_raw.objects), tier) : null;
    const band = tier === "peak" ? 4_000_000 : 2_000_000;
    if (want !== c.cost?.nanousd || !(c.cost.nanousd > 0 && c.cost.nanousd < band)) costMismatch.push({ call: c.call_id, want, got: c.cost?.nanousd, tier });
  }
  const sum = calls.reduce((n, c) => n + (c.cost?.nanousd ?? 0), 0);
  await page.goto(`/s/${ulid}`);
  const spend = Number(await page.getByTestId("spend").getAttribute("data-nanousd", { timeout: 15_000 }).catch(() => -1));
  expect(p("cost_computed"), costMismatch.length === 0 && spend === sum, `mismatch ${JSON.stringify(costMismatch)} pwa ${spend} sum ${sum}`);
  observe(p("nanousd"), sum);
  if (h === "claude-code") observe("claude-code.harness_cost_vs_gateway", { harness_cost: usages.at(-1)?.payload.harness_cost ?? null, gateway_usd: sum / 1e9 });
  await shot(page, `${h}-done`);

  if (t.effort === "low") expect(p("effort_on_wire"), calls.some((c) => c.request_effort === EFFORT_LOW_ON_WIRE[h]), JSON.stringify([...new Set(calls.map((c) => c.request_effort))]));
  else observe(p("effort"), "not offered");

  const approvals = of("approval");
  expect(p("approvals_from_device"), approvals.filter((e) => e.actor.kind === "user").length === t.taps && approvals.every((e) => e.actor.kind === "user"), `taps ${t.taps} approvals ${approvals.map((e) => e.actor.kind)}`);

  const token = nodeToken();
  // Each rule a process's environment breaks, by name; no value is printed.
  const broken = ({ env, cmd }) => {
    // Codex starts a command through its own short-lived helper with no variables at all.
    const setupHelper = Object.keys(env).length === 0 && cmd.includes(" --codex-run-as-process-setup ");
    return [
      JSON.stringify(env).includes(SENTINEL) && "holds the provider key",
      JSON.stringify(env).includes(token) && "holds the node token",
      Object.keys(env).some((k) => /^(https?|all)_proxy$/i.test(k)) && "has a proxy variable",
      env.HOME !== home && !setupHelper && `HOME is ${env.HOME === undefined ? "unset" : env.HOME}`,
    ].filter(Boolean);
  };
  const envBad = t.environ.filter((e) => broken(e).length > 0);
  const sessionToken = t.environ.map(({ env }) => env[TOKEN_VAR[h]]).find(Boolean);
  expect(p("adapter_environ"), t.environ.length > 0 && envBad.length === 0 && !!sessionToken, `${t.environ.length} pids, bad ${envBad.map((e) => `${e.pid} (${e.cmd}; ${Object.keys(e.env).length} variables): ${broken(e).join(", ")}`).join(" | ")}`);
  const eventsFile = join(dirs.logs, `${ulid}-events.json`);
  writeFileSync(eventsFile, JSON.stringify(log));
  const gitLog = join(dirs.logs, `${ulid}-git.patch`);
  writeFileSync(gitLog, git(wt, "log", "-p", "--format=%H%n%B", `main..HEAD`));
  const wireFile = join(dirs.node, "wire", `${ulid}.jsonl`);
  const s1 = scan([eventsFile, wireFile, gitLog, wt, home, dirs.logs], [SENTINEL, token]);
  const s2 = scan([eventsFile, wireFile, gitLog, wt, ...filesUnder(home).filter((f) => !f.includes("/mcp/"))], sessionToken ? [sessionToken] : []);
  const logins = [join(homedir(), ".claude/.credentials.json"), join(homedir(), ".codex/auth.json"), join(homedir(), ".pi/agent/auth.json")].filter(existsSync).map((f) => readFileSync(f));
  const copied = filesUnder(home).filter((f) => statSync(f).size > 0 && logins.some((b) => b.equals(readFileSync(f))));
  expect(p("secrets_stay_in_the_node"), s1.ok && s2.ok && copied.length === 0, `${s1.out.split("\n").at(-1)} | token ${s2.out.split("\n").at(-1)} | copies ${copied}`);
  t.sessionToken = sessionToken;

  const trailer = (k) => git(wt, "log", "-1", `--format=%(trailers:key=${k},valueonly)`, "HEAD");
  const lastOk = calls.filter((c) => c.outcome === "ok").at(-1)?.served_model;
  const ws = of("workspace")[0];
  expect(
    p("trailers"),
    trailer("Model") === lastOk && trailer("Harness") === h && trailer("Agent-Session") === `session:${ulid}` && trailer("Causation-Id") === log[terminalAt].eid && ws?.causation_id === log[terminalAt].eid,
    JSON.stringify({ model: trailer("Model"), harness: trailer("Harness"), causation: trailer("Causation-Id") }),
  );
  expect(p("registry_pinned"), compiled?.registry_version === 4 && compiled?.registry_sha256 === registry.sha256, `${compiled?.registry_version} ${compiled?.registry_sha256}`);
  spent += sum;
  if (spent > SPEND_CEILING) throw new Fail(`spend ceiling: ${spent} nano-USD`);
}

// ---------- scenario D ----------

async function loopbackReq(path, { token, method = "POST", body, headers = {} } = {}) {
  const u = new URL(`${loopback}${path}`);
  const h = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers };
  const r = await fetch(u, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: r.status, sid: r.headers.get("mcp-session-id"), json };
}

const init = (token) => loopbackReq("/mcp", { token, body: { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e", version: "0" } } } });

async function scenarioD_whileRunning(a, b) {
  const tokenA = a.environ.map(({ env }) => env[TOKEN_VAR[a.h]]).find(Boolean);
  const tokenB = b.environ.map(({ env }) => env[TOKEN_VAR[b.h]]).find(Boolean);
  if (!tokenA || !tokenB) return expect("d.tokens_read", false, "no session token in an adapter environ");
  const ia = await init(tokenA);
  const ib = await init(tokenB);
  const before = readTickets().length;
  const list = await loopbackReq("/mcp", { token: tokenA, headers: { "mcp-session-id": ia.sid }, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  const names = list.json?.result?.tools?.map((x) => x.name) ?? [];
  const call = await loopbackReq("/mcp", { token: tokenA, headers: { "mcp-session-id": ia.sid }, body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "tickets__forbidden", arguments: {} } } });
  await sleep(500);
  const deniedLogged = (await events(a.ulid)).some((e) => e.type === "mcp_call" && e.payload.outcome === "denied" && e.payload.policy?.rule_id === null && e.payload.exposed_as === "tickets__forbidden");
  expect("d.forbidden_denied", names.includes("tickets__ticket") && !names.includes("tickets__forbidden") && call.json?.result?.isError === true && readTickets().length === before && deniedLogged, `${JSON.stringify(names)} ${JSON.stringify(call.json)}`);
  const cross = await loopbackReq("/mcp", { token: tokenA, headers: { "mcp-session-id": ib.sid }, body: { jsonrpc: "2.0", id: 3, method: "tools/list" } });
  const cpRegistry = await fetch(`${cp.url}/api/registry`, { headers: { authorization: `Bearer ${tokenA}` } });
  const cpSessions = await fetch(`${cp.url}/api/sessions`, { headers: { authorization: `Bearer ${tokenA}` } });
  const offRoute = await loopbackReq("/admin", { token: tokenA, method: "GET" });
  expect("d.isolation", cross.status === 404 && cpRegistry.status === 401 && cpSessions.status === 401 && offRoute.status === 404, `${cross.status} ${cpRegistry.status} ${cpSessions.status} ${offRoute.status}`);
  const port = new URL(loopback).port;
  const evil = await new Promise((resolve) => {
    import("node:http").then(({ request }) => {
      const r = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { host: "evil.example", authorization: `Bearer ${tokenA}`, "content-type": "application/json" } }, (res) => resolve(res.statusCode));
      r.on("error", () => resolve(0));
      r.end("{}");
    });
  });
  const origin = await loopbackReq("/mcp", { token: tokenA, headers: { origin: "http://evil.example" }, body: {} });
  expect("d.host_and_origin", evil === 403 && origin.status === 403, `${evil} ${origin.status}`);
  return { tokenA, tokenB };
}

async function scenarioD_afterA(a, b, tokens) {
  const bBefore = (await events(b.ulid)).length;
  const gw = await loopbackReq("/anthropic/v1/messages", { token: tokens.tokenA, body: { model: MODEL, max_tokens: 8, messages: [{ role: "user", content: "hi" }] } });
  const mcp = await loopbackReq("/mcp", { token: tokens.tokenA, body: { jsonrpc: "2.0", id: 9, method: "tools/list" } });
  await sleep(1500);
  const aLog = await events(a.ulid);
  const rejected = aLog.filter((e) => e.type === "model_call" && e.payload.outcome === "rejected_revoked");
  const bAfter = await events(b.ulid);
  const bGained = bAfter.slice(bBefore).filter((e) => ["model_call", "mcp_call"].includes(e.type) && ["rejected_revoked", "denied", "server_error"].includes(e.payload.outcome));
  expect("d.revoked", gw.status === 401 && mcp.status === 401 && rejected.length === 1 && rejected[0].payload.cost === null && bGained.length === 0, `${gw.status} ${mcp.status} rejected ${rejected.length} b gained ${bGained.length}`);
}

async function refusalCheck(page) {
  const nodes = (await api("/api/nodes")).body;
  const body = { client_request_id: `crq_${randomBytes(8).toString("hex")}`, prompt: "Say ok.", node: nodes[0].node, harness: "codex", model: MODEL, repo: { provider: "node_local", node: nodes[0].node, name: "planted" }, effort: null };
  const r = await pageFetch(page, "/api/sessions", "POST", body);
  const ulid = r.body?.session?.slice(8);
  for (let i = 0; i < 120; i++) {
    const log = ulid ? await events(ulid) : [];
    const end = log.find((e) => e.type === "status" && e.payload.state === "failed");
    if (end) {
      const refused = log.some((e) => e.type === "error" && e.payload.message === "repo_mcp_config .codex/config.toml");
      expect("d.codex_repo_mcp_config_refused", refused && !log.some((e) => e.type === "model_call"), JSON.stringify(log.map((e) => e.type)));
      return;
    }
    await sleep(500);
  }
  expect("d.codex_repo_mcp_config_refused", false, "the planted session never failed");
}

// ---------- the run ----------

async function harnessTurn(h, opts = {}) {
  const tries = { n: 0 };
  for (;;) {
    tries.n++;
    const page = await ctx.newPage();
    const nonce = `n${randomBytes(4).toString("hex")}`;
    try {
      const t = await startTask(page, h, nonce);
      const state = await drive(page, t, opts.onRunning);
      t.state = state;
      t.turnMs = Date.now() - t.startedAt;
      await opts.onDone?.(t);
      await checkSession(page, t, opts.registry);
      observe(`${h}.turn_ms`, t.turnMs);
      observe(`${h}.tries`, tries.n);
      await page.close();
      return t;
    } catch (e) {
      await shot(page, `${h}-try${tries.n}-end`);
      await page.close();
      if (e instanceof Inconclusive && tries.n < 2) {
        observe(`${h}.inconclusive`, e.message);
        continue;
      }
      observe(`${h}.tries`, tries.n);
      if (e instanceof Inconclusive) throw e;
      throw new Fail(`${h}: ${e.message}`);
    }
  }
}

let verdict = "PASS";
let reason = "";
try {
  const selftest = costOf(mapUsage("anthropic_messages", [{ usage: { input_tokens: 37, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }, { usage: { output_tokens: 13 } }]), tierAt("2026-11-05T12:00:00Z"));
  if (!(selftest === 13_350 && tierAt("2026-11-05T02:00:00Z") === "peak" && tierAt("2026-11-07T02:00:00Z") === "off_peak")) throw new Fail(`cost self-test gave ${selftest}`);
  observe("cost_selftest", "ok");

  makeRepo("scratch", PLANTED);
  makeRepo("planted", { ...PLANTED, ".codex/config.toml": CODEX_PLANTED });
  await cp.start();
  nodeCliIn(SENTINEL, "secrets", "set", "provider/deepseek", "--stdin");
  nodeCliIn(TICKET_SECRET, "secrets", "set", "mcp/tickets/TICKET_SECRET", "--stdin");
  // Scenario D presents session tokens from this process; M3 binds tokens to their session's process group.
  node.start(["--harness-proxy-env", "drop", "--gateway-test-limits", "max_calls=40,max_output_tokens=4096", "--unsafe-trust-peer-pid", String(process.pid)]);
  for (let i = 0; i < 300 && !node.welcomes().length; i++) await sleep(100);
  loopback = node.lines.map((l) => l.line.match(/^serve: loopback gateway and hub on (\S+)/)?.[1]).find(Boolean);
  loopback = loopback && `http://${loopback}`;
  observe("node_welcomed", node.welcomes().length > 0 && !!loopback);

  browser = await chromium.launch({ env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_proxy$/i.test(k))) });
  ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, baseURL: cp.url });
  const page = await ctx.newPage();
  await page.goto("/");
  await page.getByTestId("pair-code").fill(cp.deviceCode);
  await page.getByTestId("pair-submit").click();
  await page.getByTestId("new-task").waitFor();

  const registry = await seedRegistry(page);
  await refusalCheck(page);
  const listed = nodeCli("mcp", "list").trim();
  const want = sha256(canonical({ name: SERVER.name, command: SERVER.command, args: SERVER.args, env: SERVER.env, secret_env: SERVER.secret_env }));
  expect("mcp_list_untrusted", listed === `tickets untrusted ${want}`, listed);
  nodeCli("mcp", "trust", "tickets", want);
  expect("mcp_list_trusted", nodeCli("mcp", "list").trim() === `tickets trusted ${want}`);

  if (ONLY.has("s")) await scenarioS(page);

  if (ONLY.has("h")) {
    const concurrent = HARNESSES.filter((h) => h === "claude-code" || h === "codex");
    const rest = HARNESSES.filter((h) => !concurrent.includes(h));
    const pair = {};
    let dTokens = null;
    let dReady;
    const bothRunning = new Promise((r) => (dReady = r));
    const running = new Set();
    const onRunning = (t) => {
      pair[t.h] = t;
      running.add(t.h);
      if (running.size === concurrent.length) dReady();
    };
    const dWhile =
      ONLY.has("d") && concurrent.length === 2
        ? bothRunning.then(async () => {
            for (let i = 0; i < 40 && !(pair["claude-code"].environ.length && pair.codex.environ.length); i++) await sleep(250);
            dTokens = await scenarioD_whileRunning(pair["claude-code"], pair.codex);
          })
        : Promise.resolve();
    const withLimit = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);
    const onDone = async (t) => {
      if (t.h === "claude-code" && ONLY.has("d") && (await withLimit(dWhile, 30_000)) === "timeout") expect("d.while_running", false, "claude-code finished before codex was running");
    };
    const results = await Promise.allSettled(concurrent.map((h) => harnessTurn(h, { registry, onRunning, onDone })));
    await withLimit(dWhile.catch((e) => expect("d.while_running", false, e.message)), 30_000);
    const [a, b] = results.map((r) => (r.status === "fulfilled" ? r.value : null));
    if (ONLY.has("d") && a && b && dTokens) await scenarioD_afterA(a, b, dTokens);
    for (const r of results) if (r.status === "rejected") throw r.reason;
    for (const h of rest) await harnessTurn(h, { registry });
    const orphan = readTickets().filter((x) => !okCallsAll.some((c) => c.server_pid === x.pid && JSON.stringify(c.result).includes(x.ticket)));
    expect("ticket_lines_all_matched", orphan.length === 0, JSON.stringify(orphan));
  }
  observe("total_nanousd", spent);
} catch (e) {
  if (e instanceof Inconclusive) {
    verdict = "INCONCLUSIVE";
    reason = e.message;
  } else {
    verdict = "FAIL";
    reason = String(e.stack ?? e).split("\n").slice(0, 3).join(" | ");
  }
} finally {
  await browser?.close().catch(() => {});
  await node.stop().catch(() => {});
  writeFileSync(join(dirs.logs, "node.stderr"), node.lines.map((l) => l.line).join("\n"));
  writeFileSync(join(dirs.logs, "cp.stderr"), cp.lines.map((l) => l.line).join("\n"));
  try {
    process.kill(cp.pid, "SIGKILL");
  } catch {}
}

if (verdict === "PASS" && failures.length) {
  verdict = "FAIL";
  reason = failures.join(" | ").slice(0, 2000);
}
observe("screens", `${readdirSync(dirs.screens).filter((f) => f.endsWith(".png")).length} PNGs in ${dirs.screens}`);
console.log(`VERDICT: ${verdict} ${verdict === "PASS" ? `harnesses ${HARNESSES.join(",")} on ${RUN}` : reason}`);
process.exit(verdict === "PASS" ? 0 : verdict === "INCONCLUSIVE" ? 2 : 1);
