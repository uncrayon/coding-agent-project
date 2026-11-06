// G1a (docs/M4-PLAN.md §5): the pack indexer against stock git, and the push limits. Packs come from
// real repositories built with the git CLI; the limit cases are packs written byte by byte.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { deflateSync } from "node:zlib";
import { decodeEntries, encodeEntries, header, indexPack, LIMITS, PackRejected, type PackIndex } from "../src/git/indexer.ts";
import { readLimited } from "../src/git/pktline.ts";
import { OBJECT_MAX_BYTES, PACK_MAX_BYTES } from "../src/p0.ts";

const MIB = 1 << 20;
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", HOME: tmpdir() };
const git = (cwd: string, args: string[], input?: string | Buffer) => execFileSync("git", args, { cwd, env: GIT_ENV, input, maxBuffer: 256 * MIB });

/** A pack written entry by entry: `[type, inflated bytes, declared size?]`, with a valid trailer. */
function rawPack(entries: [type: number, data: Uint8Array, declared?: number][]): Uint8Array {
  const parts: Buffer[] = [Buffer.from("PACK"), Buffer.from([0, 0, 0, 2]), Buffer.alloc(4)];
  parts[2]!.writeUInt32BE(entries.length);
  for (const [type, data, declared = data.length] of entries) {
    let size = declared;
    const head = [(type << 4) | (size & 15)];
    size = Math.floor(size / 16);
    while (size > 0) {
      head[head.length - 1]! |= 0x80;
      head.push(size & 0x7f);
      size = Math.floor(size / 128);
    }
    parts.push(Buffer.from(head), deflateSync(data));
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}

function rejected(f: () => unknown, re: RegExp) {
  assert.throws(f, (e) => e instanceof PackRejected && re.test(e.message), `expected PackRejected matching ${re}`);
}

/** Every object id at its offset, and every commit with its parents, as stock git reports them. */
function gitView(dir: string, pack: Uint8Array) {
  const file = join(dir, `check-${Math.random().toString(36).slice(2)}.pack`);
  writeFileSync(file, pack);
  git(dir, ["index-pack", file]);
  const lines = git(dir, ["verify-pack", "-v", file.replace(/\.pack$/, ".idx")]).toString().split("\n");
  const objects = lines.filter((l) => /^[0-9a-f]{40} /.test(l)).map((l) => l.split(/\s+/));
  return {
    entries: objects.map((f) => `${f[4]} ${f[0]}`).sort(),
    maxDepth: Math.max(0, ...objects.map((f) => Number(f[5] ?? 0))),
  };
}

const ours = (idx: PackIndex) => idx.entries.map((e) => `${e.offset} ${e.oid}`).sort();
const commitsOf = (idx: PackIndex) => idx.commits.map((c) => [c.oid, ...c.parents].join(" ")).sort();
const revList = (dir: string) => git(dir, ["rev-list", "--parents", "--all"]).toString().trim().split("\n").sort();

describe("git-index", () => {
  let tmp: string;
  let repo: string;
  const packs: { name: string; bytes: Uint8Array }[] = [];

  before(() => {
    tmp = mkdtempSync(join(tmpdir(), "git-index-"));
    repo = join(tmp, "repo");
    git(tmp, ["init", "-q", "-b", "main", repo]);
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i} ${"x".repeat(i % 37)}`);
    for (let c = 0; c < 30; c++) {
      lines[(c * 13) % lines.length] = `edited in commit ${c}`;
      writeFileSync(join(repo, "big.txt"), lines.join("\n"));
      writeFileSync(join(repo, `f${c % 5}.txt`), `commit ${c}\n`);
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-q", "-m", `c${c}`]);
      if (c === 10) {
        git(repo, ["checkout", "-q", "-b", "side", "HEAD~3"]);
        writeFileSync(join(repo, "side.txt"), "side\n");
        git(repo, ["add", "-A"]);
        git(repo, ["commit", "-q", "-m", "side"]);
        git(repo, ["checkout", "-q", "main"]);
        git(repo, ["merge", "-q", "--no-edit", "side"]);
      }
    }
    git(repo, ["tag", "-a", "-m", "annotated", "v1"]);
    const all = (flags: string[]) => git(repo, ["pack-objects", "--revs", "--all", "--stdout", ...flags], "");
    packs.push({ name: "ofs-delta", bytes: all(["--delta-base-offset", "--depth=50"]) });
    packs.push({ name: "ref-delta", bytes: all(["--depth=50"]) });
    packs.push({ name: "no-delta", bytes: all(["--depth=0"]) });
  });

  after(() => rmSync(tmp, { recursive: true, force: true }));

  test("indexer object ids and commit parents equal git verify-pack and git rev-list --parents on 3 packs", () => {
    for (const p of packs) {
      const idx = indexPack(p.bytes);
      assert.deepEqual(ours(idx), gitView(tmp, p.bytes).entries, `${p.name}: object ids at their offsets`);
      assert.deepEqual(commitsOf(idx), revList(repo), `${p.name}: commits and parents`);
      assert.equal(idx.id, Buffer.from(p.bytes.subarray(p.bytes.length - 20)).toString("hex"), `${p.name}: id is the trailer`);
    }
    const rawTypes = (b: Uint8Array) => new Set(indexPack(b).entries.map((e) => header(b, e.offset).raw));
    assert.ok(rawTypes(packs[0]!.bytes).has(6) && !rawTypes(packs[0]!.bytes).has(7), "ofs-delta pack holds OFS_DELTA entries only");
    assert.ok(rawTypes(packs[1]!.bytes).has(7) && !rawTypes(packs[1]!.bytes).has(6), "ref-delta pack holds REF_DELTA entries only");
    assert.ok(![6, 7].some((t) => rawTypes(packs[2]!.bytes).has(t)), "no-delta pack holds whole objects only");
    assert.ok(rawTypes(packs[0]!.bytes).has(4), "the annotated tag is indexed");
    assert.ok(commitsOf(indexPack(packs[0]!.bytes)).some((c) => c.split(" ").length === 3), "the merge commit has two parents");
  });

  test("ofs-delta chains resolve", () => {
    const p = packs[0]!.bytes;
    const view = gitView(tmp, p);
    assert.ok(view.maxDepth >= 2, `git reports a delta chain (depth ${view.maxDepth})`);
    assert.equal(indexPack(p).entries.length, view.entries.length);
  });

  test("the entry table round-trips", () => {
    const idx = indexPack(packs[0]!.bytes);
    assert.deepEqual(decodeEntries(encodeEntries(idx.entries)), idx.entries);
  });

  test("thin pack refused", () => {
    const thin = git(repo, ["pack-objects", "--revs", "--thin", "--stdout", "--delta-base-offset"], "HEAD\n^HEAD~1\n");
    rejected(() => indexPack(thin), /^thin pack: \d+ deltas without a base in this pack$/);
  });

  test("pack of PACK_MAX_BYTES + 1 MiB refused before any chunk is stored, with the repo push hint", async () => {
    const over = new Uint8Array(PACK_MAX_BYTES + MIB);
    over.set(Buffer.from("PACK\0\0\0\x02\0\0\0\x01"));
    rejected(() => indexPack(over), new RegExp(`^pack over ${PACK_MAX_BYTES / MIB} MiB; import with alethio-node repo push$`));
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled >= over.length) return c.close();
        c.enqueue(over.subarray(pulled, pulled + MIB));
        pulled += MIB;
      },
    });
    const r = await readLimited(new Request("http://x/", { method: "POST", body, duplex: "half" } as RequestInit), PACK_MAX_BYTES + 64 * 1024);
    assert.equal(r.ok, false, "the reader stops keeping bytes past the cap");
    assert.ok(!r.ok && r.over === over.length, "and drains the rest so the client can read the report");
  });

  test("object over OBJECT_MAX_BYTES refused", () => {
    rejected(() => indexPack(rawPack([[3, new Uint8Array(OBJECT_MAX_BYTES + 1)]])), new RegExp(`^object over ${OBJECT_MAX_BYTES / MIB} MiB`));
  });

  test("zlib bomb (inflated over 8x) refused", () => {
    const blob = (n: number) => {
      const b = new Uint8Array(12 * MIB);
      b[0] = n;
      return b;
    };
    const bomb = rawPack([[3, blob(1)], [3, blob(2)]]);
    assert.ok(bomb.length * 8 < OBJECT_MAX_BYTES, `the pack is ${bomb.length} bytes`);
    rejected(() => indexPack(bomb), /^inflated over 8x the pack/);
  });

  test("an entry that inflates past its declared size is refused", () => {
    rejected(() => indexPack(rawPack([[3, new Uint8Array(MIB), 10]])), /^(zlib error|size mismatch)/);
  });

  test("a small pack of very compressible text is taken", () => {
    const json = new TextEncoder().encode(JSON.stringify(Array.from({ length: 4000 }, () => ({ key: "value", n: 1 }))));
    const pack = rawPack([[3, json]]);
    assert.ok(json.length > 8 * pack.length, `${json.length} bytes from a ${pack.length}-byte pack`);
    assert.equal(indexPack(pack).entries.length, 1);
  });

  test("the limits are the P0 data", () => {
    assert.deepEqual(LIMITS, { packMax: PACK_MAX_BYTES, objectMax: OBJECT_MAX_BYTES, inflation: 8 });
  });
});
