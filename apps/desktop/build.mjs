#!/usr/bin/env node
// Builds the desktop app for this machine (docs/M5-PLAN.md §2, §5 D3 and M2):
//   node apps/desktop/build.mjs --bundle deb|app|dmg [--target <rust triple>] [--no-stage]
// Stages the resources (stage.mjs), writes the gitignored src-tauri/tauri.product.json from the
// repo's product.json (P0 row 1: a --config file reaches both the binary and the bundler), and runs
// `tauri build`. A dmg is the macOS app packed by pack-dmg.sh, not Tauri's DMG bundler. With
// APPLE_SIGNING_IDENTITY set the app is signed with it, and Tauri notarizes and staples it when
// APPLE_API_ISSUER, APPLE_API_KEY (the key id) and APPLE_API_KEY_PATH (the .p8 file) are set too.
// Prints `OK build: <bundle path>`.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "../..");
const tauriDir = join(import.meta.dirname, "src-tauri");
const argv = process.argv.slice(2);
const opt = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const kind = opt("--bundle", null);
if (!["deb", "app", "dmg"].includes(kind)) {
  console.error("usage: build.mjs --bundle deb|app|dmg [--target <triple>] [--no-stage]");
  process.exit(2);
}
const target = opt("--target", null);
const run = (cmd, args, o = {}) => execFileSync(cmd, args, { stdio: "inherit", ...o });
// An unset CI secret arrives as "", which Tauri reads as set.
for (const k of Object.keys(process.env)) if (k.startsWith("APPLE_") && !process.env[k]) delete process.env[k];
const identity = process.env.APPLE_SIGNING_IDENTITY;

const product = JSON.parse(readFileSync(join(repo, "product.json"), "utf8"));
const tauriKind = kind === "dmg" ? "app" : kind;
const config = {
  productName: product.name,
  identifier: product.identifier,
  bundle: {
    targets: [tauriKind],
    resources: { "target-stage/resources/": "resources/" },
    // Over tauri.conf.json's ad hoc "-".
    ...(identity && { macOS: { signingIdentity: identity, entitlements: join(import.meta.dirname, "entitlements.plist") } }),
  },
};
writeFileSync(join(tauriDir, "tauri.product.json"), `${JSON.stringify(config, null, 2)}\n`);

if (!argv.includes("--no-stage")) {
  run("pnpm", ["--filter", "@alethio/web", "build"], { cwd: repo });
  run("pnpm", ["--filter", "@alethio/control-plane", "build"], { cwd: repo });
  run(process.execPath, [join(import.meta.dirname, "stage.mjs"), ...(target ? ["--node-bin", join(repo, `target/${target}/release/alethio-node`)] : [])]);
}
const tauri = join(import.meta.dirname, "node_modules/.bin/tauri");
if (!existsSync(tauri)) throw new Error("no tauri CLI; run pnpm install --frozen-lockfile");
const bundles = join(repo, "target", ...(target ? [target] : []), "release/bundle");
const one = (dir, ext) => {
  const found = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(ext)).map((f) => join(dir, f)) : [];
  if (found.length !== 1) throw new Error(`expected one ${ext} in ${dir}, found ${found.join(", ") || "none"}`);
  return found[0];
};
run(tauri, ["build", "--config", "tauri.product.json", "--bundles", tauriKind, ...(target ? ["--target", target] : [])], { cwd: tauriDir, env: { ...process.env, CI: "true" } });
const built = one(join(bundles, tauriKind === "app" ? "macos" : "deb"), `.${tauriKind}`);
if (kind === "dmg") {
  const { version } = JSON.parse(readFileSync(join(tauriDir, "tauri.conf.json"), "utf8"));
  const arch = (target ?? (process.arch === "arm64" ? "aarch64" : "x86_64")).startsWith("aarch64") ? "arm64" : "x64";
  const dmg = join(bundles, "dmg", `${product.name}-${version}-${arch}.dmg`);
  run(join(import.meta.dirname, "pack-dmg.sh"), [built, dmg]);
  console.log(`OK build: ${dmg}`);
} else console.log(`OK build: ${built}`);
