#!/usr/bin/env node
// Fails before a build or an image pull would fill the disk (docs/M4-PLAN.md §5 disk budget): a cold
// build needs 4 GB free, e2e setup 5 GB before node 2's image. Below the need it lists the largest
// directories of the repo and Docker's usage instead.
//
//   node scripts/check-disk.mjs --need-gb <n> [--path <dir>]
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const root = join(import.meta.dirname, "..");
const { values: opt } = parseArgs({ options: { "need-gb": { type: "string" }, path: { type: "string", default: root } } });
const need = Number(opt["need-gb"]);
if (!Number.isFinite(need) || need <= 0) {
  console.error("usage: check-disk.mjs --need-gb <n> [--path <dir>]");
  process.exit(2);
}
const free = (Number(execFileSync("df", ["-Pk", opt.path], { encoding: "utf8" }).trim().split("\n").at(-1).trim().split(/\s+/)[3]) * 1024) / 1e9;
const shown = Math.floor(free * 10) / 10;
if (free >= need) {
  console.log(`OK disk: ${shown} GB free, need ${need}`);
  process.exit(0);
}
console.log(`FAIL disk: ${shown} GB free, need ${need}. Largest:`);
const dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== ".git").map((d) => join(root, d.name));
const du = spawnSync("du", ["-sk", ...dirs], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
for (const line of du.map((l) => l.split("\t")).sort((a, b) => Number(b[0]) - Number(a[0])).slice(0, 8)) {
  console.log(`  ${((Number(line[0]) * 1024) / 1e9).toFixed(1)} GB ${line[1].slice(root.length + 1)}`);
}
const docker = spawnSync("docker", ["system", "df"], { encoding: "utf8" });
if (docker.status === 0) for (const line of docker.stdout.trim().split("\n")) console.log(`  docker ${line}`);
process.exit(1);
