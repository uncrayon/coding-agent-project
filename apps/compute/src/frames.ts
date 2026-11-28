// The relay's frames (docs/CLOUDFLARE-COMPUTE.md §1): one binary WebSocket message each, between
// the BridgeDO and the bridge on the user's node. Byte 0 is the type, bytes 1..5 the stream id
// (big-endian u32), the rest the payload. `apps/node/src/cloudflare/frames.rs` is the other end and
// shares the fixtures in `test/frames.json`.

export const T = {
  /** relay → bridge: a WebSocket the container opened; payload JSON `Open`. */
  WS_OPEN: 0x01,
  /** bridge → relay: the control plane accepted it. */
  WS_OPENED: 0x02,
  WS_TEXT: 0x03,
  WS_BINARY: 0x04,
  /** either way: u16 close code, then the reason in UTF-8. */
  WS_CLOSE: 0x05,
  /** relay → bridge: an HTTP request's head; payload JSON `Head`. Body chunks and END follow. */
  HTTP_HEAD: 0x10,
  HTTP_BODY: 0x11,
  HTTP_END: 0x12,
  /** bridge → relay: the response head; payload JSON `Status`. Body chunks and END follow. */
  HTTP_STATUS: 0x13,
  /** either way: the stream failed; payload a short reason. */
  HTTP_ABORT: 0x14,
} as const;

export type FrameType = (typeof T)[keyof typeof T];
const TYPES = new Set<number>(Object.values(T));

export interface Open {
  path: string;
  authorization: string | null;
}
export interface Head {
  method: string;
  path: string;
  headers: [string, string][];
}
export interface Status {
  status: number;
  headers: [string, string][];
}

export interface Frame {
  type: FrameType;
  id: number;
  payload: Uint8Array;
}

/** Body chunks stay well under the 1 MiB a Worker WebSocket message may carry. */
export const CHUNK = 256 * 1024;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function encode(type: FrameType, id: number, payload: Uint8Array | string = new Uint8Array()): Uint8Array {
  if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw new RangeError(`bad stream id ${id}`);
  const body = typeof payload === "string" ? enc.encode(payload) : payload;
  const out = new Uint8Array(5 + body.length);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, id);
  out.set(body, 5);
  return out;
}

export function decode(data: ArrayBuffer | Uint8Array): Frame | null {
  const b = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (b.length < 5 || !TYPES.has(b[0]!)) return null;
  return { type: b[0] as FrameType, id: new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(1), payload: b.subarray(5) };
}

export const json = (type: FrameType, id: number, v: unknown) => encode(type, id, JSON.stringify(v));
export const parse = <V>(f: Frame): V => JSON.parse(dec.decode(f.payload)) as V;
export const text = (f: Frame) => dec.decode(f.payload);

export function close(id: number, code: number, reason: string): Uint8Array {
  const r = enc.encode(reason.slice(0, 120));
  const p = new Uint8Array(2 + r.length);
  new DataView(p.buffer).setUint16(0, code);
  p.set(r, 2);
  return encode(T.WS_CLOSE, id, p);
}

export function closeOf(f: Frame): { code: number; reason: string } {
  if (f.payload.length < 2) return { code: 1005, reason: "" };
  return { code: new DataView(f.payload.buffer, f.payload.byteOffset).getUint16(0), reason: dec.decode(f.payload.subarray(2)) };
}

/**
 * The control plane paths a cloud node may reach (§7): its link and the git proxy. The bridge
 * checks the same list; anything else never leaves the relay.
 */
export function forwardable(path: string, upgrade: boolean): boolean {
  if (!path.startsWith("/") || path.includes("..") || path.includes("//") || path.includes("\\")) return false;
  const bare = path.split("?")[0]!;
  if (upgrade) return bare === "/node/connect";
  return /^\/git\/[A-Za-z0-9._-]+\/[A-Za-z0-9/._-]+$/.test(bare);
}

/** Request headers the bridge passes on; hop-by-hop and Cloudflare's own are dropped. */
export function keptHeaders(h: Headers): [string, string][] {
  const keep = new Set(["authorization", "content-type", "accept", "git-protocol", "content-encoding", "accept-encoding", "user-agent"]);
  const out: [string, string][] = [];
  h.forEach((v, k) => {
    if (keep.has(k.toLowerCase())) out.push([k.toLowerCase(), v]);
  });
  return out;
}

/** Constant-time comparison of two secrets. */
export function same(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
