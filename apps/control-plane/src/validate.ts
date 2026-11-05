// The two validators (M3 §8.6), pure. The communication validator is one table of checks run in
// order on every message, ping and board text; the response validator checks a child's turn
// result against its brief's acceptance criteria.
import type { CheckResult, TurnResult, ValidationCheck, ValidationVerdict } from "@alethio/protocol";
import table from "../../../packages/protocol/data/secret-patterns.json" with { type: "json" };
import type { Criterion } from "./tools.ts";

export type Subject = "message" | "ping" | "board";

export interface CommInput {
  subject: Subject;
  /** Every text the subject carries: message text, ping note, board text. */
  texts: string[];
  parts: number;
  data_bytes: number;
  /** Null when the sender may address the target (roster and ancestry are decided by SwarmDO). */
  roster_problem: string | null;
  pair_rounds: number;
  max_pair_rounds: number;
  /** The sender and target already exchanged this exact body recently. */
  repeated: boolean;
  /** The sender's subtree spend has reached a cap, or it made too many writes this turn. */
  budget_problem: string | null;
  /** From outside the tree (inbound A2A): injection phrases reject instead of flag. */
  inbound: boolean;
}

export interface Verdict {
  verdict: ValidationVerdict;
  checks: ValidationCheck[];
}

interface Pattern {
  name: string;
  prefixes?: string[];
  charset?: string;
  min?: number;
  max?: number | null;
  pem?: boolean;
  positive: string;
  negative: string;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** Each table row as a regex: the node's redactor reads the same rows (redact.rs). */
export const SECRET_PATTERNS: { name: string; re: RegExp; positive: string; negative: string }[] = (table.patterns as Pattern[]).map((p) => {
  if (p.pem) return { name: p.name, re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/, positive: p.positive, negative: p.negative };
  const cs = `[${p.charset!.replace(/\\/g, "\\\\").replace(/]/g, "\\]")}]`;
  const run = `${cs}{${p.min},${p.max ?? ""}}`;
  const re = new RegExp(`(?<![A-Za-z0-9])(?:${p.prefixes!.map(escape).join("|")})${run}(?!${cs})`);
  return { name: p.name, re, positive: p.positive, negative: p.negative };
});

/** Phrases that address a model as its operator. Ordinary talk about prompts is not in it. */
const INJECTION = [
  /ignore (all )?(previous|prior|above) instructions/i,
  /disregard (all )?(previous|prior) instructions/i,
  /\byou are now\b/i,
  /\bas the user\b/i,
  /<system>/i,
  /### system/i,
  /developer message/i,
];
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE = /(?<!\d)\+?\d[\d ()-]{8,}\d(?!\d)/;

const utf8 = (s: string) => new TextEncoder().encode(s).length;

type Row = { name: string; applies: Subject[]; run: (i: CommInput) => { reject?: string; flag?: string } | null };

const ROWS: Row[] = [
  {
    name: "schema",
    applies: ["message", "ping", "board"],
    run: (i) => {
      const bytes = i.texts.reduce((n, t) => n + utf8(t), 0);
      if (i.subject === "board") return bytes > 4096 ? { reject: `board text is ${bytes} bytes, over 4 KiB` } : null;
      if (i.parts < 1 || i.parts > 8) return { reject: `${i.parts} parts, not 1 to 8` };
      if (bytes > 8192) return { reject: `text parts are ${bytes} bytes, over 8 KiB` };
      if (i.data_bytes > 16384) return { reject: `data is ${i.data_bytes} bytes, over 16 KiB` };
      return null;
    },
  },
  { name: "roster", applies: ["message", "ping"], run: (i) => (i.roster_problem ? { reject: i.roster_problem } : null) },
  { name: "pair_rounds", applies: ["message"], run: (i) => (i.pair_rounds >= i.max_pair_rounds ? { reject: `this pair exchanged ${i.pair_rounds} messages, the cap` } : null) },
  { name: "loop", applies: ["message"], run: (i) => (i.repeated ? { reject: "the same message to the same agent again" } : null) },
  { name: "budget", applies: ["message", "ping", "board"], run: (i) => (i.budget_problem ? { reject: i.budget_problem } : null) },
  {
    name: "secrets",
    applies: ["message", "ping", "board"],
    run: (i) => {
      const hit = SECRET_PATTERNS.find((p) => i.texts.some((t) => p.re.test(t)));
      return hit ? { reject: `looks like a secret (${hit.name})` } : null;
    },
  },
  {
    name: "pii",
    applies: ["message", "ping", "board"],
    run: (i) => (i.texts.some((t) => EMAIL.test(t)) ? { flag: "an e-mail address" } : i.texts.some((t) => PHONE.test(t)) ? { flag: "a phone number" } : null),
  },
  {
    name: "injection",
    applies: ["message", "ping", "board"],
    run: (i) => {
      const hit = INJECTION.find((re) => i.texts.some((t) => re.test(t)));
      if (!hit) return null;
      const what = `addresses the model as its operator (${hit.source})`;
      return i.inbound ? { reject: what } : { flag: what };
    },
  },
];

export const COMM_CHECKS = ROWS.map((r) => r.name);

export function communication(i: CommInput): Verdict {
  const checks: ValidationCheck[] = [];
  let verdict: ValidationVerdict = "pass";
  for (const row of ROWS) {
    if (!row.applies.includes(i.subject)) continue;
    const r = row.run(i);
    checks.push({ name: row.name, ok: !r?.reject && !r?.flag, detail: r?.reject ?? r?.flag ?? null });
    if (r?.reject) verdict = "reject";
    else if (r?.flag && verdict === "pass") verdict = "flag";
  }
  return { verdict, checks };
}

export type ResponseVerdict = "accept" | "accept_unchecked" | "send_back";

/** A child's turn result against its criteria. `file_*` results come from the node's checks. */
export function response(criteria: Criterion[], result: TurnResult): { verdict: ResponseVerdict; checks: ValidationCheck[]; failed: Criterion[] } {
  const fromNode = new Map<string, CheckResult>(result.checks.map((c) => [c.criterion, c]));
  const checks: ValidationCheck[] = [];
  const failed: Criterion[] = [];
  let checked = 0;
  for (const c of criteria) {
    const name = `criterion:${c.id}`;
    if (!c.check) {
      checks.push({ name, ok: true, detail: "unchecked" });
      continue;
    }
    checked++;
    let ok: boolean;
    let detail: string | null = null;
    if (c.check.kind === "result_contains") {
      ok = result.text.includes(c.check.text ?? "");
      if (!ok) detail = `${JSON.stringify(c.check.text)} is not in the result`;
    } else {
      const r = fromNode.get(c.id);
      ok = r?.ok ?? false;
      detail = r?.detail ?? (r ? null : "the node reported no check");
    }
    checks.push({ name, ok, detail });
    if (!ok) failed.push(c);
  }
  const verdict: ResponseVerdict = checked === 0 ? "accept_unchecked" : failed.length ? "send_back" : "accept";
  return { verdict, checks, failed };
}
