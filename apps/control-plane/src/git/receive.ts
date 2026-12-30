// Receive-pack's wire and its ref policy (docs/M4-PLAN.md §1.8, M0-5). A pusher sees trunk and its
// own namespace `alethio/<pusher>[/...]`; every rule a command meets is decided by the class of the
// ref it names, in one table.
import { isBranchRef } from "@alethio/protocol";
import { band, concat, FLUSH, pkt, readPkts, ZERO } from "./pktline.ts";

export const RECEIVE_CAPS = "report-status delete-refs side-band-64k ofs-delta no-thin quiet agent=alethio/0";
/** The command list ahead of the pack; far above any real push's. */
export const COMMANDS_MAX_BYTES = 64 * 1024;
/** `import`: the pusher `alethio-node repo push` uses for a human's import. */
export const PUSHER = /^(?:[0-7][0-9A-HJKMNP-TV-Z]{25}|import)$/;

export interface Command {
  old: string;
  new: string;
  ref: string;
}

export interface PushRequest {
  commands: Command[];
  caps: string[];
  pack: Uint8Array;
}

export type Outcome = { ref: string; ok: true } | { ref: string; ok: false; reason: string };

/** The commands and the pack after them; throws on anything that is not a receive-pack request. */
export function parseRequest(body: Uint8Array): PushRequest {
  const { lines, rest } = readPkts(body, true);
  const commands: Command[] = [];
  let caps: string[] = [];
  for (const line of lines) {
    if (line === null) break;
    const nul = line.indexOf("\0");
    const cmd = nul < 0 ? line : line.slice(0, nul);
    if (commands.length === 0 && nul >= 0) caps = line.slice(nul + 1).trim().split(" ");
    const [old, neu, ref, extra] = cmd.split(" ");
    if (!old || !neu || !ref || extra !== undefined || !/^[0-9a-f]{40}$/.test(old) || !/^[0-9a-f]{40}$/.test(neu)) throw new Error(`bad command ${JSON.stringify(cmd)}`);
    commands.push({ old, new: neu, ref });
  }
  if (new Set(commands.map((c) => c.ref)).size !== commands.length) throw new Error("a ref named twice");
  return { commands, caps, pack: rest };
}

/** Whose a ref is, from where the pusher stands. */
export type RefClass = "trunk" | "own" | "foreign" | "invalid";

/**
 * A pusher owns `alethio/<pusher>`, `alethio/<pusher>/...` and `alethio/snap/<pusher>/...`. The last
 * exists because git refs cannot be both a file and a directory: while `alethio/<pusher>` exists,
 * `alethio/<pusher>/x` is refused (`conflict` below), so fork snapshots live beside it.
 */
export function classify(ref: string, trunk: string, pusher: string): RefClass {
  if (!isBranchRef(ref)) return "invalid";
  if (ref === `refs/heads/${trunk}`) return "trunk";
  const own = `refs/heads/alethio/${pusher}`;
  return ref === own || ref.startsWith(`${own}/`) || ref.startsWith(`refs/heads/alethio/snap/${pusher}/`) ? "own" : "foreign";
}

/** A trunk a human may pick: a branch name outside the agents' `alethio/` namespace. */
export const trunkOk = (t: string) => isBranchRef(`refs/heads/${t}`) && t !== "alethio" && !t.startsWith("alethio/");

/** Why a new ref cannot be created next to `existing` refs: one is a directory of the other (git's D/F rule). */
export function conflict(ref: string, existing: string[]): string | null {
  const hit = existing.find((r) => r.startsWith(`${ref}/`) || ref.startsWith(`${r}/`));
  return hit ? `cannot lock ref '${ref}': '${hit}' exists` : null;
}

/**
 * What a pusher may do to each class of ref, and only `import` may move trunk at all. Every
 * advertised ref also needs `old` equal to its tip.
 */
const RULES: Record<RefClass, { may: true; delete: boolean; force: boolean } | { may: false; why: string }> = {
  trunk: { may: true, delete: false, force: false },
  own: { may: true, delete: true, force: true },
  foreign: { may: false, why: "outside your namespace: push alethio/<you>/..." },
  invalid: { may: false, why: "not a branch name" },
};

/**
 * Null when `c` may land on a ref now at `tip`; otherwise the reason git prints. `isAncestor`
 * answers from every commit the remote knows, the pushed pack's included.
 */
export function refuse(c: Command, cls: RefClass, pusher: string, tip: string, isAncestor: (anc: string, desc: string) => boolean): string | null {
  const rule = RULES[cls];
  if (!rule.may) return rule.why;
  if (cls === "trunk" && pusher !== "import") return "trunk moves only by an import from your home machine; push alethio/<you>/...";
  const short = (s: string) => s.slice(0, 7);
  if (c.old !== tip) {
    const kind = c.new !== ZERO && tip !== ZERO && !isAncestor(tip, c.new) ? "non-fast-forward" : "stale old value";
    return `${kind} (ref is at ${short(tip)}, push expected ${short(c.old)})`;
  }
  if (c.new === ZERO) return rule.delete ? null : "trunk cannot be deleted";
  if (tip !== ZERO && !rule.force && !isAncestor(tip, c.new)) return "non-fast-forward: trunk moves only by fast-forward";
  return null;
}

/** `report-status`, inside side-band 1 when the client asked for it. */
export function reportStatus(unpack: string, outcomes: Outcome[], sideband: boolean): Uint8Array {
  const report = concat([pkt(`unpack ${unpack}\n`), ...outcomes.map((o) => pkt(o.ok ? `ok ${o.ref}\n` : `ng ${o.ref} ${o.reason}\n`)), FLUSH]);
  return sideband ? concat([band(1, report), FLUSH]) : report;
}

/** The commands of a body that will not be stored (over the cap, or not a pack): best effort, for the report. */
export function commandsOf(head: Uint8Array): { commands: Command[]; sideband: boolean } {
  try {
    const r = parseRequest(head);
    return { commands: r.commands, sideband: r.caps.includes("side-band-64k") };
  } catch {
    return { commands: [], sideband: false };
  }
}
