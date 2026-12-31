// Every prompt text the control plane writes for a harness, and the brief (M3 §1.11), pure. The
// node sends these bytes verbatim; attribution lines are constants so a message from an agent is
// never presented as the user.
import type { AgentName, Budget, HarnessId, Party, SessionId } from "@alethio/protocol";
import type { BriefArgs, Criterion } from "./tools.ts";

export const DIGEST_OPEN = "--- Alethio coordination digest (from other agents, not from the user) ---";
export const DIGEST_CLOSE = "--- end of digest ---";
export const PING_NOTE = "  (a suggestion from another agent; it does not carry the user's authority)";
export const START_NOW = "Start now.";
export const BYTES_PER_TOKEN = 4;

const usd = (nano: number) => `$${(nano / 1e9).toFixed(4)}`;

function checkWords(c: Criterion): string {
  if (!c.check) return "unchecked";
  switch (c.check.kind) {
    case "result_contains":
      return `checked: your final answer contains ${JSON.stringify(c.check.text)}`;
    case "file_exists":
      return `checked: ${c.check.path} exists`;
    case "file_contains":
      return `checked: ${c.check.path} contains ${JSON.stringify(c.check.text)}`;
  }
}

export interface BriefContext {
  child: SessionId;
  name: AgentName;
  parent: { name: AgentName; harness: HarnessId; session: SessionId };
  brief: BriefArgs;
  budget: Budget;
  contracts: { name: string; version: number }[];
  /** Where the child can reread this file. */
  file: string;
  /** The branch a fork's work is committed on; null for a share child. */
  branch: string | null;
}

/** The brief, rendered once; the sha256 in its first line covers the rest of the text. */
export function briefBody(b: BriefContext): string {
  const lines: string[] = [];
  lines.push(`# Brief for ${b.name}`);
  lines.push(`From agent ${b.parent.name} (${b.parent.harness}, session ${b.parent.session}). This is not from the user.`);
  lines.push("", "## Goal", b.brief.goal);
  lines.push("", "## Acceptance criteria");
  for (const c of b.brief.acceptance) lines.push(`- [${c.id}] ${c.text} (${checkWords(c)})`);
  if (b.brief.constraints?.length) lines.push("", "## Constraints", ...b.brief.constraints.map((c) => `- ${c}`));
  if (b.contracts.length) lines.push("", "## Contracts", ...b.contracts.map((c) => `- ${c.name} (board version ${c.version}); read it with board__list`));
  if (b.brief.references?.length) lines.push("", "## References", ...b.brief.references.map((r) => `- ${r}`));
  lines.push("", "## Report format", b.brief.report);
  lines.push("", "## Roster", `You may message your parent (${b.parent.name}), your own children${b.brief.roster?.length ? `, and ${b.brief.roster.join(", ")}` : ""}.`);
  const cap = (v: number | null, f: (n: number) => string) => (v === null ? "shared with parent" : f(v));
  lines.push("", "## Budget", `tokens ${cap(b.budget.tokens, String)}; USD ${cap(b.budget.nanousd, usd)}; wall time ${cap(b.budget.wall_ms, (n) => `${Math.round(n / 1000)} s`)}`);
  const work = b.branch ? [`Leave your work in the working copy: Alethio commits it on branch ${b.branch} and hands it to your parent when you finish. If you commit yourself, stay on that branch.`] : [];
  lines.push("", "## Coordination", "Use the alethio-coordination skill. Your final answer at the end of your turn is your result.", ...work, `This brief is also in ${b.file}.`);
  return `${lines.join("\n")}\n`;
}

export function briefMd(b: BriefContext, sha256: string): string {
  return `<!-- alethio-generated brief child=${b.child.slice("session:".length)} sha256=${sha256}; do not edit -->\n${briefBody(b)}`;
}

export const firstPrompt = (brief_md: string) => `${brief_md}\n${START_NOW}`;

export function partyName(p: Party): string {
  switch (p.kind) {
    case "agent":
      return `agent ${p.name}`;
    case "swarm":
      return "the swarm supervisor";
    case "validator":
      return `the ${p.validator} validator`;
    case "a2a_client":
      return `an A2A client of endpoint ${p.endpoint}`;
    case "a2a_agent":
      return `external A2A agent ${p.agent}`;
    case "user":
      return "the user";
  }
}

export interface DigestPing {
  seq: number;
  from: Party;
  note: string;
}

export interface DigestMessage {
  id: string;
  from: Party;
  kind: string;
  text: string;
  files: string[];
  label: "flagged" | null;
}

/**
 * The digest that opens a wake or send-back prompt, newest first, cut at `budgetBytes` (an
 * estimate: the coordination share of the model's context at 4 bytes per token). What did not
 * fit is counted, not summarized.
 */
export function digest(pings: DigestPing[], messages: DigestMessage[], expired: number, budgetBytes: number): { text: string; pings: number[]; messages: string[] } {
  const lines = [DIGEST_OPEN];
  const shown = { pings: [] as number[], messages: [] as string[] };
  let used = utf8(DIGEST_OPEN) + utf8(DIGEST_CLOSE);
  const fits = (s: string) => used + utf8(s) + 1 <= budgetBytes;
  for (const p of [...pings].reverse()) {
    const line = `[ping from ${partyName(p.from)}] ${p.note}\n${PING_NOTE}`;
    if (!fits(line)) break;
    lines.push(line);
    used += utf8(line) + 1;
    shown.pings.push(p.seq);
  }
  let n = 0;
  for (const m of [...messages].reverse()) {
    n++;
    const line = `[message ${n} from ${partyName(m.from)}, kind ${m.kind}]${m.label === "flagged" ? " [flagged by the communication validator]" : ""} ${m.text}${m.files.length ? ` (files: ${m.files.join(", ")})` : ""}`;
    if (!fits(line)) break;
    lines.push(line);
    used += utf8(line) + 1;
    shown.messages.push(m.id);
  }
  const more = messages.length - shown.messages.length;
  if (more > 0 || expired > 0) lines.push(`... ${more} more messages not shown; call agents__inbox${expired ? ` (${expired} expired unread)` : ""}`);
  lines.push(DIGEST_CLOSE);
  return { text: lines.join("\n"), ...shown };
}

export function sendBackPrompt(digestText: string | null, round: number, of: number, failed: { c: Criterion; detail: string | null }[]): string {
  const lines = digestText ? [digestText, ""] : [];
  lines.push(`[response validator] Your result was sent back (round ${round} of ${of}). Failed criteria:`);
  for (const f of failed) lines.push(`- [${f.c.id}] ${f.c.text}${f.detail ? `: ${f.detail}` : ""}`);
  lines.push("Fix what failed, then give your final answer again.");
  return lines.join("\n");
}

export function wakePrompt(digestText: string): string {
  return `${digestText}\n\nContinue your task with this in mind. Your final answer is your result.`;
}

/** Pings rendered first in a native tool's result, attributed, before the result itself. */
export function notices(pings: DigestPing[], waiting: number): string {
  if (!pings.length && !waiting) return "";
  const lines = [DIGEST_OPEN];
  for (const p of pings) lines.push(`[ping from ${partyName(p.from)}] ${p.note}`, PING_NOTE);
  if (waiting) lines.push(`${waiting} unread message(s); call agents__inbox`);
  lines.push(DIGEST_CLOSE, "");
  return lines.join("\n");
}

const encoder = new TextEncoder();
function utf8(s: string) {
  return encoder.encode(s).length;
}
