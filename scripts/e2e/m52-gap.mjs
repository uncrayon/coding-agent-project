// The GAP printer and its check (docs/M5.2-PLAN.md §6). G1 accepts a set of `GAP`s; a run prints the
// ones that apply and fails when it prints one outside the accepted set or misses one that applies.
//
//   const accepted = acceptedGaps(p0Text);            { gate, source, ids:Set, conditional:Set }
//   const applies  = applicableGaps(accepted, facts)  Set; facts = { storage: "plain" | "wrapped" | "none" | null }
//   printGapLines(applies)                            ["GAP <id>", ...]
//   checkGaps({ accepted, applies, output })          { ok, unexpected:[], missing:[] }
//
// The accepted set is the standing ids of §3 and G1, every id on the `GATE` line, and every
// `GAP <id>` a P0 row recorded. Until G1 writes the `GATE` line the set is the standing ids and
// whatever the rows recorded. A build-condition GAP applies only when the run observed its fact.

/** §3's standing GAPs (also G1's list). */
export const STANDING_GAPS = [
  "plan_calls_by_agent", "worktree_code_residue", "gateway_sessions_unsandboxed", "shared_gitdir_refs", "openai_other_tools_clause_unconfirmed",
  "grant_plaintext_same_uid", "login_admin_reachable_without_login_on", "sandbox_reads_outside_listed_denies", "loopback_tcp_services_reachable",
  "unsandboxed_session_survivors", "orphaned_rotated_refresh_token", "grant_survives_node_removal", "control_plane_can_start_plan_sessions",
];

/** GAPs that apply only when the run observed the fact: id -> the check on the run's facts. */
export const CONDITIONAL_GAPS = {
  grant_plaintext_same_uid: (facts) => facts.storage === "plain",
};

const SNAKE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;
const ROW_GAP = /\bGAP[ \t]+([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g;

/** The accepted set read from the text of docs/M5.2-P0.md. */
export function acceptedGaps(p0Text) {
  const lines = p0Text.split("\n");
  const gateLine = lines.find((l) => /^\s*`?GATE\b/.test(l)) ?? null;
  const gate = gateLine?.match(/GATE\s+G1=([A-Z_]+)/)?.[1] ?? null;
  const fromGate = gateLine ? [...gateLine.replace(/GATE\s+G1=[A-Z_]+/, "").matchAll(SNAKE)].map((m) => m[0]) : [];
  const fromRows = lines.filter((l) => l !== gateLine).flatMap((l) => [...l.matchAll(ROW_GAP)].map((m) => m[1]));
  return {
    gate,
    gateLine: gateLine !== null,
    ids: new Set([...STANDING_GAPS, ...fromGate, ...fromRows]),
    rowRecorded: new Set(fromRows),
    gateListed: new Set(fromGate),
  };
}

/** The GAPs that apply to a run with these facts: every accepted id but the conditional ones that failed their check. */
export function applicableGaps(accepted, facts) {
  return new Set([...accepted.ids].filter((id) => !CONDITIONAL_GAPS[id] || CONDITIONAL_GAPS[id](facts)));
}

export const printGapLines = (applies) => [...applies].sort().map((id) => `GAP ${id}`);

/** `GAP <id>` lines in a run's output. */
export const gapsIn = (output) => new Set([...output.matchAll(/^GAP[ \t]+([a-z][a-z0-9_]*)\b/gm)].map((m) => m[1]));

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
