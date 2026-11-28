// Scenario G, OpenCode on the gateway (docs/M5.2-PHASE3-PLAN.md §6 G, API keys only). The bundled `opencode acp`
// runs whole sessions against the fake Responses upstream: the probe reports it ready with no login offer, a turn
// runs a shell call in the worktree and lists the hub's tools, a `per_tool` approval is given and refused through
// the API as the phone, cancel stops a turn mid-tool, and a login source is refused for it.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { defaultReply } from "./fake-openai.mjs";
import { eventsOf, summaryOf } from "./m52-observe.mjs";
import { api, nodeCapabilities } from "./m52-stack.mjs";
import { eventsText, identity, step, until, untilSessionEnds } from "./m52-steps.mjs";

const ulidOf = (session) => session.slice(session.indexOf(":") + 1);
const worktreeFile = (ctx, session, name) => join(ctx.stack.dirs.work, "worktrees", ulidOf(session), name);
const cmdOf = (script) => `echo ${Buffer.from(script).toString("base64")} | base64 -d | sh`;

/** Names of the tools each OpenCode turn request offered, captured in memory while `fn` runs. */
async function capturingTools(ctx, fn) {
  const seen = [];
  const capture = (body) => {
    seen.push((Array.isArray(body?.tools) ? body.tools : []).map((t) => t?.name ?? t?.type));
    return defaultReply(body);
  };
  ctx.stack.openai.script(...Array.from({ length: 12 }, () => capture));
  try {
    return { result: await fn(), seen };
  } finally {
    ctx.stack.openai.clearScript();
  }
}

/** A gateway session at `floor` whose fake model makes one shell call running `script`. */
async function create(ctx, { script, floor = "none", conversation = false }) {
  const node = identity(ctx, "node");
  const body = {
    client_request_id: `e2e-${randomBytes(6).toString("hex")}`, prompt: `[[fake:tool=1]][[fake:cmd=${cmdOf(script)}]]`, node, harness: "opencode", model: "deepseek-flash", effort: null,
    repo: { provider: "node_local", node, name: "scratch" }, approval_floor: floor, nodes: null, on_offline: null, move_after_ms: null, ...(conversation ? { conversation } : {}),
  };
  const r = await api(ctx.stack, ctx.cookie, "/api/sessions", body);
  if (!r.body?.session) throw new Error(`opencode create answered ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
  return r.body.session;
}

/** Answers the session's first approval request with the option of `kind`, as the phone does. */
async function answer(ctx, session, kind) {
  const req = await until(`an approval_request on ${session}`, 90_000, async () => (await eventsOf(ctx, session)).find((e) => e.type === "approval_request"), 1000);
  const opt = req.payload.options.find((o) => o.kind === kind);
  if (!opt) throw new Error(`no ${kind} option in ${JSON.stringify(req.payload.options.map((o) => o.kind))}`);
  const r = await api(ctx.stack, ctx.cookie, `/api/sessions/${ulidOf(session)}/approvals`, { request_id: req.payload.request_id, option_id: opt.option_id });
  return { status: r.status, tool: req.payload.tool_call_id };
}

export const G = {
  title: "opencode on the gateway",
  async run(ctx) {
    const { report, stack } = ctx;
    const node = identity(ctx, "node");

    await step(ctx, "g.ready", { needs: ["harness_trees"] }, async () => {
      const info = await until("opencode's probe settles", 60_000, () => {
        const h = nodeCapabilities(stack.dirs.cp, node)?.harnesses?.find((x) => x.id === "opencode");
        return h && h.state !== "broken" ? h : null;
      });
      report.observe("g.version", info.version);
      report.expect("the node reports the bundled opencode ready on the gateway", info.state === "ready" && /^\d+\.\d+\.\d+$/.test(info.version) && info.auth === "gateway_api_key", JSON.stringify({ state: info.state, version: info.version, detail: info.detail }));
      report.expect("opencode carries no login offer (no ChatGPT plan, no Claude subscription)", (info.logins ?? []).length === 0, JSON.stringify(info.logins));
      report.expect("opencode asks per tool and offers every effort", info.approval_model === "per_tool" && info.efforts.join() === "low,medium,high,max", `${info.approval_model} ${info.efforts}`);
    });

    await step(ctx, "g.turn", { needs: ["harness_trees"] }, async () => {
      const marker = `g${randomBytes(4).toString("hex")}`;
      const { result: session, seen } = await capturingTools(ctx, async () => {
        const s = await create(ctx, { script: `printf ${marker} > g-turn.txt; echo g_rc=$?` });
        await untilSessionEnds(ctx, s);
        return s;
      });
      const summary = await summaryOf(ctx, session);
      const file = worktreeFile(ctx, session, "g-turn.txt");
      const ev = await eventsText(ctx, session);
      const turnTools = seen.find((t) => t.includes("bash")) ?? [];
      const hub = turnTools.filter((t) => t?.startsWith("alethio_"));
      report.observe("g.turn_state", summary?.state);
      report.observe("g.hub_tools", hub.length);
      report.expect("the opencode turn ended without failing", summary && ["idle", "done"].includes(summary.state), summary?.state);
      report.expect("its shell call wrote the file in the session's worktree", existsSync(file) && readFileSync(file, "utf8") === marker);
      report.expect("the shell call is recorded as a tool call with its output", /g_rc=0/.test(ev) && /"tool_call/.test(ev));
      report.expect("the turn offered opencode's own tools and the hub's tools through its one MCP entry", turnTools.includes("bash") && hub.some((t) => t.includes("agents__")), JSON.stringify(turnTools));
    });

    await step(ctx, "g.approvals", { needs: ["harness_trees"] }, async () => {
      const allowed = await create(ctx, { script: "echo yes > g-allowed.txt", floor: "per_tool" });
      const a = await answer(ctx, allowed, "allow_once");
      await untilSessionEnds(ctx, allowed);
      const refused = await create(ctx, { script: "echo no > g-refused.txt", floor: "per_tool" });
      const r = await answer(ctx, refused, "reject_once");
      await untilSessionEnds(ctx, refused);
      report.observe("g.approvals", "per_tool,escalation,none");
      report.expect("a per_tool session asks before the shell call, and allow runs it", a.status === 200 && existsSync(worktreeFile(ctx, allowed, "g-allowed.txt")), `${a.status}`);
      report.expect("reject keeps the shell call from running", r.status === 200 && !existsSync(worktreeFile(ctx, refused, "g-refused.txt")), `${r.status}`);
    });

    await step(ctx, "g.cancel", { needs: ["harness_trees"] }, async () => {
      // The script reaches the shell base64-encoded, so ps shows only its `sleep`: an unlikely length marks it.
      const tag = `sleep ${1000 + randomBytes(2).readUInt16BE(0) % 9000}`;
      const s = await create(ctx, { script: tag, conversation: true });
      const sleeping = () => spawnSync("ps", ["-A", "-ww", "-o", "command="], { encoding: "utf8" }).stdout.split("\n").some((l) => l.trim() === tag);
      await until("the shell call is running", 60_000, sleeping, 500);
      const c = await api(stack, ctx.cookie, `/api/sessions/${ulidOf(s)}/cancel`, { client_request_id: `e2e-${randomBytes(6).toString("hex")}` });
      const t0 = Date.now();
      const ended = await until("the turn stops", 30_000, async () => {
        const sum = await summaryOf(ctx, s);
        return sum && ["idle", "done", "failed", "cancelled"].includes(sum.state) ? sum : null;
      }, 500);
      await until("the shell call is gone", 15_000, () => !sleeping(), 500).catch(() => null);
      report.observe("g.cancel", ended ? "yes" : "no");
      report.observe("g.cancel_ms", Date.now() - t0);
      report.expect("cancel mid-tool stops the opencode turn and its shell call", c.status === 200 && Boolean(ended) && !sleeping(), `${c.status} ${ended?.state}`);
    });

    await step(ctx, "g.login_refused", { needs: ["W1"] }, async () => {
      const r = await api(stack, ctx.cookie, "/api/sessions", {
        client_request_id: `e2e-${randomBytes(6).toString("hex")}`, prompt: "hi", node, harness: "opencode", model: "gpt-5.5", effort: null,
        repo: { provider: "node_local", node, name: "scratch" }, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null, source: { kind: "login", provider: "openai" },
      });
      report.expect("opencode on a login answers 409 login_unavailable forbidden_by_policy", r.status === 409 && /forbidden_by_policy/.test(JSON.stringify(r.body)), `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
    });
  },
};
