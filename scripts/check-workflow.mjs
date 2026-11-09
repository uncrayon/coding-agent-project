#!/usr/bin/env node
// The rules of docs/M5-PLAN.md §5 for the desktop workflow, which spends billed macOS minutes:
// every `uses:` pinned to a 40-hex SHA listed in scripts/e2e/tools.json; every job has
// timeout-minutes of at most 30, and no step a longer one; a concurrency group with
// cancel-in-progress: true; an arm64 and an x64 job; the only trigger is a push to wip/m5. The file is ours, so a line-based reading of
// its fixed layout (two-space indents) is enough; anything it cannot read is a failure.
//
//   node scripts/check-workflow.mjs [workflow.yml ...]   default .github/workflows/desktop.yml
//   node scripts/check-workflow.mjs --self-test           each broken variant of a good file fails
//   node scripts/check-workflow.mjs --worst arm64|both <workflow.yml>
//                                                         the billed minutes of a run's macOS jobs at their timeouts
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dirname, "..");
const tools = JSON.parse(readFileSync(join(root, "scripts/e2e/tools.json"), "utf8"));
const MAX = tools.ci.timeout_minutes_max;

export function check(text) {
  const problems = [];
  const lines = text.split("\n");
  const pinned = new Map(tools.actions.map((a) => [`${a.uses}@${a.sha}`, a.tag]));
  let uses = 0;
  for (const [i, l] of lines.entries()) {
    const m = /^\s*(?:-\s+)?uses:\s*(\S+)/.exec(l);
    if (!m) continue;
    uses++;
    if (!/^[\w.-]+\/[\w.-]+(\/[\w.-]+)*@[0-9a-f]{40}$/.test(m[1])) problems.push(`line ${i + 1}: ${m[1]} is not pinned to a commit SHA`);
    else if (!pinned.has(m[1])) problems.push(`line ${i + 1}: ${m[1]} is not in scripts/e2e/tools.json`);
  }
  const block = (name, indent = "") => {
    const start = lines.findIndex((l) => l === `${indent}${name}:` || l.startsWith(`${indent}${name}: `));
    if (start < 0) return null;
    const end = lines.findIndex((l, j) => j > start && l.trim() && !l.startsWith(`${indent}  `) && !l.trimStart().startsWith("#"));
    return lines.slice(start, end < 0 ? lines.length : end);
  };
  const on = block("on");
  const onBody = (on ?? []).slice(1).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (!on || onBody.join(" ") !== "push: branches: [wip/m5]") problems.push(`trigger must be exactly push to wip/m5, found: ${onBody.join(" ") || "none"}`);
  const conc = block("concurrency");
  if (!conc || !conc.some((l) => /^\s+group:\s*\S/.test(l)) || !conc.some((l) => /^\s+cancel-in-progress:\s*true\s*$/.test(l))) problems.push("concurrency needs a group and cancel-in-progress: true");
  const jobsAt = lines.indexOf("jobs:");
  if (jobsAt < 0) problems.push("no jobs");
  const jobs = new Map();
  let cur = null;
  for (const l of lines.slice(jobsAt + 1)) {
    const j = /^ {2}([\w-]+):\s*$/.exec(l);
    if (j) {
      cur = { name: j[1], timeout: null, needs: [], runsOn: null, stepTimeouts: [] };
      jobs.set(cur.name, cur);
      continue;
    }
    if (!cur) continue;
    const t = /^ {4}timeout-minutes:\s*(\d+)\s*$/.exec(l);
    if (t) cur.timeout = Number(t[1]);
    const st = /^ {8}timeout-minutes:\s*(\d+)\s*$/.exec(l);
    if (st) cur.stepTimeouts.push(Number(st[1]));
    const n = /^ {4}needs:\s*(.+)$/.exec(l);
    if (n) cur.needs = n[1].replace(/[[\]]/g, "").split(",").map((s) => s.trim()).filter(Boolean);
    const r = /^ {4}runs-on:\s*(\S+)/.exec(l);
    if (r) cur.runsOn = r[1];
  }
  for (const j of jobs.values()) {
    if (j.timeout === null) problems.push(`job ${j.name} has no timeout-minutes`);
    else if (j.timeout > MAX) problems.push(`job ${j.name} timeout-minutes ${j.timeout} > ${MAX}`);
    for (const s of j.stepTimeouts) if (j.timeout !== null && s > j.timeout) problems.push(`job ${j.name} has a step timeout ${s} over its own`);
    if (!j.runsOn) problems.push(`job ${j.name} has no runs-on`);
  }
  if (!jobs.has("arm64")) problems.push("no arm64 job");
  if (!jobs.has("x64")) problems.push("no x64 job");
  const macJobs = [...jobs.values()].filter((j) => /^macos/.test(j.runsOn ?? ""));
  const billed = (js) => js.reduce((s, j) => s + (j.timeout ?? MAX) * tools.ci.macos_multiplier, 0);
  return { problems, uses, jobs: jobs.size, mac: macJobs.length, worst_billed: billed(macJobs), worst_arm64: billed(macJobs.filter((j) => j.name === "arm64")) };
}

function selfTest() {
  const good = readFileSync(join(root, ".github/workflows/desktop.yml"), "utf8");
  const firstJobTimeout = /^ {4}timeout-minutes: (\d+)$/m;
  const t = Number(firstJobTimeout.exec(good)?.[1]);
  const bad = {
    unpinned: good.replace(/actions\/checkout@[0-9a-f]{40}/, "actions/checkout@v7"),
    unlisted: good.replace(/actions\/checkout@[0-9a-f]{40}/, `actions/checkout@${"a".repeat(40)}`),
    no_timeout: good.replace(/^ {4}timeout-minutes: \d+\n/m, ""),
    long_timeout: good.replace(firstJobTimeout, `    timeout-minutes: ${tools.ci.timeout_minutes_max + 7}`),
    no_cancel: good.replace("cancel-in-progress: true", "cancel-in-progress: false"),
    step_over_job: good.replace(firstJobTimeout, `    timeout-minutes: ${t}\n    steps:\n      - run: true\n        timeout-minutes: ${t + 1}`),
    no_x64: good.replace(/^ {2}x64:$/m, "  intel:"),
    dispatch: good.replace("on:\n  push:", "on:\n  workflow_dispatch:\n  push:"),
    other_branch: good.replace("branches: [wip/m5]", "branches: [main]"),
  };
  const failures = [];
  if (check(good).problems.length) failures.push(`good file refused: ${check(good).problems.join("; ")}`);
  for (const [name, text] of Object.entries(bad)) {
    if (text === good) failures.push(`variant ${name} did not change the file`);
    else if (!check(text).problems.length) failures.push(`variant ${name} passed`);
  }
  if (failures.length) {
    for (const f of failures) console.log(`FAIL ${f}`);
    process.exit(1);
  }
  console.log(`OK check-workflow self-test: ${Object.keys(bad).length} broken variants refused`);
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const args = process.argv.slice(2);
  if (args[0] === "--self-test") selfTest();
  else if (args[0] === "--worst") {
    const r = check(readFileSync(args[2] ?? join(root, ".github/workflows/desktop.yml"), "utf8"));
    console.log(args[1] === "arm64" ? r.worst_arm64 : r.worst_billed);
  }
  else {
    let failed = false;
    for (const f of args.length ? args : [join(root, ".github/workflows/desktop.yml")]) {
      const r = check(readFileSync(f, "utf8"));
      if (r.problems.length) {
        failed = true;
        for (const p of r.problems) console.log(`FAIL ${relative(root, f)}: ${p}`);
      } else console.log(`OK workflow: ${relative(root, f)}, ${r.uses} uses pinned, ${r.jobs} jobs, ${r.mac} macOS jobs, worst case ${r.worst_billed} billed minutes`);
    }
    if (failed) process.exit(1);
  }
}
