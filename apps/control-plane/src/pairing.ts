// Pairing codes (M2-PLAN §2, carry-overs c and d). A code is `<id>-<secret>`: a 4-digit id kept
// in clear so a claim finds its row without hashing, and a 12-digit secret kept as PBKDF2-SHA256
// with a per-code salt. A claim on an unknown or dead id costs no hash; a claim on a live id costs
// exactly one. A wrong secret changes no stored state, so a stranger who sweeps ids cannot close a
// code. Guessing is bounded by the hash gate instead: one PBKDF2 at a time, at most
// 1000 / HASH_GAP_MS per second, so a 10-minute code faces at most 12,000 guesses at 10^12 secrets.
import type { PairKind } from "@alethio/protocol";

export const ID_DIGITS = 4;
export const SECRET_DIGITS = 12;
export const PBKDF2_ITERATIONS = 100_000;
export const HASH_GAP_MS = 50;
export const MAX_LIVE_PER_KIND = 8;

export interface CodeRow {
  id: string;
  kind: PairKind;
  salt: string;
  hash: string;
  created_by: string;
  expires_at: number;
  /** The device that claimed it. */
  closed_by: string | null;
}

/** PBKDF2-SHA256 of `secret` under the hex `salt`, as hex. Injectable so tests count calls. */
export type Hash = (secret: string, saltHex: string) => Promise<string>;

const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));

export const pbkdf2: Hash = async (secret, saltHex) => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unhex(saltHex), iterations: PBKDF2_ITERATIONS }, key, 256));
};

/** Who a claim came from, as far as the control plane can tell (M3 §1.13, carry-over a). */
export type Source = string;

/** `ip:<addr>` behind Cloudflare; on local workerd the listener the socket injects; else `unknown`. */
export function sourceOf(headers: Headers): Source {
  const ip = headers.get("cf-connecting-ip");
  if (ip) return `ip:${ip}`;
  const listener = headers.get("x-alethio-listener");
  return listener === "loopback" || listener === "lan" ? `listener:${listener}` : "unknown";
}

export const GATE_LIMITS = { perSource: 2, total: 32 } as const;

export class GateRefused extends Error {}

type Queued = { key: string; run: () => Promise<void> };

/**
 * PBKDF2 one call at a time, each starting at least `gapMs` after the previous one, so the M2
 * guessing bound holds. Each source has its own queue of at most `perSource` entries, at most
 * `total` wait in all, and one source cannot queue the same code id twice; sources are served
 * round-robin. A full queue refuses at once, so a flood can neither grow memory nor push a claim
 * from another source back by more than one round.
 */
export class Gate {
  private queues = new Map<Source, Queued[]>();
  private order: Source[] = [];
  private busy = false;
  private nextStart = 0;
  private hash: Hash;
  private gapMs: number;
  private limits: { perSource: number; total: number };
  private now: () => number;

  constructor(hash: Hash, gapMs: number, limits: { perSource: number; total: number } = GATE_LIMITS, now: () => number = Date.now) {
    this.hash = hash;
    this.gapMs = gapMs;
    this.limits = limits;
    this.now = now;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  size(): number {
    let n = 0;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }

  /** Hashes `secret` in `source`'s turn, or throws `GateRefused` without hashing. */
  run(source: Source, codeId: string, secret: string, saltHex: string): Promise<string> {
    const q = this.queues.get(source) ?? [];
    if (q.length >= this.limits.perSource || this.size() >= this.limits.total || q.some((x) => x.key === codeId)) {
      return Promise.reject(new GateRefused(`claim queue full for ${source}`));
    }
    return new Promise<string>((resolve, reject) => {
      q.push({ key: codeId, run: () => this.hash(secret, saltHex).then(resolve, reject) });
      this.queues.set(source, q);
      if (!this.order.includes(source)) this.order.push(source);
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (;;) {
        const source = this.order.shift();
        if (source === undefined) return;
        const q = this.queues.get(source)!;
        const item = q.shift()!;
        if (q.length) this.order.push(source);
        else this.queues.delete(source);
        const wait = this.nextStart - this.now();
        if (wait > 0) await this.sleep(wait);
        this.nextStart = this.now() + this.gapMs;
        await item.run();
      }
    } finally {
      this.busy = false;
    }
  }
}

export const newSalt = () => hex(crypto.getRandomValues(new Uint8Array(16)));

/** The digits of a typed code split into id and secret; any separators are ignored. */
export function parseCode(code: string): { id: string; secret: string } | null {
  const digits = code.replace(/\D/g, "");
  if (digits.length !== ID_DIGITS + SECRET_DIGITS) return null;
  return { id: digits.slice(0, ID_DIGITS), secret: digits.slice(ID_DIGITS) };
}

export const formatCode = (id: string, secret: string) => `${id}-${secret}`;

export function randomDigits(n: number): string {
  const max = 10n ** BigInt(n);
  const limit = (1n << 64n) - ((1n << 64n) % max);
  for (;;) {
    const r = crypto.getRandomValues(new BigUint64Array(1))[0]!;
    if (r < limit) return String(r % max).padStart(n, "0");
  }
}

export const isLive = (row: CodeRow, now: number) => row.closed_by === null && row.expires_at > now;

function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export type Verdict = { kind: "match"; row: CodeRow } | { kind: "wrong_secret"; row: CodeRow } | { kind: "no_code" };

/**
 * Checks a claim against the row its id names. Hashes only when that row is live and of `kind`
 * (and, for a bootstrap code, `bootstrapAlive`), so a claim costs at most one PBKDF2.
 */
export async function verify(
  find: (id: string) => CodeRow | undefined,
  hash: Hash,
  code: string,
  kind: PairKind,
  now: number,
  bootstrapAlive: (kind: PairKind) => boolean,
): Promise<Verdict> {
  const parsed = parseCode(code);
  const row = parsed && find(parsed.id);
  if (!parsed || !row || row.kind !== kind || !isLive(row, now)) return { kind: "no_code" };
  if (row.created_by === "bootstrap" && !bootstrapAlive(kind)) return { kind: "no_code" };
  return sameHex(await hash(parsed.secret, row.salt), row.hash) ? { kind: "match", row } : { kind: "wrong_secret", row };
}

/** `ALETHIO_BOOTSTRAP_CODES`: comma-separated `<id>:<salt hex>:<hash hex>:<kind>`. */
export interface BootstrapCode {
  id: string;
  salt: string;
  hash: string;
  kind: PairKind;
}

export function parseBootstrap(raw: string | undefined): BootstrapCode[] {
  const out: BootstrapCode[] = [];
  for (const entry of (raw ?? "").split(",")) {
    const [id, salt, hash, kind] = entry.trim().split(":");
    if (id && /^\d{4}$/.test(id) && salt && /^[0-9a-f]{32}$/.test(salt) && hash && /^[0-9a-f]{64}$/.test(hash) && (kind === "node" || kind === "device")) {
      out.push({ id, salt, hash, kind });
    }
  }
  return out;
}
