// Git's pkt-line framing and side-band (gitprotocol-common, gitprotocol-pack), and request bodies
// read under a byte cap (docs/M4-PLAN.md §1.8).

const enc = new TextEncoder();
const dec = new TextDecoder();
/** Largest side-band payload: 65520 minus the 4-byte length and the band byte. */
const SIDEBAND_MAX = 65515;

export const ZERO = "0".repeat(40);
export const FLUSH = enc.encode("0000");

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function pkt(data: string | Uint8Array): Uint8Array {
  const b = typeof data === "string" ? enc.encode(data) : data;
  return concat([enc.encode((b.length + 4).toString(16).padStart(4, "0")), b]);
}

/** `data` on side-band channel `n` (1 pack data, 2 progress, 3 error), split into packets. */
export function band(n: 1 | 2 | 3, data: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [];
  for (let i = 0; i < data.length; i += SIDEBAND_MAX) out.push(pkt(concat([Uint8Array.of(n), data.subarray(i, i + SIDEBAND_MAX)])));
  return concat(out);
}

/** pkt-lines as text (null for a flush), up to the first flush when `stopAtFlush`, and the bytes after them. */
export function readPkts(buf: Uint8Array, stopAtFlush: boolean): { lines: (string | null)[]; rest: Uint8Array } {
  const lines: (string | null)[] = [];
  let pos = 0;
  while (pos + 4 <= buf.length) {
    const len = parseInt(dec.decode(buf.subarray(pos, pos + 4)), 16);
    if (Number.isNaN(len) || (len > 0 && len < 4) || pos + len > buf.length) throw new Error(`bad pkt-line at ${pos}`);
    if (len === 0) {
      pos += 4;
      lines.push(null);
      if (stopAtFlush) break;
      continue;
    }
    lines.push(dec.decode(buf.subarray(pos + 4, pos + len)).replace(/\n$/, ""));
    pos += len;
  }
  return { lines, rest: buf.subarray(pos) };
}

/** A body within the cap, or its size and its first `HEAD_BYTES` (where receive-pack's commands are) when over. */
export type Body = { ok: true; bytes: Uint8Array } | { ok: false; over: number; head: Uint8Array };
const HEAD_BYTES = 64 * 1024;

/**
 * The request body, gunzipped when the client gzipped it, or `over` once it passes `max` bytes.
 * Past the cap only the head is kept; the rest is read and dropped (up to 4x the cap) so the client
 * finishes sending and can read the report.
 */
export async function readLimited(req: Request, max: number): Promise<Body> {
  let stream = req.body;
  if (!stream) return { ok: true, bytes: new Uint8Array(0) };
  if (req.headers.get("content-encoding") === "gzip") stream = stream.pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let head = new Uint8Array(0);
  let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return n > max ? { ok: false, over: n, head } : { ok: true, bytes: concat(parts) };
    n += value.length;
    if (n <= max) {
      parts.push(value);
      continue;
    }
    if (n - value.length <= max) {
      head = concat([...parts, value]).slice(0, HEAD_BYTES);
      parts.length = 0;
    }
    if (n > 4 * max) {
      await reader.cancel();
      return { ok: false, over: n, head };
    }
  }
}
