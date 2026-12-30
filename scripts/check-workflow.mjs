#!/usr/bin/env node
// The rules of our two workflows (RULES below, picked by file name). For both: every `uses:` pinned
// to a 40-hex SHA listed in scripts/e2e/tools.json; every job has timeout-minutes within its limit,
// and no step a longer one. desktop.yml (docs/M5-PLAN.md §5, which spends billed macOS minutes):
// a concurrency group with cancel-in-progress: true; an arm64 and an x64 job; the only trigger is a
// push to wip/m5. release.yml: the only trigger is a v* tag; arm64, x64, linux and publish jobs;
// only publish may set permissions, each build needs the tag job, publish needs the three builds, the
// release it creates is a draft that no command in it publishes, and no script has a github or secrets
// expression pasted into it. The files are ours, so a line-based reading of their fixed layout
// (two-space indents) is enough; anything it cannot read is a failure.
//
//   node scripts/check-workflow.mjs [workflow.yml ...]   default .github/workflows/desktop.yml
//   node scripts/check-workflow.mjs --self-test           each broken variant of a good file fails
//   node scripts/check-workflow.mjs --worst arm64|both <workflow.yml>
//                                                         the billed minutes of a run's macOS jobs at their timeouts
import { readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

const root = join(import.meta.dirname, "..");
const tools = JSON.parse(readFileSync(join(root, "scripts/e2e/tools.json"), "utf8"));
const MAX = tools.ci.timeout_minutes_max;

export const RULES = {
  "desktop.yml": { on: "push: branches: [wip/m5]", trigger: "push to wip/m5", cancel: true, max: { "*": MAX }, jobs: ["arm64", "x64"] },
  "release.yml": { on: 'push: tags: ["v*"]', trigger: "a push of a v* tag", max: { "*": 45, arm64: 90, x64: 120 }, jobs: ["arm64", "x64", "linux", "publish"], publisher: "publish", gate: "tag" },
};
const rulesFor = (file) => RULES[basename(file)] ?? RULES["desktop.yml"];

/** The extra rules of a workflow whose `publisher` job makes a release. */
function releaseProblems(lines, jobs, publisher, gate) {
  const problems = [];
  const at = lines.indexOf("permissions:");
  if (at < 0 || lines[at + 1] !== "  contents: read" || /^ {2}\S/.test(lines[at + 2] ?? "")) problems.push("top-level permissions must be exactly contents: read");
  // A write can be spelled too many ways to search for, so no other job may have a permissions key,
  // and the publisher's block is read exactly.
  for (const j of jobs.values()) {
    const at = j.body.findIndex((l) => /^\s*["']?permissions["']?\s*:/.test(l));
    if (j.name !== publisher) {
      if (at >= 0) problems.push(`job ${j.name} may not set permissions`);
      continue;
    }
    const end = j.body.findIndex((l, i) => i > at && !l.startsWith("      "));
    const grants = at < 0 ? [] : j.body.slice(at + 1, end < 0 ? j.body.length : end).map((l) => l.trim());
    const writes = grants.filter((g) => !/^[\w-]+: read$/.test(g));
    if (j.body[at] !== "    permissions:" || writes.join() !== "contents: write") problems.push(`job ${publisher} must write contents and nothing else, found: ${writes.join(", ") || "none"}`);
  }
  for (const n of ["arm64", "x64", "linux"]) {
    if (jobs.has(publisher) && !jobs.get(publisher).needs.includes(n)) problems.push(`job ${publisher} does not need ${n}`);
    if (jobs.has(n) && !jobs.get(n).needs.includes(gate)) problems.push(`job ${n} does not need ${gate}`);
  }
  const code = lines.filter((l) => !l.trimStart().startsWith("#")).join("\n").replace(/\\\n\s*/g, " ");
  const creates = code.split("\n").filter((l) => /\bgh release create\b/.test(l));
  if (!creates.length) problems.push("no gh release create");
  // gh takes the last of a repeated flag, and -d is --draft.
  if (creates.some((l) => !/\s--draft(\s|$)/.test(l) || /\s-[a-zA-Z]*d(=|\s|$)/.test(l))) problems.push("the release is not created as a draft");
  if (/--draft=|\bdraft=["']?(false|0)\b|\bgh release edit\b|\bgh api\b/i.test(code)) problems.push("the workflow must not publish the release");
  let run = null;
  for (const [i, l] of lines.entries()) {
    const indent = l.search(/\S/);
    if (run !== null && indent >= 0 && indent <= run) run = null;
    const r = /^(\s*(?:- )?)run:(.*)$/.exec(l);
    if (r) run = r[1].length;
    if (run !== null && /\$\{\{[^}]*\b(github|secrets|inputs)\b/.test(l)) problems.push(`line ${i + 1}: an expression is pasted into a script; pass it by env`);
  }
  return problems;
}

export function check(text, rules = RULES["desktop.yml"]) {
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
  if (!on || onBody.join(" ") !== rules.on) problems.push(`trigger must be exactly ${rules.trigger}, found: ${onBody.join(" ") || "none"}`);
  const conc = block("concurrency");
  if (rules.cancel && (!conc || !conc.some((l) => /^\s+group:\s*\S/.test(l)) || !conc.some((l) => /^\s+cancel-in-progress:\s*true\s*$/.test(l)))) problems.push("concurrency needs a group and cancel-in-progress: true");
  const jobsAt = lines.indexOf("jobs:");
  if (jobsAt < 0) problems.push("no jobs");
  const jobs = new Map();
  let cur = null;
  for (const l of lines.slice(jobsAt + 1)) {
    const j = /^ {2}([\w-]+):\s*$/.exec(l);
    if (j) {
      cur = { name: j[1], timeout: null, needs: [], runsOn: null, stepTimeouts: [], body: [] };
      jobs.set(cur.name, cur);
      continue;
    }
    if (!cur) continue;
    cur.body.push(l);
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
    else {
      const max = rules.max[j.name] ?? rules.max["*"];
      if (j.timeout > max) problems.push(`job ${j.name} timeout-minutes ${j.timeout} > ${max}`);
    }
    for (const s of j.stepTimeouts) if (j.timeout !== null && s > j.timeout) problems.push(`job ${j.name} has a step timeout ${s} over its own`);
    if (!j.runsOn) problems.push(`job ${j.name} has no runs-on`);
  }
  for (const n of rules.jobs) if (!jobs.has(n)) problems.push(`no ${n} job`);
  if (rules.publisher) problems.push(...releaseProblems(lines, jobs, rules.publisher, rules.gate));
  const macJobs = [...jobs.values()].filter((j) => /^macos/.test(j.runsOn ?? ""));
  const billed = (js) => js.reduce((s, j) => s + (j.timeout ?? MAX) * tools.ci.macos_multiplier, 0);
  return { problems, uses, jobs: jobs.size, mac: macJobs.length, worst_billed: billed(macJobs), worst_arm64: billed(macJobs.filter((j) => j.name === "arm64")) };
}

/** Broken copies of each workflow's own text that its rules must refuse. */
function variants(file, good) {
  const firstJobTimeout = /^ {4}timeout-minutes: (\d+)$/m;
  const t = Number(firstJobTimeout.exec(good)?.[1]);
  const max = RULES[file].max["*"];
  const common = {
    unpinned: good.replace(/actions\/checkout@[0-9a-f]{40}/, "actions/checkout@v7"),
    unlisted: good.replace(/actions\/checkout@[0-9a-f]{40}/, `actions/checkout@${"a".repeat(40)}`),
    no_timeout: good.replace(/^ {4}timeout-minutes: \d+\n/m, ""),
    long_timeout: good.replace(firstJobTimeout, `    timeout-minutes: ${max + 7}`),
    step_over_job: good.replace(firstJobTimeout, `    timeout-minutes: ${t}\n    steps:\n      - run: true\n        timeout-minutes: ${t + 1}`),
    no_x64: good.replace(/^ {2}x64:$/m, "  intel:"),
    dispatch: good.replace("on:\n  push:", "on:\n  workflow_dispatch:\n  push:"),
  };
  if (file === "desktop.yml") {
    return { ...common, no_cancel: good.replace("cancel-in-progress: true", "cancel-in-progress: false"), other_branch: good.replace("branches: [wip/m5]", "branches: [main]") };
  }
  return {
    ...common,
    branch_trigger: good.replace('tags: ["v*"]', "branches: [main]"),
    no_arm64: good.replace(/^ {2}arm64:$/m, "  silicon:"),
    no_linux: good.replace(/^ {2}linux:$/m, "  deb:"),
    top_write: good.replace("permissions:\n  contents: read", "permissions:\n  contents: write"),
    build_writes: good.replace("    needs: tag\n", "    needs: tag\n    permissions:\n      contents: write\n"),
    build_writes_flow: good.replace("    needs: tag\n", "    needs: tag\n    permissions: { contents: write }\n"),
    build_writes_comment: good.replace("    needs: tag\n", "    needs: tag\n    permissions:\n      contents: write # x\n"),
    build_writes_quoted: good.replace("    needs: tag\n", '    needs: tag\n    permissions:\n      contents: "write"\n'),
    publish_more_writes: good.replace("      actions: read\n", '      actions: read\n      packages: "write"\n'),
    build_needs_nothing: good.replace("    needs: tag\n", "    needs: []\n"),
    draft_overridden: good.replace(" --draft --prerelease", " --draft --draft=0 --prerelease"),
    draft_short_flag: good.replace(" --draft --prerelease", " --draft -d=false --prerelease"),
    api_publishes: good.replace("--clobber out/*", '--clobber out/*\n            gh api -X PATCH "repos/$GITHUB_REPOSITORY/releases/1" -F draft=false'),
    publish_needs: good.replace("needs: [tag, arm64, x64, linux]", "needs: [tag, arm64, x64]"),
    not_draft: good.replace(" --draft --prerelease", " --prerelease"),
    publishes: good.replace("--clobber out/*", '--clobber out/*\n            gh release edit "$TAG" --draft=false'),
    injected: good.replace('[ "$TAG" = "v$version" ]', '[ "${{ github.ref_name }}" = "v$version" ]'),
  };
}

function selfTest() {
  const failures = [];
  let refused = 0;
  for (const file of Object.keys(RULES)) {
    const good = readFileSync(join(root, ".github/workflows", file), "utf8");
    const found = check(good, RULES[file]).problems;
    if (found.length) failures.push(`good ${file} refused: ${found.join("; ")}`);
    for (const [name, text] of Object.entries(variants(file, good))) {
      if (text === good) failures.push(`${file} variant ${name} did not change the file`);
      else if (!check(text, RULES[file]).problems.length) failures.push(`${file} variant ${name} passed`);
      else refused++;
    }
  }
  if (failures.length) {
    for (const f of failures) console.log(`FAIL ${f}`);
    process.exit(1);
  }
  console.log(`OK check-workflow self-test: ${refused} broken variants refused`);
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const args = process.argv.slice(2);
  if (args[0] === "--self-test") selfTest();
  else if (args[0] === "--worst") {
    const file = args[2] ?? join(root, ".github/workflows/desktop.yml");
    const r = check(readFileSync(file, "utf8"), rulesFor(file));
    console.log(args[1] === "arm64" ? r.worst_arm64 : r.worst_billed);
  }
  else {
    let failed = false;
    for (const f of args.length ? args : [join(root, ".github/workflows/desktop.yml")]) {
      const r = check(readFileSync(f, "utf8"), rulesFor(f));
      if (r.problems.length) {
        failed = true;
        for (const p of r.problems) console.log(`FAIL ${relative(root, f)}: ${p}`);
      } else console.log(`OK workflow: ${relative(root, f)}, ${r.uses} uses pinned, ${r.jobs} jobs, ${r.mac} macOS jobs, worst case ${r.worst_billed} billed minutes`);
    }
    if (failed) process.exit(1);
  }
}
