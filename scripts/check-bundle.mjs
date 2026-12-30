#!/usr/bin/env node
// Proves a staged or installed desktop bundle (docs/M5-PLAN.md §1.8):
//   node scripts/check-bundle.mjs <resources dir> --platform <linux-x64|darwin-arm64|darwin-x64> [--ignore-top <f,…>]
//   node scripts/check-bundle.mjs --self-test
// Fails on a forbidden path, on a file holding a forbidden_text line (a renamed or bundled copy of
// the Claude Code CLI or the Claude Agent SDK carries its licence line), on a file over 20 MB not in
// large_ok, on an ELF or Mach-O outside executables.paths or of another arch, and on any file
// missing from or differing from bundle-manifest.json.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, closeSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const bundleJson = JSON.parse(readFileSync(join(import.meta.dirname, "../apps/desktop/bundle.json"), "utf8"));
const LARGE = 20 * 1024 * 1024;
const ARCH = { "linux-x64": { elf: 62 }, "darwin-arm64": { macho: 0x0100000c }, "darwin-x64": { macho: 0x01000007 } };

function head(p, n) {
  const fd = openSync(p, "r");
  const b = Buffer.alloc(n);
  const got = readSync(fd, b, 0, n, 0);
  closeSync(fd);
  return b.subarray(0, got);
}

/** "elf:<machine>", "macho:<cputypes>", or null for anything else. */
export function binaryKind(p) {
  const b = head(p, 4096);
  if (b.length < 8) return null;
  if (b.readUInt32BE(0) === 0x7f454c46) return { fmt: "elf", archs: [b.length >= 20 ? b.readUInt16LE(18) : -1] };
  const m = b.readUInt32BE(0);
  if (m === 0xcffaedfe || m === 0xcefaedfe) return { fmt: "macho", archs: [b.readInt32LE(4)] };
  if (m === 0xfeedfacf || m === 0xfeedface) return { fmt: "macho", archs: [b.readInt32BE(4)] };
  // A fat file in either byte order, with 32-bit (cafebabe) or 64-bit (cafebabf) entries. A Java
  // class file also starts with cafebabe; its version number reads as more than 8 slices.
  const le = m === 0xbebafeca || m === 0xbfbafeca;
  if (le || m === 0xcafebabe || m === 0xcafebabf) {
    const u32 = (at) => (le ? b.readUInt32LE(at) : b.readUInt32BE(at));
    const size = m === 0xcafebabf || m === 0xbfbafeca ? 32 : 20;
    const n = u32(4);
    if (n === 0 || n > 8 || b.length < 8 + n * size) return null;
    return { fmt: "macho", archs: [...Array(n).keys()].map((i) => u32(8 + i * size) | 0) };
  }
  return null;
}

/** True when an ELF or Mach-O of `kind` runs on `platform` (a fat Mach-O needs the platform's slice). */
export function archOk(kind, platform) {
  const want = ARCH[platform];
  return want.elf !== undefined ? kind.fmt === "elf" && kind.archs[0] === want.elf : kind.fmt === "macho" && kind.archs.includes(want.macho);
}

export function check(dir, platform, b = bundleJson, ignoreTop = []) {
  const want = ARCH[platform];
  if (!want) throw new Error(`unknown platform ${platform}`);
  const forbidden = b.forbidden.map((r) => new RegExp(r));
  const large = b.large_ok.map((r) => new RegExp(r));
  const exec = b.executables.paths.map((r) => new RegExp(r));
  const texts = b.forbidden_text.map((t) => Buffer.from(t));
  const manifest = JSON.parse(readFileSync(join(dir, "bundle-manifest.json"), "utf8"));
  const problems = { forbidden: [], foreign_arch: [], unlisted_exec: [], large: [], manifest: [] };
  const seen = new Set();
  let files = 0;
  let bytes = 0;
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const rel = relative(dir, p);
      const st = lstatSync(p);
      if (st.isDirectory()) {
        if (forbidden.some((r) => r.test(`${rel}/`))) problems.forbidden.push(`${rel}/`);
        walk(p);
        continue;
      }
      if (rel === "bundle-manifest.json" || ignoreTop.includes(rel)) continue;
      files++;
      bytes += st.size;
      seen.add(rel);
      if (st.isSymbolicLink()) problems.manifest.push(`${rel}: a symlink`);
      if (forbidden.some((r) => r.test(rel))) problems.forbidden.push(rel);
      if (st.size > LARGE && !large.some((r) => r.test(rel))) problems.large.push(`${rel} (${Math.round(st.size / 1e6)} MB)`);
      const data = st.isFile() ? readFileSync(p) : Buffer.alloc(0);
      for (const t of texts) if (data.includes(t)) problems.forbidden.push(`${rel}: forbidden text`);
      const kind = st.isFile() ? binaryKind(p) : null;
      if (kind) {
        if (!archOk(kind, platform)) problems.foreign_arch.push(`${rel} (${kind.fmt} ${kind.archs.join(",")})`);
        else if (!exec.some((r) => r.test(rel))) problems.unlisted_exec.push(rel);
      }
      const sum = createHash("sha256").update(data).digest("hex");
      if (manifest.files[rel] !== sum) problems.manifest.push(`${rel}: ${manifest.files[rel] ? "differs from" : "missing from"} bundle-manifest.json`);
    }
  };
  walk(dir);
  for (const rel of Object.keys(manifest.files)) if (!seen.has(rel)) problems.manifest.push(`${rel}: listed but absent`);
  if (manifest.platform !== platform) problems.manifest.push(`bundle-manifest.json platform ${manifest.platform}, checked as ${platform}`);
  return { files, mb: Math.round(bytes / 1e6), problems };
}

function report(r, platform) {
  const bad = Object.entries(r.problems).filter(([, v]) => v.length);
  if (bad.length) {
    for (const [k, v] of bad) console.error(`FAIL bundle ${k}: ${v.length}: ${v.slice(0, 8).join("; ")}`);
    return false;
  }
  console.log(`OK bundle: ${r.files} files, ${r.mb} MB, platform=${platform}, forbidden=0, foreign_arch=0, unlisted_exec=0`);
  return true;
}

function selfTest() {
  const root = mkdtempSync(join(tmpdir(), "check-bundle-"));
  const elf = (machine) => {
    const b = Buffer.alloc(64);
    b.writeUInt32BE(0x7f454c46, 0);
    b.writeUInt16LE(machine, 18);
    return b;
  };
  // One arm64 slice, which this linux-x64 bundle must see as a foreign Mach-O.
  const fat = (magic) => {
    const b = Buffer.alloc(64);
    b.writeUInt32BE(magic, 0);
    const le = magic === 0xbebafeca || magic === 0xbfbafeca;
    for (const [at, v] of [[4, 1], [8, 0x0100000c]]) le ? b.writeUInt32LE(v, at) : b.writeUInt32BE(v, at);
    return b;
  };
  const stage = (extra) => {
    const d = mkdtempSync(join(root, "r-"));
    const files = { "bin/alethio-node": elf(62), "cp/worker.js": Buffer.from("export default {}"), ...extra };
    const sums = {};
    for (const [rel, data] of Object.entries(files)) {
      mkdirSync(join(d, rel, ".."), { recursive: true });
      writeFileSync(join(d, rel), data);
      sums[rel] = createHash("sha256").update(data).digest("hex");
    }
    writeFileSync(join(d, "bundle-manifest.json"), JSON.stringify({ platform: "linux-x64", files: sums }));
    return d;
  };
  const licence = Buffer.from(`/* ${bundleJson.forbidden_text[0]}. Use is subject to the Legal Agreements. */`);
  const cases = [
    ["clean", {}, null],
    ["renamed cli.js", { "harness-base/claude-code/node_modules/x/dist/main.js": licence }, "forbidden"],
    ["renamed claude binary", { "harness-base/claude-code/node_modules/x/bin/helper": elf(62) }, "unlisted_exec"],
    ["copied SDK LICENSE.md", { "harness/pi/node_modules/y/LICENSE.md": licence }, "forbidden"],
    ["claude by name", { "harness/pi/node_modules/.bin/claude": Buffer.from("#!/bin/sh\n") }, "forbidden"],
    ["foreign arch", { "bin/workerd": elf(183) }, "foreign_arch"],
    ...[0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca].map((magic) => [`fat ${magic.toString(16)}`, { "harness/pi/node_modules/y/a.node": fat(magic) }, "foreign_arch"]),
  ];
  const out = [];
  for (const [name, extra, expect] of cases) {
    const r = check(stage(extra), "linux-x64");
    const hit = Object.entries(r.problems).filter(([, v]) => v.length).map(([k]) => k);
    const ok = expect === null ? hit.length === 0 : hit.includes(expect);
    if (!ok) {
      rmSync(root, { recursive: true, force: true });
      console.error(`FAIL check-bundle self-test: ${name} gave ${hit.join(",") || "no problem"}, expected ${expect ?? "none"}`);
      process.exit(1);
    }
    out.push(`${name}=${expect ?? "ok"}`);
  }
  rmSync(root, { recursive: true, force: true });
  console.log(`OK check-bundle self-test: ${out.join(", ")}`);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv[0] === "--self-test") selfTest();
  else {
    const platform = argv.includes("--platform") ? argv[argv.indexOf("--platform") + 1] : null;
    if (!argv[0] || !platform) {
      console.error("usage: check-bundle.mjs <resources dir> --platform <p> | --self-test");
      process.exit(2);
    }
    const ignoreTop = argv.includes("--ignore-top") ? argv[argv.indexOf("--ignore-top") + 1].split(",") : [];
    if (!report(check(argv[0], platform, bundleJson, ignoreTop), platform)) process.exit(1);
  }
}
