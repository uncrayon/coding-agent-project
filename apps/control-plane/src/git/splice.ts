// Pack splicing (M0-5): stored packs streamed as one pack without inflating anything. An entry whose
// object an earlier pack already sent is dropped; a delta whose base was dropped becomes a REF_DELTA
// to the earlier copy, and every OFS_DELTA distance is recomputed. Fetch and compaction share it.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { header, type Entry } from "./indexer.ts";

const OFS_DELTA = 6;
const REF_DELTA = 7;
/** Enough for any entry header: the type-and-size varint, then an offset varint or a 20-byte base id. */
const HEADER_MAX = 32;

/** One stored pack in a splice: its bytes chunk by chunk, its entry table, and the entries to drop. */
export interface Source {
  bytes: number;
  chunks: Iterable<Uint8Array>;
  entries: Entry[];
  drop: Set<number> | null;
}

/** Sequential reads over a chunk stream: contiguous peeks for headers, pieces for bodies. */
class Cursor {
  private it: Iterator<Uint8Array>;
  private buf: Uint8Array = new Uint8Array(0);

  constructor(chunks: Iterable<Uint8Array>) {
    this.it = chunks[Symbol.iterator]();
  }

  private fill(n: number): void {
    while (this.buf.length < n) {
      const { value, done } = this.it.next();
      if (done) throw new Error("stored pack is shorter than its entry table");
      this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : value;
    }
  }

  /** Up to `n` bytes without consuming them; fewer only at the end of the pack. */
  peek(n: number): Uint8Array {
    try {
      this.fill(n);
    } catch {
      // The last entry's header may sit closer than `n` bytes to the end.
    }
    return this.buf.subarray(0, Math.min(n, this.buf.length));
  }

  *take(n: number): Generator<Uint8Array> {
    while (n > 0) {
      if (this.buf.length === 0) this.fill(1);
      const piece = this.buf.subarray(0, Math.min(n, this.buf.length));
      this.buf = this.buf.subarray(piece.length);
      n -= piece.length;
      yield piece;
    }
  }

  skip(n: number): void {
    for (const _ of this.take(n));
  }
}

export function ofsBytes(d: number): Uint8Array {
  const out = [d & 0x7f];
  d = Math.floor(d / 128);
  while (d > 0) {
    d -= 1;
    out.unshift(0x80 | (d & 0x7f));
    d = Math.floor(d / 128);
  }
  return Uint8Array.from(out);
}

/** The type-and-size bytes of the entry header at the start of `h`. */
function typeSize(h: Uint8Array): Uint8Array {
  let n = 0;
  while (h[n]! & 0x80) n++;
  return h.slice(0, n + 1);
}

/** How many objects a splice of `sources` sends. */
export const objectCount = (sources: Source[]) => sources.reduce((n, s) => n + s.entries.length - (s.drop?.size ?? 0), 0);

/**
 * The spliced pack: header, every kept entry, then the SHA-1 trailer. `onEntry` sees each kept
 * entry's new offset, for compaction's entry table.
 */
export function* splice(sources: Source[], onEntry?: (e: Entry) => void): Generator<Uint8Array> {
  const hash = createHash("sha1");
  const head = new Uint8Array(12);
  head.set(new TextEncoder().encode("PACK"));
  new DataView(head.buffer).setUint32(4, 2);
  new DataView(head.buffer).setUint32(8, objectCount(sources));
  hash.update(head);
  yield head;
  let out = 12;
  const emit = function* (piece: Uint8Array) {
    hash.update(piece);
    out += piece.length;
    yield piece;
  };
  for (const s of sources) {
    const cur = new Cursor(s.chunks);
    cur.skip(12);
    const end = s.bytes - 20;
    if (!s.drop || s.drop.size === 0) {
      if (onEntry) for (const e of s.entries) onEntry({ offset: out + e.offset - 12, oid: e.oid });
      for (const piece of cur.take(end - 12)) yield* emit(piece);
      cur.skip(20);
      continue;
    }
    const oidAt = new Map(s.entries.map((e) => [e.offset, e.oid]));
    const moved = new Map<number, number>();
    for (let i = 0; i < s.entries.length; i++) {
      const e = s.entries[i]!;
      const stop = s.entries[i + 1]?.offset ?? end;
      if (s.drop.has(e.offset)) {
        cur.skip(stop - e.offset);
        continue;
      }
      const peeked = cur.peek(HEADER_MAX);
      const h = header(peeked, 0);
      let head: Uint8Array;
      if (h.raw === OFS_DELTA) {
        const base = e.offset + h.ofsBase!;
        const ts = typeSize(peeked);
        if (moved.has(base)) head = Buffer.concat([ts, ofsBytes(out - moved.get(base)!)]);
        else {
          ts[0] = (ts[0]! & 0x8f) | (REF_DELTA << 4);
          head = Buffer.concat([ts, Buffer.from(oidAt.get(base)!, "hex")]);
        }
      } else head = peeked.slice(0, h.dataAt);
      moved.set(e.offset, out);
      onEntry?.({ offset: out, oid: e.oid });
      cur.skip(h.dataAt);
      yield* emit(head);
      for (const piece of cur.take(stop - e.offset - h.dataAt)) yield* emit(piece);
    }
    cur.skip(20);
  }
  yield new Uint8Array(hash.digest());
}
