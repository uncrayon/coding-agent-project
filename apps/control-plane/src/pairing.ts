// Pairing codes (M2-PLAN §2, carry-overs c and d). A code is `<id>-<secret>`: a 4-digit id kept
// in clear so a claim finds its row without hashing, and a 12-digit secret kept as PBKDF2-SHA256
// with a per-code salt. A claim on an unknown or dead id costs no hash; a claim on a live id costs
// exactly one. A wrong secret changes no stored state, so a stranger who sweeps ids cannot close a
// code. Guessing is bounded by the hash gate instead: one PBKDF2 at a time, at most
// 1000 / HASH_GAP_MS per second, so a 10-minute code faces at most 12,000 guesses at 10^12 secrets.
import { isKind, type Kind } from "./scope.ts";

export const ID_DIGITS = 4;
export const SECRET_DIGITS = 12;
export const PBKDF2_ITERATIONS = 100_000;
export const HASH_GAP_MS = 50;
export const MAX_LIVE_PER_KIND = 8;

/**
 * Every bootstrap code is single-use: its first claim closes it. For a kind marked here, the first
 * claim of the kind also kills every later bootstrap code of that kind until the pairing epoch is
 * raised, and none works while a credential of the kind is live (M1 §3.5). A viewer's does not
 * die: a viewer only reads, and the shell mints one whenever it turns view-only (docs/M5.1-PLAN.md §1.2).
 */
export const DIES_AT_FIRST_CLAIM: Record<Kind, boolean> = { node: true, device: true, viewer: false, desktop: true };

/** The phone's code is on the setup window's screen for a person to read, so it keeps M5's hour. */
export const M5_DEVICE_TTL_MS = 60 * 60_000;

/**
 * How long a bootstrap code lives after UserDO first sees its hash. The shell claims a desktop or
 * viewer code from its own memory at once, so a minute is plenty; `ALETHIO_BOOTSTRAP_TTL_MS`
 * only shortens these (tests) and sets the node's.
 */
export const BOOTSTRAP_TTL_MS: Record<Exclude<Kind, "node">, number> = { desktop: 60_000, viewer: 60_000, device: M5_DEVICE_TTL_MS };

export const bootstrapTtl = (kind: Kind, envTtlMs: number): number => (kind === "node" ? envTtlMs : Math.min(BOOTSTRAP_TTL_MS[kind], envTtlMs));

export interface CodeRow {
  id: string;
  kind: Kind;
  salt: string;
  hash: string;
  created_by: string;
  expires_at: number;
  /** The device that claimed it. */
  closed_by: string | null;
  /** M4: SHA-256 of the pairing link's ticket; null for a bootstrap code or one minted before M4. */
  ticket_sha256?: string | null;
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

/** An IPv4 address as is; an IPv6 address as its /64, which one host can fill with addresses. */
function addressSource(addr: string): Source | null {
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr)?.[1];
  if (v4) return `ip:${v4}`;
  if (!/^[0-9a-f:]+$/i.test(addr)) return null;
  const [head = "", tail] = addr.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `ip6:${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/**
 * Where a claim came from, by what the runtime vouches for and no client can forge. Local workerd
 * records the socket peer in `cf.clientIp` and injects `x-alethio-listener` per socket, replacing
 * any client-sent value: the source is the listener and the peer address. Cloudflare's edge sets
 * `cf.colo` and overwrites `cf-connecting-ip`: the source is that address. Anything else (Celld,
 * unverified) gets the listener if workerd named one, else `unknown`. Client headers alone never
 * mint a source.
 */
export function sourceOf(req: { headers: Headers; cf?: unknown }): Source {
  const cf = (req.cf ?? {}) as { clientIp?: unknown; colo?: unknown };
  const named = req.headers.get("x-alethio-listener");
  const listener = named === "loopback" || named === "lan" ? `listener:${named}` : null;
  if (typeof cf.clientIp === "string") {
    const peer = addressSource(cf.clientIp.replace(/^\[(.*)\]:\d+$/, "$1").replace(/^([\d.]+):\d+$/, "$1"));
    return [listener ?? "listener:other", peer].filter(Boolean).join("/");
  }
  const edge = typeof cf.colo === "string" ? req.headers.get("cf-connecting-ip") : null;
  return (edge && addressSource(edge)) || listener || "unknown";
}

export const GATE_LIMITS = { perSource: 2, total: 32 } as const;
/** Claims carrying their code's pairing-link ticket (M4 carry-over a): served first, at most this many waiting. */
export const TICKET_LANE = 8;

export class GateRefused extends Error {}

type Queued = { key: string; run: () => Promise<void>; refuse: (e: GateRefused) => void };

/**
 * PBKDF2 one call at a time, each starting at least `gapMs` after the previous one, so the M2
 * guessing bound holds. Each source has its own queue of at most `perSource` entries, at most
 * `total` wait in all, and one source cannot queue the same code id twice; sources are served
 * round-robin. When `total` are waiting, a claim from a source with nothing queued takes the slot
 * of the newest claim from a source holding two, so it is refused only while `total` distinct
 * sources wait. A flood can neither grow memory nor push a claim from another source back by
 * more than one round.
 */
export class Gate {
  private queues = new Map<Source, Queued[]>();
  private tickets: Queued[] = [];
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

  /**
   * Hashes the claim of a code whose link ticket checked, ahead of every source queue: a flood on
   * the shared queues delays it by at most the hash in flight. FIFO, at most `TICKET_LANE` waiting.
   */
  runTicket(codeId: string, secret: string, saltHex: string): Promise<string> {
    if (this.tickets.length >= TICKET_LANE || this.tickets.some((x) => x.key === codeId)) return Promise.reject(new GateRefused("ticket lane full"));
    return new Promise<string>((resolve, reject) => {
      this.tickets.push({ key: codeId, run: () => this.hash(secret, saltHex).then(resolve, reject), refuse: reject });
      void this.pump();
    });
  }

  /** Hashes `secret` in `source`'s turn, or throws `GateRefused` without hashing. */
  run(source: Source, codeId: string, secret: string, saltHex: string): Promise<string> {
    const q = this.queues.get(source) ?? [];
    const full = new GateRefused(`claim queue full for ${source}`);
    if (q.length >= this.limits.perSource || q.some((x) => x.key === codeId)) return Promise.reject(full);
    if (this.size() >= this.limits.total) {
      const donor = q.length ? undefined : [...this.queues.values()].reduce<Queued[] | undefined>((m, x) => (x.length > 1 && x.length > (m?.length ?? 1) ? x : m), undefined);
      if (!donor) return Promise.reject(full);
      donor.pop()!.refuse(new GateRefused("claim queue full: slot given to another source"));
    }
    return new Promise<string>((resolve, reject) => {
      q.push({ key: codeId, run: () => this.hash(secret, saltHex).then(resolve, reject), refuse: reject });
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
        let item = this.tickets.shift();
        if (!item) {
          const source = this.order.shift();
          if (source === undefined) return;
          const q = this.queues.get(source)!;
          item = q.shift()!;
          if (q.length) this.order.push(source);
          else this.queues.delete(source);
        }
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

export function sameHex(a: string, b: string): boolean {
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
  kind: Kind,
  now: number,
  bootstrapAlive: (kind: Kind) => boolean,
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
  kind: Kind;
}

export function parseBootstrap(raw: string | undefined): BootstrapCode[] {
  const out: BootstrapCode[] = [];
  for (const entry of (raw ?? "").split(",")) {
    const [id, salt, hash, kind] = entry.trim().split(":");
    if (id && /^\d{4}$/.test(id) && salt && /^[0-9a-f]{32}$/.test(salt) && hash && /^[0-9a-f]{64}$/.test(hash) && isKind(kind)) {
      out.push({ id, salt, hash, kind });
    }
  }
  return out;
}

/** `POST /api/pair/claim` and `/api/pair/codes` bodies; a claim may carry M4's pairing `ticket`. */
export function claimRequest(text: string): { code: string; kind: Kind; name: string; ticket: string | null } | null {
  const o = jsonObject(text);
  if (!o || typeof o.code !== "string" || !isKind(o.kind) || typeof o.name !== "string") return null;
  return { code: o.code, kind: o.kind, name: o.name, ticket: typeof o.ticket === "string" && o.ticket.length <= 64 ? o.ticket : null };
}

export function codesRequest(text: string): { kind: Kind } | null {
  const o = jsonObject(text);
  return o && isKind(o.kind) ? { kind: o.kind } : null;
}

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
