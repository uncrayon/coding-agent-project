// RFC 8785 (JCS) and the replication chain hash; mirrors `packages/protocol/rust/src/jcs.rs`.
// Keys sort by UTF-16 code units (`Array.prototype.sort`), strings escape as `JSON.stringify`
// does, and a number must be a safe integer: hashed shapes carry reals and large integers as
// tagged strings (`SqlJson`), so a bare one is an error rather than a rounding.
import type { ReplEntry } from "./generated/index.ts";

export const GENESIS_SHA = "0".repeat(64);

export function jcs(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isInteger(v)) throw new Error(`bare float ${v}`);
    if (!Number.isSafeInteger(v)) throw new Error(`unsafe integer ${v}`);
    return String(v);
  }
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(jcs).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(o[k])}`).join(",")}}`;
  }
  throw new Error(`not JSON: ${typeof v}`);
}

/** The text an entry's sha hashes: `prev + "\n" + JCS({seq, epoch, ts, kind, cmds, changes})`. */
export function entryHashInput(prev: string, e: Omit<ReplEntry, "sha">): string {
  return `${prev}\n${jcs({ seq: e.seq, epoch: e.epoch, ts: e.ts, kind: e.kind, cmds: e.cmds, changes: e.changes })}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The chain sha of `entries` from genesis; throws on the first entry whose stored sha disagrees. */
export async function chainSha(entries: readonly ReplEntry[]): Promise<string> {
  let prev = GENESIS_SHA;
  for (const e of entries) {
    const sha = await sha256Hex(entryHashInput(prev, e));
    if (sha !== e.sha) throw new Error(`entry ${e.seq} stores sha ${e.sha} but chains to ${sha}`);
    prev = sha;
  }
  return prev;
}
