#!/usr/bin/env node
// Builds the desktop app for this machine (docs/M5-PLAN.md §2, §5 D3 and M2):
//   node apps/desktop/build.mjs --bundle deb|dmg [--target <rust triple>] [--no-stage]
// Stages the resources (stage.mjs), writes the gitignored src-tauri/tauri.product.json from the
// repo's product.json (P0 row 1: a --config file reaches both the binary and the bundler), and runs
// `tauri build`. Prints `OK build: <bundle path>`.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "../..");
const tauriDir = join(import.meta.dirname, "src-tauri");
const argv = process.argv.slice(2);
const opt = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const kind = opt("--bundle", null);
if (!["deb", "dmg"].includes(kind)) {
  console.error("usage: build.mjs --bundle deb|dmg [--target <triple>] [--no-stage]");
  process.exit(2);
}
const target = opt("--target", null);
const run = (cmd, args, o = {}) => execFileSync(cmd, args, { stdio: "inherit", ...o });

const product = JSON.parse(readFileSync(join(repo, "product.json"), "utf8"));
const config = {
  productName: product.name,
  identifier: product.identifier,
  bundle: { targets: [kind], resources: { "target-stage/resources/": "resources/" } },
};
writeFileSync(join(tauriDir, "tauri.product.json"), `${JSON.stringify(config, null, 2)}\n`);

if (!argv.includes("--no-stage")) run(process.execPath, [join(import.meta.dirname, "stage.mjs"), ...(target ? ["--node-bin", join(repo, `target/${target}/release/alethio-node`)] : [])]);
const tauri = join(import.meta.dirname, "node_modules/.bin/tauri");
if (!existsSync(tauri)) throw new Error("no tauri CLI; run pnpm install --frozen-lockfile");
run(tauri, ["build", "--config", "tauri.product.json", "--bundles", kind, ...(target ? ["--target", target] : [])], { cwd: tauriDir, env: { ...process.env, CI: "true" } });

const dir = join(repo, "target", ...(target ? [target] : []), "release/bundle", kind);
const built = readdirSync(dir).filter((f) => f.endsWith(`.${kind}`)).map((f) => join(dir, f));
if (built.length !== 1) throw new Error(`expected one .${kind} in ${dir}, found ${built.join(", ") || "none"}`);
console.log(`OK build: ${built[0]}`);
