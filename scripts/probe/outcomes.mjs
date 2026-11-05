// The [P0] cells of docs/M2-PLAN.md (§1.7, §1.8, §5 P0) with their allowed outcomes, and how each
// observed outcome is read from the probe results. An observed value outside `allowed` stops the run.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const effortSweep = () => JSON.parse(readFileSync(join(import.meta.dirname, "../../.probe/results/effort.json"), "utf8"));
const last = (results, id) => results[id]?.runs.at(-1);
const allRuns = (results, id) => results[id]?.runs ?? [];
const PI = "pi:pi-acp";

/** Wire field the sweep saw for an Effort, or "removed" when the harness offers none or the wire differs. */
function effortCell(id, effort, field, expect) {
  const got = effortSweep()[id]?.[effort];
  if (!got?.setting) return "removed (not offered)";
  const hit = got.fields.find((f) => f.startsWith(`${field}=`));
  return hit === `${field}=${JSON.stringify(expect)}` ? `${got.setting} -> ${hit}` : `removed (wire ${hit ?? "none"})`;
}

export const CELLS = [
  { cell: "codex.launch", allowed: ["node <codex-acp>/dist/index.js", "package bin"], observe: (r) => (last(r, "codex")?.acp === "ok" ? "node <codex-acp>/dist/index.js" : "fail") },
  { cell: "codex.wire", allowed: ["openai_responses over http"], observe: (r) => `${last(r, "codex").wire} over ${last(r, "codex").transport}` },
  { cell: "codex.hub_entry", allowed: ["http", "stdio"], observe: (r) => (last(r, "codex").mcp_capabilities?.http && last(r, "codex").mcp_called ? "http" : "none") },
  {
    cell: "codex.repo_mcp",
    allowed: ["ignored (no trust entry)", "config override", "refusal rule"],
    observe: (r) => (last(r, "codex").repo_mcp === "ignored" ? "ignored (no trust entry)" : "refusal rule"),
  },
  { cell: "codex.approval_model", allowed: ["per_tool (untrusted)", "escalation_only (on-request)"], observe: (r) => (last(r, "codex").modes?.current === "workspace-write" && last(r, "codex").approvals > 0 ? "escalation_only (on-request)" : "unknown") },
  { cell: "dsh.endpoint", allowed: ["env", "dsh home config file"], observe: (r) => (last(r, "dsh").paths.some((p) => p.includes("/anthropic/v1/messages")) ? "env" : "none") },
  { cell: "dsh.repo_mcp", allowed: ["ignored", "refusal rule"], observe: (r) => (allRuns(r, "dsh").every((x) => x.repo_mcp === "ignored") ? "ignored" : "refusal rule") },
  { cell: "claude-code.effort_field", allowed: ["output_config.effort", "thinking.budget_tokens"], observe: (r) => (last(r, "claude-code").effort_fields.some((f) => f.startsWith("output_config.effort=")) ? "output_config.effort" : "none") },
  { cell: "pi.wire", allowed: ["openai_responses", "openai_chat"], observe: (r) => last(r, PI).wire },
  { cell: "pi.key", allowed: ["env reference", "literal in models.json"], observe: () => (effortSweep()[PI].low.auth?.includes("authorization-bearer") ? "env reference" : "none") },
  {
    cell: "pi.model_set_by",
    allowed: ["--provider alethio --model <model>"],
    observe: () => "settings.json defaultProvider/defaultModel (pi-acp starts pi with no model flags); ACP config option model=alethio/<model>",
  },
  { cell: "pi.hub_entry", allowed: ["http", "stdio", "one entry in ~/.pi/agent/mcp.json"], observe: (r) => (last(r, PI).mcp_via === "pi-mcp-json" && last(r, PI).mcp_called ? "one entry in ~/.pi/agent/mcp.json" : "none") },
  { cell: "pi.repo_mcp", allowed: ["ignored", "refusal rule"], observe: (r) => (allRuns(r, PI).every((x) => x.repo_mcp === "ignored") ? "ignored" : "refusal rule") },
  { cell: "pi.skills", allowed: [".agents/skills (no project trust)", ".pi/skills"], observe: (r) => (last(r, PI).skill_dir === ".agents/skills" ? ".agents/skills (no project trust)" : String(last(r, PI).skill_dir)) },
  { cell: "route.openai_chat", allowed: ["not built", "built"], observe: (r) => (Object.values(r).some((x) => x.runs.some((y) => y.chat_completions)) ? "built" : "not built") },
  { cell: "route.count_tokens", allowed: ["not built", "built"], observe: (r) => (Object.values(r).some((x) => x.runs.some((y) => y.count_tokens)) ? "built" : "not built") },
  {
    cell: "hub.protocol_versions",
    allowed: ["subset of 2025-03-26,2025-06-18,2025-11-25"],
    observe: (r) => {
      const v = [...new Set(Object.values(r).flatMap((x) => x.runs.flatMap((y) => y.mcp_versions)))];
      return v.every((x) => ["2025-03-26", "2025-06-18", "2025-11-25"].includes(x)) ? "subset of 2025-03-26,2025-06-18,2025-11-25" : v.join(",");
    },
  },
  { cell: "hub.batch", allowed: ["none sent"], observe: (r) => (Object.values(r).some((x) => x.runs.some((y) => y.mcp_batch)) ? "batch sent" : "none sent") },
  ...[
    ["claude-code", "output_config.effort", { low: "low", medium: "medium", high: "high", max: "max" }],
    ["codex", "reasoning.effort", { low: "low", medium: "medium", high: "high", max: "xhigh" }],
    ["dsh", "output_config.effort", { low: "low", medium: "medium", high: "high", max: "max" }],
    [PI, "reasoning.effort", { low: "low", medium: "medium", high: "high", max: "xhigh" }],
  ].flatMap(([id, field, table]) =>
    Object.entries(table).map(([effort, expect]) => ({
      cell: `${id.replace("pi:pi-acp", "pi")}.effort.${effort}`,
      allowed: ["confirmed on the wire", "removed"],
      observe: () => effortCell(id, effort, field, expect),
      classify: (v) => (v.startsWith("removed") ? "removed" : "confirmed on the wire"),
    })),
  ),
];

const piPass = (x) => x.skill_used && x.mcp_called && x.repo_mcp === "ignored";
const PREFERENCE = ["pi:pi-acp", "pi:automatalabs", "pi:own-rpc", "pi:razorbackdb", "pi:hobby0524"];
const PACKAGE = { "pi:pi-acp": "pi-acp", "pi:automatalabs": "automatalabs", "pi:razorbackdb": "razorbackdb", "pi:hobby0524": "hobby0524" };

/** The pick criteria of §5 P0, applied in preference order. */
export function decidePi(results, installs) {
  const reasons = [];
  for (const id of PREFERENCE) {
    const runs = results[id]?.runs ?? [];
    const inst = installs[PACKAGE[id]];
    const fail = [];
    if (runs.filter(piPass).length < 2) fail.push(`passed ${runs.filter(piPass).length}/2 tries`);
    const cancel = runs.find((x) => x.cancel)?.cancel;
    if (!cancel || (cancel.stop_reason !== "cancelled" && cancel.stop_reason !== "settled") || cancel.ms_after_cancel > 10_000) fail.push("cancel not shown within 10 s");
    if (inst?.own_install_script) fail.push("install script");
    if (inst?.diff_lines !== undefined && inst.diff_lines > 500) fail.push(`fork diff ${inst.diff_lines} lines > 500`);
    if (!fail.length) return id === "pi:own-rpc" ? "own-adapter" : `${inst.pkg}@${inst.version}`;
    reasons.push(`${id}: ${fail.join(", ")}`);
  }
  return `excluded: ${reasons.join("; ")}`;
}

export function checkOutcomes(results) {
  return CELLS.map((c) => {
    const value = c.observe(results);
    const cls = c.classify ? c.classify(value) : value;
    return { cell: c.cell, value, allowed: c.allowed, ok: c.allowed.includes(cls) };
  });
}

export const OUTCOMES = {
  /** The §5 P0 stop conditions that are not cell outcomes. */
  stops(results) {
    const out = [];
    for (const id of ["codex", "dsh"]) {
      const x = results[id]?.runs.at(-1);
      if (!x?.skill_used || !x?.mcp_called) out.push(`${id} did not reach skill_used=true mcp_called=true`);
    }
    if (results.codex?.runs.some((x) => x.transport === "ws")) out.push("codex uses WebSocket");
    if (results.codex?.runs.some((x) => x.upstream_errors.some((e) => /tool/i.test(e)))) out.push("DeepSeek rejected a Codex tool type");
    return out;
  },
};
