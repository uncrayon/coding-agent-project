#!/usr/bin/env node
// M5.2 acceptance (docs/M5.2-PLAN.md §6), run by scripts/e2e-m5.2.sh. Prints OBSERVE, GAP, SKIP, PENDING
// and MANUAL lines and ends with `VERDICT: PASS|FAIL|INCONCLUSIVE <one line>`; exits 0 only on PASS (1 on
// FAIL, 2 on INCONCLUSIVE). A second concurrent run exits on its lock.
//
//   node scripts/e2e/m52.mjs [--leg hermetic|live|app] [--only l,p,r,a,x] [--keep] [--no-build] [--port 8890]
//                            [--node-bin <path>] [--run <dir>]
//   node scripts/e2e/m52.mjs --self-test       the infrastructure's own checks, no node session
//
// Every check reads an independent source: the control plane's SQLite files with node:sqlite, the fakes'
// own request logs, `ps`, `lsof`, `lstat` and byte comparison. Nothing reads what the product says about itself.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { root } from "./lib.mjs";
import { acceptedGaps, applicableGaps, checkGaps, gateRefusal, printGapLines } from "./m52-gap.mjs";
import { dryRun } from "./m52-dryrun.mjs";
import { Report, acquireLock, verdictOf } from "./m52-core.mjs";
import { SCENARIOS, detectUnits } from "./m52-scenarios.mjs";
import { selfTest } from "./m52-selftest.mjs";
import { claimDevice, portsFree, startStack } from "./m52-stack.mjs";

const { values: opt, positionals } = parseArgs({
  options: {
    "self-test": { type: "boolean", default: false },
    leg: { type: "string", default: "hermetic" },
    only: { type: "string" },
    steps: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
    "keep-login": { type: "boolean", default: false },
    "no-build": { type: "boolean", default: false },
    port: { type: "string", default: process.env.E2E_M52_PORT ?? "8890" },
    "node-bin": { type: "string" },
    run: { type: "string" },
  },
  allowPositionals: true,
});

async function hermetic() {
  const report = new Report();
  const only = opt.only ? new Set(opt.only.split(",")) : null;
  const chosen = Object.keys(SCENARIOS).filter((k) => !only || only.has(k));
  const unknown = [...(only ?? [])].filter((k) => !(k in SCENARIOS));
  if (unknown.length) {
    report.out(`VERDICT: FAIL unknown scenario ${unknown.join(",")}`);
    return 1;
  }
  const port = Number(opt.port);
  const busy = await portsFree(port, 5);
  if (busy !== null) {
    report.out(`VERDICT: FAIL port ${busy} is in use (E2E_M52_PORT=${port} needs ${port}..${port + 4})`);
    return 1;
  }
  const nodeBin = opt["node-bin"] ?? ["target/debug/alethio-node", "target/release/alethio-node"].map((p) => join(root, p)).find(existsSync);
  if (!nodeBin) {
    report.out("VERDICT: FAIL no alethio-node binary; build it with: cargo build --locked -p alethio-node --features test-fake-upstream");
    return 1;
  }
  const run = opt.run ?? join(root, ".e2e/m52", new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14));
  mkdirSync(run, { recursive: true });
  const platform = process.platform === "darwin" ? "mac" : "linux";
  report.observe("run", run);
  report.observe("platform", platform);
  const units = detectUnits(root);
  report.observe("units_built", Object.entries(units).filter(([, v]) => v).map(([k]) => k).join(",") || "none");

  if (!chosen.length) report.waiting("scenarios", "E1b", "no scenario is registered");
  let stack = null;
  let violations = [];
  try {
    stack = await startStack({ run, port, nodeBin });
    const cookie = await claimDevice(stack);
    const onlySteps = opt.steps ? new Set(opt.steps.split(",")) : null;
    const ctx = { report, stack, cookie, platform, units, root, run, nodeBin, onlySteps };
    for (const k of chosen) {
      report.out(`SCENARIO ${k}`);
      try {
        await SCENARIOS[k].run(ctx);
      } catch (e) {
        report.expect(`scenario ${k} ran to its end`, false, String(e?.stack ?? e).split("\n").slice(0, 3).join(" | "));
      }
    }
  } catch (e) {
    report.expect("the stack started", false, String(e?.message ?? e));
  } finally {
    violations = (await stack?.stop?.()) ?? [];
    if (!opt.keep) stack?.canaries.remove();
  }
  report.observe("outbound_non_loopback", violations.length);
  if (stack) report.observe("outbound_samples", stack.observer?.samples ?? 0);

  const p0 = readFileSync(join(root, "docs/M5.2-P0.md"), "utf8");
  const accepted = acceptedGaps(p0);
  report.observe("gate", accepted.gate ?? "absent");
  const applies = applicableGaps(accepted, report.facts);
  const already = new Set(report.gapsPrinted);
  for (const line of printGapLines(applies)) if (!already.has(line.slice(4))) report.out(line);
  const gapCheck = checkGaps({ accepted, applies, output: report.text });
  const v = verdictOf(report, { gapCheck, violations });
  report.out(`VERDICT: ${v.word} ${v.reason}`);
  return v.word === "PASS" ? 0 : v.word === "FAIL" ? 1 : 2;
}

async function main() {
  if (opt["self-test"]) return selfTest({ root, nodeBin: opt["node-bin"], build: !opt["no-build"] });
  if (opt["dry-run"]) {
    const plan = await dryRun();
    console.log(plan.line);
    return plan.ok ? 0 : 1;
  }
  if (opt.leg === "live" || opt.leg === "app") {
    const accepted = acceptedGaps(readFileSync(join(root, "docs/M5.2-P0.md"), "utf8"));
    const refused = gateRefusal(accepted);
    if (refused) {
      console.log(`REFUSED ${refused}`);
      console.log(`VERDICT: INCONCLUSIVE ${refused}`);
      return 2;
    }
    const nodeBin = opt["node-bin"] ?? ["target/debug/alethio-node", "target/release/alethio-node"].map((p) => join(root, p)).find(existsSync);
    const { runApp, runLive } = await import("./m52-live-run.mjs");
    return opt.leg === "live" ? runLive({ root, opt, nodeBin, accepted }) : runApp({ root, opt, dmg: positionals[0], accepted });
  }
  if (opt.leg !== "hermetic") {
    console.log(`VERDICT: FAIL unknown leg ${opt.leg}`);
    return 1;
  }
  const release = acquireLock(join(root, ".e2e/m52.lock"));
  if (!release) {
    console.log("VERDICT: FAIL another e2e-m5.2 run holds .e2e/m52.lock");
    return 1;
  }
  try {
    return await hermetic();
  } finally {
    release();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => process.exit(code), (e) => {
    console.log(`VERDICT: FAIL ${String(e?.stack ?? e).split("\n")[0]}`);
    process.exit(1);
  });
}
