// The `lean` pack indexer of M0-5 on `node:zlib` (P0 row 2), with the push limits of
// docs/M4-PLAN.md §1.8 applied while it reads. Two passes: the first inflates every entry once,
// names the whole objects and checks every zlib stream and size; the second walks each delta tree
// from its base, holding one chain at a time. Nothing but object ids and commit parents is kept.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { OBJECT_MAX_BYTES, PACK_MAX_BYTES } from "../p0.ts";

const MIB = 1 << 20;
const TYPES = { 1: "commit", 2: "tree", 3: "blob", 4: "tag" } as const;
type ObjType = keyof typeof TYPES;
const OFS_DELTA = 6;
const REF_DELTA = 7;
/** Bytes per entry in the stored entry table: the offset (u32, big-endian) and the object id. */
const ENTRY_BYTES = 24;
const dec = new TextDecoder();

export interface Limits {
  /** The largest pack a push may carry. */
  packMax: number;
  /** The largest object, whole or after its deltas apply. */
  objectMax: number;
  /** Total inflated bytes may reach `inflation` times the pack, or `objectMax` when that is more. */
  inflation: number;
}

export const LIMITS: Limits = { packMax: PACK_MAX_BYTES, objectMax: OBJECT_MAX_BYTES, inflation: 8 };

/** A pack the remote will not take. The message is the reason in `unpack error <reason>`. */
export class PackRejected extends Error {}

/** One entry of a stored pack: where it starts and the object it holds. Entries are in pack order. */
export interface Entry {
  offset: number;
  oid: string;
}

export interface PackIndex {
  /** The pack's trailer checksum, lowercase hex: the pack's id. */
  id: string;
  entries: Entry[];
  commits: { oid: string; parents: string[] }[];
  /** zlib output bytes, every entry counted once. */
  inflated: number;
}

/** An entry's header: its raw type, the size zlib must produce, where the zlib data starts, and its delta base. */
export interface Header {
  raw: number;
  size: number;
  dataAt: number;
  ofsBase: number | null;
  refBase: string | null;
}

const hex = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("hex");
const mib = (n: number) => `${Math.ceil((n / MIB) * 10) / 10} MiB`;

/** The reason a push over the pack limit gets, pointing at the import path that batches. */
export const packOver = (packMax: number) => `pack over ${mib(packMax)}; import with alethio-node repo push`;

export function header(buf: Uint8Array, offset: number): Header {
  let pos = offset;
  let c = buf[pos++]!;
  const raw = (c >> 4) & 7;
  let size = c & 15;
  let shift = 4;
  while (c & 0x80) {
    c = buf[pos++]!;
    size += (c & 0x7f) * 2 ** shift;
    shift += 7;
  }
  let ofsBase: number | null = null;
  let refBase: string | null = null;
  if (raw === OFS_DELTA) {
    c = buf[pos++]!;
    let d = c & 0x7f;
    while (c & 0x80) {
      c = buf[pos++]!;
      d = (d + 1) * 128 + (c & 0x7f);
    }
    ofsBase = offset - d;
  } else if (raw === REF_DELTA) {
    refBase = hex(buf.subarray(pos, pos + 20));
    pos += 20;
  }
  if (pos > buf.length) throw new PackRejected(`truncated entry at offset ${offset}`);
  return { raw, size, dataAt: pos, ofsBase, refBase };
}

/** The pack's object count, after its signature and version. */
export function packCount(buf: Uint8Array): number {
  if (buf.length < 32 || dec.decode(buf.subarray(0, 4)) !== "PACK") throw new PackRejected("not a packfile");
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dv.getUint32(4) !== 2) throw new PackRejected("unsupported pack version");
  return dv.getUint32(8);
}

function inflate(buf: Uint8Array, at: number, end: number, size: number): { data: Uint8Array; used: number } {
  let r: { buffer: Buffer; engine: { bytesWritten: number } };
  try {
    r = inflateSync(buf.subarray(at, end), { info: true, maxOutputLength: Math.max(size, 1) }) as unknown as typeof r;
  } catch (e) {
    throw new PackRejected(`zlib error at offset ${at}: ${(e as Error).message}`);
  }
  if (r.buffer.length !== size) throw new PackRejected(`size mismatch at offset ${at}`);
  return { data: new Uint8Array(r.buffer.buffer, r.buffer.byteOffset, r.buffer.byteLength), used: r.engine.bytesWritten };
}

function deltaSize(delta: Uint8Array, p: { at: number }): number {
  let v = 0;
  let s = 0;
  let c: number;
  do {
    if (p.at >= delta.length) throw new PackRejected("truncated delta header");
    c = delta[p.at++]!;
    v += (c & 0x7f) * 2 ** s;
    s += 7;
  } while (c & 0x80);
  return v;
}

function applyDelta(base: Uint8Array, delta: Uint8Array, objectMax: number): Uint8Array {
  const p = { at: 0 };
  if (deltaSize(delta, p) !== base.length) throw new PackRejected("delta base size mismatch");
  const size = deltaSize(delta, p);
  if (size > objectMax) throw new PackRejected(`object over ${mib(objectMax)} (a delta result of ${mib(size)})`);
  const out = new Uint8Array(size);
  let o = 0;
  let i = p.at;
  while (i < delta.length) {
    const op = delta[i++]!;
    if (op & 0x80) {
      let off = 0;
      let sz = 0;
      if (op & 1) off |= delta[i++]!;
      if (op & 2) off |= delta[i++]! << 8;
      if (op & 4) off |= delta[i++]! << 16;
      if (op & 8) off += delta[i++]! * 2 ** 24;
      if (op & 0x10) sz |= delta[i++]!;
      if (op & 0x20) sz |= delta[i++]! << 8;
      if (op & 0x40) sz |= delta[i++]! << 16;
      if (sz === 0) sz = 0x10000;
      if (off + sz > base.length || o + sz > size) throw new PackRejected("delta copy out of range");
      out.set(base.subarray(off, off + sz), o);
      o += sz;
    } else if (op) {
      if (i + op > delta.length || o + op > size) throw new PackRejected("delta insert out of range");
      out.set(delta.subarray(i, i + op), o);
      o += op;
      i += op;
    } else throw new PackRejected("delta opcode 0");
  }
  if (o !== size) throw new PackRejected("delta result size mismatch");
  return out;
}

const oidOf = (type: ObjType, data: Uint8Array) => createHash("sha1").update(`${TYPES[type]} ${data.length}\0`).update(data).digest("hex");

function parentsOf(data: Uint8Array): string[] {
  const text = dec.decode(data.subarray(0, Math.min(data.length, 64 * 1024)));
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (line === "") break;
    if (line.startsWith("parent ")) out.push(line.slice(7, 47));
  }
  return out;
}

interface Work {
  offset: number;
  raw: number;
  size: number;
  dataAt: number;
  type: ObjType | null;
  oid: string | null;
}

/**
 * Indexes a self-contained pack: checks the trailer, every zlib stream and size, applies every
 * delta and names every object. Throws `PackRejected` for anything the remote does not take:
 * over a limit, a thin pack (a delta whose base is not in this pack), or a malformed entry.
 */
export function indexPack(buf: Uint8Array, limits: Limits = LIMITS): PackIndex {
  if (buf.length > limits.packMax) throw new PackRejected(packOver(limits.packMax));
  const count = packCount(buf);
  const end = buf.length - 20;
  const id = hex(buf.subarray(end));
  const sum = createHash("sha1").update(buf.subarray(0, end)).digest("hex");
  if (sum !== id) throw new PackRejected(`pack checksum mismatch: trailer ${id}, computed ${sum}`);
  const inflatedMax = Math.max(limits.inflation * buf.length, limits.objectMax);

  const work: Work[] = [];
  const byOffset = new Map<number, Work>();
  const byOid = new Map<string, Work>();
  const ofsChildren = new Map<number, Work[]>();
  const refChildren = new Map<string, Work[]>();
  const commits: PackIndex["commits"] = [];
  const add = <K>(m: Map<K, Work[]>, k: K, v: Work) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  const named = (w: Work, type: ObjType, data: Uint8Array) => {
    w.type = type;
    w.oid = oidOf(type, data);
    byOid.set(w.oid, w);
    if (type === 1) commits.push({ oid: w.oid, parents: parentsOf(data) });
  };

  let inflated = 0;
  let pos = 12;
  for (let i = 0; i < count; i++) {
    if (pos >= end) throw new PackRejected(`pack ends after ${i} of ${count} objects`);
    const h = header(buf, pos);
    if (h.raw === 0 || h.raw === 5) throw new PackRejected(`bad object type ${h.raw} at offset ${pos}`);
    if (h.raw < OFS_DELTA && h.size > limits.objectMax) throw new PackRejected(`object over ${mib(limits.objectMax)} (${mib(h.size)} at offset ${pos})`);
    inflated += h.size;
    if (inflated > inflatedMax) throw new PackRejected(`inflated over ${limits.inflation}x the pack (zlib bomb?)`);
    const w: Work = { offset: pos, raw: h.raw, size: h.size, dataAt: h.dataAt, type: null, oid: null };
    if (h.ofsBase !== null) {
      if (h.ofsBase < 12 || h.ofsBase >= pos) throw new PackRejected(`bad ofs-delta at offset ${pos}`);
      add(ofsChildren, h.ofsBase, w);
    } else if (h.refBase !== null) add(refChildren, h.refBase, w);
    const { data, used } = inflate(buf, h.dataAt, end, h.size);
    if (h.raw < OFS_DELTA) named(w, h.raw as ObjType, data);
    pos = h.dataAt + used;
    work.push(w);
    byOffset.set(w.offset, w);
  }
  if (pos !== end) throw new PackRejected("trailing bytes after the last object");
  for (const base of ofsChildren.keys()) if (!byOffset.has(base)) throw new PackRejected(`ofs-delta base ${base} is not an entry`);

  const inflateAt = (w: Work) => inflate(buf, w.dataAt, end, w.size).data;
  const children = (w: Work) => [...(ofsChildren.get(w.offset) ?? []), ...(refChildren.get(w.oid!) ?? [])];
  const stack: [Work, Uint8Array | null][] = work.filter((w) => w.raw < OFS_DELTA && (ofsChildren.has(w.offset) || refChildren.has(w.oid!))).map((w) => [w, null]);
  while (stack.length) {
    const [w, data] = stack.pop()!;
    const content = data ?? inflateAt(w);
    for (const child of children(w)) {
      const out = applyDelta(content, inflateAt(child), limits.objectMax);
      named(child, w.type!, out);
      if (ofsChildren.has(child.offset) || refChildren.has(child.oid!)) stack.push([child, out]);
    }
  }
  const missing = work.filter((w) => !w.oid).length;
  if (missing) throw new PackRejected(`thin pack: ${missing} deltas without a base in this pack`);
  return { id, entries: work.map((w) => ({ offset: w.offset, oid: w.oid! })), commits, inflated };
}

/** The stored entry table: `ENTRY_BYTES` per entry. */
export function encodeEntries(entries: Entry[]): Uint8Array {
  const out = new Uint8Array(entries.length * ENTRY_BYTES);
  const dv = new DataView(out.buffer);
  entries.forEach((e, i) => {
    dv.setUint32(i * ENTRY_BYTES, e.offset);
    out.set(Buffer.from(e.oid, "hex"), i * ENTRY_BYTES + 4);
  });
  return out;
}

export function decodeEntries(bytes: Uint8Array): Entry[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Entry[] = [];
  for (let i = 0; i + ENTRY_BYTES <= bytes.length; i += ENTRY_BYTES) out.push({ offset: dv.getUint32(i), oid: hex(bytes.subarray(i + 4, i + ENTRY_BYTES)) });
  return out;
}
