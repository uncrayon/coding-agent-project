#!/usr/bin/env node
// Stages the desktop bundle's read-only resources for one platform (docs/M5-PLAN.md §1.8):
//   node apps/desktop/stage.mjs [--platform linux-x64|darwin-arm64|darwin-x64] [--out <dir>] [--node-bin <alethio-node>]
// Writes <out>/resources (default apps/desktop/src-tauri/target-stage/resources) and its
// bundle-manifest.json, which lists every staged file with its SHA-256. Harness trees come from
// `pnpm deploy` with the hoisted linker, so the only symlinks are node_modules/.bin entries, which
// become sh wrappers (Tauri's resource copy follows symlinks). On macOS every Mach-O file is signed,
// innermost first (P0 row M6): ad hoc, or with APPLE_SIGNING_IDENTITY when that is set. The repo's
// LICENSE and NOTICE and the generated THIRD-PARTY-NOTICES.txt ship in the resources. Prints `OK stage: <n> files, <MB> MB, platform=<p>`.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { archOk, binaryKind } from "../../scripts/check-bundle.mjs";

const repo = resolve(import.meta.dirname, "../..");
const argv = process.argv.slice(2);
const opt = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const host = `${process.platform}-${process.arch}`;
const platform = opt("--platform", host);
const bundle = JSON.parse(readFileSync(join(import.meta.dirname, "bundle.json"), "utf8"));
if (!bundle.node_runtime[platform]) throw new Error(`unknown platform ${platform}; bundle.json has ${Object.keys(bundle.node_runtime).join(", ")}`);
if (platform !== host) throw new Error(`stage ${platform} on its own OS and arch (this is ${host}): pnpm deploy installs the host's platform packages`);
const out = resolve(opt("--out", join(import.meta.dirname, "src-tauri/target-stage")));
const res = join(out, "resources");
const cache = join(out, "cache");
const triple = { "linux-x64": "x86_64-unknown-linux-gnu", "darwin-arm64": "aarch64-apple-darwin", "darwin-x64": "x86_64-apple-darwin" }[platform];
const nodeBin = resolve(opt("--node-bin", existsSync(join(repo, `target/${triple}/release/alethio-node`)) ? join(repo, `target/${triple}/release/alethio-node`) : join(repo, "target/release/alethio-node")));

const sh = (cmd, args, o = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28, ...o });
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

function walk(dir, f) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isDirectory()) walk(p, f);
    else f(p, st);
  }
}

async function nodeRuntime() {
  const { url, sha256: want, strip_prefix } = bundle.node_runtime[platform];
  mkdirSync(cache, { recursive: true });
  const file = join(cache, url.split("/").pop());
  if (!existsSync(file) || sha256(file) !== want) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`GET ${url}: ${r.status}`);
    writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  }
  const got = sha256(file);
  if (got !== want) throw new Error(`node runtime ${url}: sha256 ${got}, bundle.json says ${want}`);
  mkdirSync(join(res, "node/bin"), { recursive: true });
  const tmp = join(cache, "node-x");
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp);
  sh("tar", ["-xf", file, "-C", tmp, `${strip_prefix}/bin/node`, `${strip_prefix}/LICENSE`]);
  copyFileSync(join(tmp, strip_prefix, "bin/node"), join(res, "node/bin/node"));
  chmodSync(join(res, "node/bin/node"), 0o755);
  copyFileSync(join(tmp, strip_prefix, "LICENSE"), join(res, "node/LICENSE"));
  rmSync(tmp, { recursive: true, force: true });
}

function workerd() {
  const pkg = bundle.workerd.package[platform];
  const pnpmDir = join(repo, "node_modules/.pnpm");
  const slot = readdirSync(pnpmDir).find((d) => d === `${pkg.replace("/", "+")}@${bundle.workerd.version}`);
  if (!slot) throw new Error(`${pkg}@${bundle.workerd.version} is not installed; run pnpm install --frozen-lockfile on ${platform}`);
  copyFileSync(join(pnpmDir, slot, "node_modules", pkg, "bin/workerd"), join(res, "bin/workerd"));
  chmodSync(join(res, "bin/workerd"), 0o755);
}

async function controlPlane() {
  const cp = join(res, "cp");
  mkdirSync(cp, { recursive: true });
  const worker = join(repo, "apps/control-plane/dist/worker.js");
  if (!existsSync(worker)) throw new Error("no apps/control-plane/dist/worker.js; run pnpm --filter @alethio/control-plane build");
  copyFileSync(worker, join(cp, "worker.js"));
  const { configFor } = await import(join(repo, "apps/control-plane/dev/workerd.ts"));
  configFor(join(cp, "worker.js"));
  const { build } = await import(join(repo, "apps/control-plane/node_modules/esbuild/lib/main.js"));
  await build({ entryPoints: [join(repo, "apps/control-plane/dev/codes.ts")], outfile: join(cp, "codes.mjs"), bundle: true, platform: "node", format: "esm", logLevel: "warning" });
}

/** Every `.bin/<name>` symlink as a sh wrapper that execs its target, relative to its own directory. */
function binWrappers(tree) {
  const links = [];
  walk(tree, (p, st) => st.isSymbolicLink() && dirname(p).endsWith("/.bin") && links.push(p));
  for (const p of links) {
    const target = readlinkSync(p);
    const abs = resolve(dirname(p), target);
    unlinkSync(p);
    if (!existsSync(abs)) continue;
    writeFileSync(p, `#!/bin/sh\nexec "$(dirname "$0")/${target}" "$@"\n`, { mode: 0o755 });
    chmodSync(abs, statSync(abs).mode | 0o555);
  }
}

function deploy(id, dest) {
  rmSync(dest, { recursive: true, force: true });
  sh("pnpm", ["--filter", `@alethio/harness-${id}`, "deploy", "--legacy", "--prod", "--config.node-linker=hoisted", dest], { cwd: repo });
  rmSync(join(dest, "package.json"), { force: true });
  binWrappers(dest);
  walk(dest, (p, st) => {
    const kind = st.isFile() ? binaryKind(p) : null;
    if (kind && !archOk(kind, platform)) rmSync(p);
  });
  const links = [];
  walk(dest, (p, st) => st.isSymbolicLink() && links.push(relative(dest, p)));
  if (links.length) throw new Error(`${id}: symlinks left after staging: ${links.slice(0, 5).join(", ")}`);
}

/** OpenCode's optional packages bring baseline and musl builds beside the one the node runs
 * (apps/node/src/launch.rs); each is over 200 MB and check-bundle refuses it. */
function opencodeVariants(dest) {
  const modules = join(dest, "node_modules");
  for (const d of readdirSync(modules)) if (/^opencode-(linux|darwin)-/.test(d) && d !== `opencode-${platform}`) rmSync(join(modules, d), { recursive: true, force: true });
}

/** The claude-code tree without the Claude Agent SDK or the CLI it carries (§1.8). */
function claudeBase(dest) {
  deploy("claude-code", dest);
  const scope = join(dest, "node_modules/@anthropic-ai");
  for (const d of readdirSync(scope).filter((d) => d.startsWith("claude-agent-sdk") || d === "claude-code")) rmSync(join(scope, d), { recursive: true, force: true });
  const bin = join(dest, "node_modules/.bin");
  for (const name of existsSync(bin) ? readdirSync(bin) : []) {
    const text = readFileSync(join(bin, name), "utf8");
    if (text.includes("@anthropic-ai/claude-agent-sdk") || text.includes("@anthropic-ai/claude-code") || name === "claude") rmSync(join(bin, name));
  }
  const nested = [];
  walk(dest, (p) => /@anthropic-ai\/claude-agent-sdk/.test(p) && nested.push(relative(dest, p)));
  if (nested.length) throw new Error(`claude-code base: a nested SDK copy is left: ${nested[0]}`);
}

function notices() {
  for (const f of ["LICENSE", "NOTICE"]) copyFileSync(join(repo, f), join(res, f));
  sh(process.execPath, [join(repo, "scripts/third-party-notices.mjs"), "--out", join(res, "THIRD-PARTY-NOTICES.txt"), "--target", triple, "--resources", res], { cwd: repo });
}

/** codesign, again after a failed timestamp request: each Developer ID signature asks Apple's
 * timestamp server, which now and then does not answer. Any other failure is thrown at once. */
async function codesign(args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return sh("codesign", args);
    } catch (e) {
      if (attempt === 5 || !/timestamp service is not available|timestamp was expected but was not found/i.test(e.stderr ?? "")) throw e;
      console.log(`codesign: no timestamp on attempt ${attempt}, retrying`);
      await new Promise((done) => setTimeout(done, attempt * 5000));
    }
  }
}

/** Signs every Mach-O file, deepest paths first, before Tauri signs the app. A Developer ID
 * signature has what notarization asks of each one: hardened runtime and a secure timestamp. */
async function signMachO() {
  const files = [];
  walk(res, (p, st) => {
    if (st.isFile() && binaryKind(p)?.fmt === "macho") files.push(p);
  });
  files.sort((a, b) => b.split("/").length - a.split("/").length);
  const identity = process.env.APPLE_SIGNING_IDENTITY;
  const how = identity
    ? ["--sign", identity, "--options", "runtime", "--timestamp", "--entitlements", join(import.meta.dirname, "entitlements.plist")]
    : ["--sign", "-", "--timestamp=none"];
  for (const f of files) await codesign(["--force", ...how, f]);
  return files.length;
}

function manifest() {
  const files = {};
  walk(res, (p, st) => {
    if (st.isFile()) files[relative(res, p)] = sha256(p);
  });
  const sdkDir = "node_modules/@anthropic-ai/claude-agent-sdk";
  const m = {
    platform,
    claude_cli: bundle.claude_cli,
    key_providers: bundle.key_providers,
    claude_code_base: bundle.claude_code_base,
    claude_sdk: { ...bundle.claude_sdk, dir: sdkDir },
    files,
  };
  writeFileSync(join(res, "bundle-manifest.json"), `${JSON.stringify(m, null, 1)}\n`);
  return Object.keys(files).length;
}

const t0 = Date.now();
rmSync(res, { recursive: true, force: true });
mkdirSync(join(res, "bin"), { recursive: true });
if (!existsSync(nodeBin)) throw new Error(`no alethio-node at ${nodeBin}; cargo build --release --locked -p alethio-node`);
// `cargo test --release --features test-auto-allow` writes the same path, and that build approves
// every tool call. Only it knows `run-once`.
if (!spawnSync(nodeBin, ["run-once"], { encoding: "utf8" }).stderr.includes('unknown command "run-once"')) {
  throw new Error(`${nodeBin} was built with test-auto-allow; cargo build --release --locked -p alethio-node`);
}
copyFileSync(nodeBin, join(res, "bin/alethio-node"));
chmodSync(join(res, "bin/alethio-node"), 0o755);
workerd();
await nodeRuntime();
await controlPlane();
copyFileSync(join(repo, "apps/node/data/gateway-profile.json"), join(res, "gateway-profile.json"));
for (const id of bundle.harnesses) deploy(id, join(res, "harness", id));
opencodeVariants(join(res, "harness/opencode"));
claudeBase(join(res, bundle.claude_code_base));
notices();
const signed = platform.startsWith("darwin") ? await signMachO() : 0;
const n = manifest();
let bytes = 0;
walk(res, (p, st) => (bytes += st.size));
console.log(`OK stage: ${n} files, ${Math.round(bytes / 1e6)} MB, platform=${platform}${signed ? `, signed=${signed}` : ""}, ${Math.round((Date.now() - t0) / 1000)} s`);
