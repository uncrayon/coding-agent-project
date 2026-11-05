import pako from 'pako';
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { inflateSync } from 'node:zlib';
import { GitPackIndex } from 'isomorphic-git';
import gixModule from './gixidx.wasm';

const TYPES = { 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' };
const hex = (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex');
const dec = new TextDecoder();

function checkHeader(buf) {
  if (buf.length < 32 || dec.decode(buf.subarray(0, 4)) !== 'PACK') throw new Error('not a packfile');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dv.getUint32(4) !== 2) throw new Error('unsupported pack version');
  return dv.getUint32(8);
}

function checkTrailer(buf) {
  const id = hex(buf.subarray(buf.length - 20));
  const got = createHash('sha1').update(buf.subarray(0, buf.length - 20)).digest('hex');
  if (got !== id) throw new Error(`pack checksum mismatch: trailer ${id}, computed ${got}`);
  return id;
}

function parents(data) {
  const out = [];
  const text = dec.decode(data.subarray(0, Math.min(data.length, 4096)));
  for (const line of text.split('\n')) {
    if (line === '') break;
    if (line.startsWith('parent ')) out.push(line.slice(7, 47));
  }
  return out;
}

function oidOf(type, data) {
  return createHash('sha1').update(`${type} ${data.length}\0`).update(data).digest('hex');
}

function applyDelta(base, delta) {
  let p = 0;
  const varint = () => {
    let v = 0, s = 0, c;
    do { c = delta[p++]; v += (c & 0x7f) * 2 ** s; s += 7; } while (c & 0x80);
    return v;
  };
  if (varint() !== base.length) throw new Error('delta base size mismatch');
  const out = new Uint8Array(varint());
  let o = 0;
  while (p < delta.length) {
    const op = delta[p++];
    if (op & 0x80) {
      let off = 0, sz = 0;
      if (op & 1) off |= delta[p++];
      if (op & 2) off |= delta[p++] << 8;
      if (op & 4) off |= delta[p++] << 16;
      if (op & 8) off += delta[p++] * 2 ** 24;
      if (op & 0x10) sz |= delta[p++];
      if (op & 0x20) sz |= delta[p++] << 8;
      if (op & 0x40) sz |= delta[p++] << 16;
      if (sz === 0) sz = 0x10000;
      out.set(base.subarray(off, off + sz), o);
      o += sz;
    } else if (op) {
      out.set(delta.subarray(p, p + op), o);
      o += op;
      p += op;
    } else throw new Error('delta opcode 0');
  }
  if (o !== out.length) throw new Error('delta result size mismatch');
  return out;
}

function pakoInflate(input, offset) {
  const inf = new pako.Inflate();
  inf.push(input, false);
  if (inf.err || !inf.ended) throw new Error(`zlib error at offset ${offset}: ${inf.msg || 'truncated'}`);
  return { data: inf.result, used: input.length - inf.strm.avail_in };
}

function nativeInflate(input) {
  const { buffer, engine } = inflateSync(input, { info: true });
  return { data: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength), used: engine.bytesWritten };
}

function walk(buf, inflateAt) {
  const count = checkHeader(buf);
  const id = checkTrailer(buf);
  const end = buf.length - 20;
  const entries = [];
  let pos = 12;
  for (let i = 0; i < count; i++) {
    const offset = pos;
    let c = buf[pos++];
    const type = (c >> 4) & 7;
    let size = c & 15, shift = 4;
    while (c & 0x80) { c = buf[pos++]; size += (c & 0x7f) * 2 ** shift; shift += 7; }
    let base;
    if (type === 6) {
      c = buf[pos++];
      let d = c & 0x7f;
      while (c & 0x80) { c = buf[pos++]; d = (d + 1) * 128 + (c & 0x7f); }
      base = offset - d;
    } else if (type === 7) {
      base = hex(buf.subarray(pos, pos + 20));
      pos += 20;
    }
    const { data, used } = inflateAt(buf.subarray(pos, end), offset);
    if (data.length !== size) throw new Error(`size mismatch at offset ${offset}`);
    pos += used;
    entries.push({ offset, type, base, data });
  }
  if (pos !== end) throw new Error('trailing bytes after last object');
  const byOffset = new Map(entries.map((e) => [e.offset, e]));
  const byOid = new Map();
  const resolve = (e) => {
    const chain = [];
    while (e.type >= 6 && !e.oid) {
      chain.push(e);
      const b = e.type === 6 ? byOffset.get(e.base) : byOid.get(e.base);
      if (!b) throw new Error(e.type === 7 ? `thin pack: missing base ${e.base}` : `bad ofs-delta at ${e.offset}`);
      e = b;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const d = chain[i];
      d.data = applyDelta(e.data, d.data);
      d.type = e.type;
      d.oid = oidOf(TYPES[d.type], d.data);
      byOid.set(d.oid, d);
      e = d;
    }
  };
  for (const e of entries) if (e.type < 6) { e.oid = oidOf(TYPES[e.type], e.data); byOid.set(e.oid, e); }
  for (const e of entries) if (e.type === 6) resolve(e);
  for (const e of entries) if (e.type === 7) resolve(e);
  const objects = entries.map((e) => ({ oid: e.oid, type: TYPES[e.type], offset: e.offset }));
  const commits = entries.filter((e) => e.type === 1).map((e) => ({ oid: e.oid, parents: parents(e.data) }));
  return { id, count, objects, commits };
}

function lean(buf) {
  const count = checkHeader(buf);
  const id = checkTrailer(buf);
  const end = buf.length - 20;
  const entries = [];
  const byOid = new Map();
  const ofsChildren = new Map();
  const refChildren = new Map();
  const commits = [];
  const add = (m, k, v) => (m.get(k) || m.set(k, []).get(k)).push(v);
  const named = (e, type, data) => {
    e.type = type;
    e.oid = oidOf(TYPES[type], data);
    byOid.set(e.oid, e);
    if (type === 1) commits.push({ oid: e.oid, parents: parents(data) });
  };
  let pos = 12;
  for (let i = 0; i < count; i++) {
    const e = { offset: pos };
    let c = buf[pos++];
    e.type = e.raw = (c >> 4) & 7;
    let size = c & 15, shift = 4;
    while (c & 0x80) { c = buf[pos++]; size += (c & 0x7f) * 2 ** shift; shift += 7; }
    if (e.type === 6) {
      c = buf[pos++];
      let d = c & 0x7f;
      while (c & 0x80) { c = buf[pos++]; d = (d + 1) * 128 + (c & 0x7f); }
      e.base = e.offset - d;
      add(ofsChildren, e.base, e);
    } else if (e.type === 7) {
      add(refChildren, hex(buf.subarray(pos, pos + 20)), e);
      pos += 20;
    }
    e.dataAt = pos;
    const { data, used } = nativeInflate(buf.subarray(pos, end));
    if (data.length !== size) throw new Error(`size mismatch at offset ${e.offset}`);
    if (e.type < 6) named(e, e.type, data);
    pos += used;
    e.stop = pos;
    entries.push(e);
  }
  if (pos !== end) throw new Error('trailing bytes after last object');
  const inflateAt = (e) => nativeInflate(buf.subarray(e.dataAt, end)).data;
  const stack = entries.filter((e) => e.type < 6 && (ofsChildren.has(e.offset) || refChildren.has(e.oid))).map((e) => [e, null]);
  while (stack.length) {
    const [e, data] = stack.pop();
    const content = data || inflateAt(e);
    for (const child of [...(ofsChildren.get(e.offset) || []), ...(refChildren.get(e.oid) || [])]) {
      const out = applyDelta(content, inflateAt(child));
      named(child, e.type, out);
      if (ofsChildren.has(child.offset) || refChildren.has(child.oid)) stack.push([child, out]);
    }
  }
  const missing = entries.filter((e) => !e.oid);
  if (missing.length) throw new Error(`${missing.length} deltas without a base in this pack (thin pack?)`);
  const objects = entries.map((e) => ({ oid: e.oid, type: TYPES[e.type], offset: e.offset, dataAt: e.dataAt, stop: e.stop, raw: e.raw, base: e.base ?? null }));
  return { id, count, objects, commits };
}

async function isogit(buf) {
  const count = checkHeader(buf);
  const id = checkTrailer(buf);
  const p = await GitPackIndex.fromPack({ pack: Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength) });
  if (p.hashes.length !== count) throw new Error(`isomorphic-git resolved ${p.hashes.length} of ${count} objects`);
  const objects = [];
  const commits = [];
  for (const oid of p.hashes) {
    const { type, object } = await p.read({ oid });
    objects.push({ oid, type, offset: p.offsets.get(oid) });
    if (type === 'commit') commits.push({ oid, parents: parents(object) });
  }
  return { id, count, objects, commits };
}

let gixInstance;
function gixExports() {
  if (gixInstance) return gixInstance.exports;
  let memory;
  const wasi = {
    environ_get: () => 0,
    environ_sizes_get: (countPtr, sizePtr) => {
      const dv = new DataView(memory.buffer);
      dv.setUint32(countPtr, 0, true);
      dv.setUint32(sizePtr, 0, true);
      return 0;
    },
    clock_time_get: (_id, _precision, outPtr) => {
      new DataView(memory.buffer).setBigUint64(outPtr, BigInt(Date.now()) * 1000000n, true);
      return 0;
    },
    fd_write: (_fd, iovs, iovsLen, nwrittenPtr) => {
      const dv = new DataView(memory.buffer);
      let n = 0;
      for (let i = 0; i < iovsLen; i++) n += dv.getUint32(iovs + i * 8 + 4, true);
      dv.setUint32(nwrittenPtr, n, true);
      return 0;
    },
    proc_exit: (code) => { throw new Error(`gix wasm exited ${code}`); },
  };
  gixInstance = new WebAssembly.Instance(gixModule, { wasi_snapshot_preview1: wasi });
  memory = gixInstance.exports.memory;
  return gixInstance.exports;
}

function gix(buf, decode = true) {
  const count = checkHeader(buf);
  const x = gixExports();
  const ptr = x.alloc(buf.length);
  new Uint8Array(x.memory.buffer, ptr, buf.length).set(buf);
  const code = x.index_pack(ptr, buf.length, decode ? 1 : 0);
  const text = dec.decode(new Uint8Array(x.memory.buffer, x.out_ptr(), x.out_len()));
  if (code !== 0) throw new Error(`gix: ${text}`);
  const lines = text.trimEnd().split('\n');
  const [, id] = lines.shift().split(' ');
  const objects = [];
  const commits = [];
  for (const line of lines) {
    const [oid, type, offset, ...ps] = line.split(' ');
    objects.push({ oid, type, offset: Number(offset) });
    if (type === 'commit') commits.push({ oid, parents: ps });
  }
  if (objects.length !== count) throw new Error(`gix indexed ${objects.length} of ${count}`);
  return { id, count, objects, commits: decode ? commits : null };
}

function none(buf) {
  return { id: checkTrailer(buf), count: checkHeader(buf), objects: null, commits: null };
}

export const indexers = {
  hand: (buf) => walk(buf, pakoInflate),
  native: (buf) => walk(buf, nativeInflate),
  lean,
  isogit,
  gix,
  'gix-idx': (buf) => gix(buf, false),
  none,
};
