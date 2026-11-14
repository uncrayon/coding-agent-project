// The GAP printer and its check (docs/M5.2-PLAN.md §6, the G1 amendments' "Line grammar"). The accepted set
// is the `GATE` line of docs/M5.2-P0.md, read with scripts/check-logins.mjs's parser, so `--gates` and a run
// agree on what the line says. A run prints the GAPs that apply and fails when it prints one outside the
// accepted set or misses one that applies.
//
//   const accepted = acceptedGaps(p0Text)            { gate, provisional, harnesses, pending, ids:Set, ... }
//   const applies  = applicableGaps(accepted, facts) Set; facts = { storage: "plain" | "wrapped" | "none" | null }
//   printGapLines(applies)                           ["GAP <name>" | "GAP <name> <param>", ...]
//   checkGaps({ accepted, applies, output })         { ok, unexpected, inapplicable, missing }
//   gateRefusal(accepted)                            "gate_provisional" while the line is provisional or has pending GAPs
//
// A parameterised GAP is `name:param` on the line and `GAP name param` in the output. A build-condition GAP
// applies only when the run observed its fact.
import { gapFromPrinted, parseGateLine, recordedGaps } from "../check-logins.mjs";

/** §3's standing GAPs, used only when the P0 file has no `GATE` line at all. */
export const STANDING_GAPS = [
  "plan_calls_by_agent", "worktree_code_residue", "gateway_sessions_unsandboxed", "shared_gitdir_refs", "openai_other_tools_clause_unconfirmed",
  "grant_plaintext_same_uid", "login_admin_reachable_without_login_on", "sandbox_reads_outside_listed_denies", "loopback_tcp_services_reachable",
  "unsandboxed_session_survivors", "orphaned_rotated_refresh_token", "grant_survives_node_removal", "control_plane_can_start_plan_sessions",
];

/** GAPs that apply only when the run observed the fact: id -> the check on the run's facts. */
export const CONDITIONAL_GAPS = {
  grant_plaintext_same_uid: (facts) => facts.storage === "plain",
};

/** `GAP <name> [<param>]` for an id spelled `name:param`. */
export const printedForm = (id) => `GAP ${id.replace(":", " ")}`;

/** The accepted set read from the text of docs/M5.2-P0.md. */
export function acceptedGaps(p0Text) {
  const line = p0Text.split("\n").find((l) => l.startsWith("GATE G1=")) ?? null;
  const g = line ? parseGateLine(line) : null;
  if (g?.error) throw new Error(`docs/M5.2-P0.md: ${g.error}`);
  const recorded = recordedGaps(p0Text);
  if (!g) return { gate: null, gateLine: false, provisional: false, harnesses: [], pending: [], ids: new Set([...STANDING_GAPS, ...recorded]) };
  return {
    gate: g.value,
    gateLine: true,
    provisional: g.provisional,
    harnesses: g.harnesses,
    pending: g.pendingGaps,
    ids: new Set([...g.gaps, ...g.pendingGaps]),
  };
}

/** `REFUSED gate_provisional` territory: the live and app legs wait for the user's answer to G1. */
export const gateRefusal = (accepted) => (!accepted.gateLine || accepted.provisional || accepted.pending.length ? "gate_provisional" : null);

/** The GAPs that apply to a run with these facts: every accepted id but the conditional ones that failed their check. */
export const applicableGaps = (accepted, facts) => new Set([...accepted.ids].filter((id) => !CONDITIONAL_GAPS[id] || CONDITIONAL_GAPS[id](facts)));

export const printGapLines = (applies) => [...applies].sort().map(printedForm);

/** The ids of the `GAP` lines in a run's output. */
export const gapsIn = (output) => new Set(output.split("\n").filter((l) => /^GAP \S/.test(l)).map(gapFromPrinted).filter(Boolean));

/**
 * `unexpected`: printed and not accepted. `inapplicable`: printed and accepted but its fact was not
 * observed. `missing`: applies and not printed. Any of the three fails the run.
 */
export function checkGaps({ accepted, applies, output }) {
  const printed = gapsIn(output);
  const unexpected = [...printed].filter((id) => !accepted.ids.has(id)).sort();
  const inapplicable = [...printed].filter((id) => accepted.ids.has(id) && !applies.has(id)).sort();
  const missing = [...applies].filter((id) => !printed.has(id)).sort();
  return { ok: !unexpected.length && !inapplicable.length && !missing.length, unexpected, inapplicable, missing };
}
