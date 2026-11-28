#!/usr/bin/env node
// Fills bundle/ for the Dockerfile from a linux-x64 stage (apps/desktop/stage.mjs output):
//   node apps/compute/container/prepare.mjs <stage>/resources
// Only the node, Node.js and the harnesses a Cloudflare machine runs (Codex, Pi) are copied.
import { cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";

const res = process.argv[2];
if (!res || !existsSync(join(res, "bin/alethio-node"))) throw new Error("usage: prepare.mjs <linux-x64 stage>/resources");
const out = join(import.meta.dirname, "bundle");
rmSync(out, { recursive: true, force: true });
for (const p of ["bin/alethio-node", "node", "harness/codex", "harness/pi"]) cpSync(join(res, p), join(out, p), { recursive: true, verbatimSymlinks: true });
console.log(`OK bundle in ${out}`);
