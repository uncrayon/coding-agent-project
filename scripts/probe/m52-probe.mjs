#!/usr/bin/env node
// P0-A of docs/M5.2-PLAN.md §5: one `PROBE_M52 row=<n> <outcome>` line per row. The default run is
// hermetic: the real harness binaries against scripts/e2e/fake-openai.mjs, the draft profile
// scripts/probe/m52-draft.sb on canaries in throwaway dirs, no model spend. Consent rows (13, 17,
// 20) run only with --consent; live rows (L1 to L6) only with --live and the consent token the
// coordinator passes after the user's yes in chat. T1 is the user's own reading.
//
//   node scripts/probe/m52-probe.mjs [--rows 6a,9,...] [--consent] [--live --live-consent m52-live-<YYYY-MM-DD>]
//   node scripts/probe/m52-probe.mjs --rows 13,14,17,22 --generated --consent [--node-data <dir>]
//
// --generated (U4) runs those rows under the node's own spec() and profile() and hands every
// tree's descriptors through the node's guard. Rows 14 and 22 run under the draft first, and
// `generated_matches_draft` names any probe whose outcome differs. Row 13 lists the hub servers
// in the node's last registry snapshot (--node-data, the desktop app's node dir by default).
//
// Raw results go to .probe/m52/results/row-<n>.json (names, counts, outcomes; no token, prompt or
// canary value). The probe dir under ~/Library/Application Support/dev.alethio.m52-probe/ is
// removed on exit.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { startFakeOpenai } from "../e2e/fake-openai.mjs";
import { buildChild } from "./m52/child.mjs";
import { HARNESSES, ROOT, runSession } from "./m52/harnesses.mjs";
import { row13, row14, row17, row22, row6a } from "./m52/rows-sandbox.mjs";
import { PLAN_MODEL, row9, row10, row11, row12, row18, row19, trailSessions } from "./m52/rows-wire.mjs";
import { row20 } from "./m52/row20.mjs";
import { removeOutsideCanaries, runDir, useProfile } from "./m52/sandbox.mjs";

/** Every P0-A row: its gate and, for the rows this script runs, how. */
export const ROWS = [
  { id: "16", gate: "hermetic" },
  { id: "6a", gate: "hermetic" },
  { id: "14", gate: "hermetic" },
  { id: "22", gate: "hermetic" },
  { id: "11", gate: "hermetic" },
  { id: "9", gate: "hermetic" },
  { id: "10", gate: "hermetic" },
  { id: "19", gate: "hermetic" },
  { id: "18", gate: "hermetic" },
  { id: "12", gate: "hermetic" },
  { id: "15", gate: "hermetic" },
  { id: "13", gate: "consent" },
  { id: "17", gate: "consent" },
  { id: "20", gate: "consent" },
  { id: "L1", gate: "live" },
  { id: "L2", gate: "live" },
  { id: "L3", gate: "live" },
  { id: "L4", gate: "live" },
  { id: "L5", gate: "live" },
  { id: "L6", gate: "live" },
  { id: "T1", gate: "user" },
];

export const liveToken = (d = new Date()) => `m52-live-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The rows U4 reruns under the node's own generator (§5 row U4). */
export const GENERATED_ROWS = ["13", "14", "17", "22"];

/** Which rows run and which are refused, from the flags alone. Pure. */
export function plan({ rows = null, consent = false, live = false, liveConsent = null, generated = false } = {}, today = new Date()) {
  if (generated && (live || !rows || rows.some((r) => !GENERATED_ROWS.includes(r)))) return { refuse: `generated_rows: --generated runs only --rows ${GENERATED_ROWS.join(",")} or a subset` };
  if (live && liveConsent !== liveToken(today)) return { refuse: `missing_consent: --live needs --live-consent ${liveToken(today)}, passed only after the user's yes in chat to the P0-A live list (§5 Consent)` };
  const wanted = rows ? new Set(rows) : null;
  const unknown = wanted ? [...wanted].filter((r) => !ROWS.some((x) => x.id === r)) : [];
  if (unknown.length) return { refuse: `unknown_rows: ${unknown.join(",")}` };
  const run = [];
  const pending = [];
  for (const r of ROWS) {
    if (wanted && !wanted.has(r.id)) continue;
    const ok = r.gate === "hermetic" ? !live || wanted !== null : r.gate === "consent" ? consent : r.gate === "live" ? live : false;
    if (ok) run.push(r.id);
    else pending.push({ id: r.id, why: r.gate === "consent" ? "pending_consent" : r.gate === "live" ? "pending_live" : r.gate === "user" ? "pending_user" : "not_selected" });
  }
  return { run, pending };
}

const say = (line) => console.log(`PROBE_M52 ${line}`);

/** The `a/b/c` paths of every scalar in `o`. */
const leavesOf = (o, at = "", out = {}) => {
  for (const [k, v] of Object.entries(o ?? {})) {
    if (v && typeof v === "object") leavesOf(v, `${at}${k}/`, out);
    else out[`${at}${k}`] = v;
  }
  return out;
};

/** The paths whose values differ between two row results, sorted. Pure. */
export function leafDiff(a, b) {
  const [x, y] = [leavesOf(a), leavesOf(b)];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => x[k] !== y[k]).sort();
}

/** Row 17's `{breaks}` against the data file's: `none`, or the names in one and not the other. Pure. */
export const breaksDiff = (got, recorded) => {
  const d = [...got.filter((n) => !recorded.includes(n)), ...recorded.filter((n) => !got.includes(n))].sort();
  return d.length ? d.join(",") : "none";
};
const freeGb = () => Math.round((Number(execFileSync("/bin/df", ["-k", "/"], { encoding: "utf8" }).trim().split("\n").at(-1).split(/\s+/)[3]) / 1024 / 1024) * 10) / 10;

async function main() {
  const { values: opt } = parseArgs({ options: { rows: { type: "string" }, consent: { type: "boolean", default: false }, live: { type: "boolean", default: false }, "live-consent": { type: "string" }, generated: { type: "boolean", default: false }, "node-data": { type: "string", default: join(homedir(), "Library/Application Support/dev.alethio.desktop/node") } } });
  const p = plan({ rows: opt.rows ? opt.rows.split(",").filter(Boolean) : null, consent: opt.consent, live: opt.live, liveConsent: opt["live-consent"] ?? null, generated: opt.generated });
  if (p.refuse) {
    say(`refused ${p.refuse}`);
    process.exit(2);
  }
  const results = join(ROOT, ".probe/m52/results");
  mkdirSync(results, { recursive: true });
  const base = runDir();
  let failed = false;
  const cleanup = () => {
    rmSync(base, { recursive: true, force: true });
    removeOutsideCanaries();
    say(`cleanup probe_dir_gone=${existsSync(base) ? "no" : "yes"}`);
  };
  process.on("SIGINT", () => (cleanup(), process.exit(130)));
  process.on("SIGTERM", () => (cleanup(), process.exit(143)));
  const fakeLog = join(results, `fake-openai-${basename(base)}.jsonl`);
  const fake = await startFakeOpenai({ mode: "record", log: fakeLog });
  say(`fake_log ${relative(ROOT, fakeLog)}`);
  const ctx = { base, fake, disk: { start: freeGb() } };
  const record = (id, r) => {
    writeFileSync(join(results, `row-${id}.json`), `${JSON.stringify(r, null, 2)}\n`);
    say(`row=${id} ${r.outcome}`);
  };
  let gen = null;
  const guard = join(ROOT, "target/debug/alethio-node");
  if (opt.generated) {
    if (!existsSync(guard)) {
      say("refused generated_needs_node: cargo build --locked -p alethio-node --features test-fake-upstream");
      process.exit(2);
    }
    gen = buildChild("generator", join(base, "m52_probe_child-generator"));
    useProfile({ generator: gen, guard });
  }
  const differs = [];
  const againstDraft = (id, leaves, run) => async () => {
    useProfile({ guard });
    const draft = await run(join(base, "draft"));
    useProfile({ generator: gen, guard });
    const got = await run(join(base, "generated"));
    const diff = leafDiff(leaves(draft), leaves(got)).map((k) => `${id}:${k}`);
    differs.push(...diff);
    return { ...got, profile: "generated", draft_outcome: draft.outcome, differs_from_draft: diff };
  };
  const runs = {
    "6a": () => row6a(base),
    "14": opt.generated ? againstDraft("14", (r) => r.inside, row14) : () => row14(base),
    "22": opt.generated ? againstDraft("22", (r) => r.results, row22) : () => row22(base),
    "11": async () => (ctx.row11 = await row11(fake, base)),
    "9": async () => row9(await trail()),
    "10": async () => row10(await trail()),
    "19": async () => row19(fake, base, await trail()),
    "18": async () => row18(fake, base, await trail()),
    "12": async () => row12(fake, base, await trail()),
    "15": () => row15(ctx),
    "13": () => row13(base, { runSession, fake, generated: !!gen, nodeData: opt["node-data"] }),
    "17": async () => ({ ...row17(base), profile: gen ? "generated" : "draft" }),
    "20": () => row20(),
  };
  let trailP = null;
  const trail = () => (trailP ??= (async () => {
    const at = ctx.row11?.data?.dsh_patch_path?.startsWith("$DSH_HOME") ? "b" : "a";
    return trailSessions(fake, base, at);
  })());
  try {
    for (const id of p.run) {
      if (id.startsWith("L") || id === "16") continue;
      try {
        const r = await runs[id]();
        record(id, r);
        if (id === "17" && gen) say(`row=17 breaks_diff=${breaksDiff(r.breaks, JSON.parse(readFileSync(join(ROOT, "apps/node/data/sandbox-paths.json"), "utf8")).breaks)}`);
      } catch (e) {
        failed = true;
        record(id, { outcome: `error ${e.message.slice(0, 160)}` });
      }
    }
    if (gen && p.run.some((id) => id === "14" || id === "22")) say(`generated_matches_draft=${differs.length ? `no ${differs.join(",")}` : "yes"}`);
    if (p.run.some((id) => id.startsWith("L"))) await live(ctx, record);
    for (const r of p.pending) say(`row=${r.id} ${r.why}`);
    if (p.run.includes("16")) {
      const end = freeGb();
      const r16 = { outcome: `free_gb start=${ctx.disk.start} before_build=${ctx.disk.beforeBuild ?? "-"} after_build=${ctx.disk.afterBuild ?? "-"} end=${end}${end < 10 ? " stop under_10_gb" : ""}`, ...ctx.disk, end };
      record("16", r16);
    }
  } finally {
    await fake.close();
    cleanup();
  }
  process.exit(failed ? 1 : 0);
}

/**
 * Row 15: the node built with `test-fake-upstream`, the control plane through dev-local, and one
 * keyed gateway session on the fake upstream to its end, through the hermetic e2e's own stack.
 */
async function row15(ctx) {
  const env = { ...process.env, PATH: `/opt/homebrew/opt/rustup/bin:${process.env.HOME}/.cargo/bin:${process.env.PATH}` };
  ctx.disk.beforeBuild = freeGb();
  const args = ["build", "-p", "alethio-node", "--locked", "--features", "test-fake-upstream"];
  const build = spawnSync("cargo", args, { cwd: ROOT, env, encoding: "utf8", timeout: 1_800_000 });
  ctx.disk.afterBuild = freeGb();
  const check = spawnSync(join(ROOT, "scripts/dev-local.sh"), ["--check"], { cwd: ROOT, env, encoding: "utf8", timeout: 300_000 });
  const detail = { build: build.status === 0 ? "ok" : `failed ${(build.stderr ?? "").trim().split("\n").at(-1)?.slice(0, 120)}`, build_args: args.join(" "), dev_local_check: check.status === 0 ? "ok" : `failed rc=${check.status} ${(check.stdout + check.stderr).trim().split("\n").at(-1)?.slice(0, 160)}` };
  if (build.status !== 0 || check.status !== 0) return { outcome: `fails setup build=${detail.build.split(" ")[0]} dev_local_check=${detail.dev_local_check.split(" ")[0]}`, ...detail };
  const { claimDevice, portsFree, startStack } = await import("../e2e/m52-stack.mjs");
  const { scriptedSession, untilSessionEnds } = await import("../e2e/m52-steps.mjs");
  let port = 8960;
  while ((await portsFree(port, 5)) !== null) port += 10;
  // The stack's enroll command is a shell string that does not quote the data dir, and the probe
  // dir's "Application Support" has a space.
  const run = mkdtempSync(join(realpathSync(tmpdir()), "m52-row15-"));
  const stack = await startStack({ run, port, nodeBin: join(ROOT, "target/debug/alethio-node") }).catch((e) => (rmSync(run, { recursive: true, force: true }), Promise.reject(e)));
  let violations = [];
  try {
    const api = { stack, cookie: await claimDevice(stack) };
    const s = await scriptedSession(api, { harness: "pi", script: "echo row15" });
    if (!s.session) return { outcome: `fails session_refused status=${s.created.status}`, ...detail };
    const ended = await untilSessionEnds(api, s.session, 180_000);
    const upstream = [...stack.openai.requests, ...stack.anthropic.requests].filter((q) => q.prefix === "/deepseek" || q.path?.startsWith("/deepseek/")).length;
    const completed = ["idle", "done"].includes(ended.state) && upstream > 0;
    return { outcome: completed ? "works" : `fails state=${ended.state} upstream_calls=${upstream}`, ...detail, harness: "pi", model: "deepseek-flash", state: ended.state, upstream_calls: upstream };
  } finally {
    violations = await stack.stop();
    stack.canaries.remove();
    rmSync(run, { recursive: true, force: true });
    say(`row=15 outbound_non_loopback=${violations.length}`);
  }
}

/** The live rows, in §5's order. Runs only after plan() accepted the consent token. */
async function live(ctx, record) {
  const L = await import("./m52-live-openai.mjs");
  const client = L.createLiveClient({});
  say("live stop every Alethio session before this run: the recording proxy answers any local caller that knows its prefix");
  let revokedAll = "no";
  try {
    const { value, revocations } = await L.withGrants(client, async () => {
      const out = {};
      const l1 = await L.rowL1(client, { retryOn1455: true });
      record("L1", { outcome: l1.sign_in === "ok" ? `ephemeral_port=${l1.ephemeral_port} first_callback_port=${l1.first_callback_port} id_token_alg=${l1.id_token_alg} azp=${l1.id_token_azp}` : `stop sign_in ${l1.sign_in}`, ...strip(l1) });
      if (l1.sign_in !== "ok" || !l1.grant) return out;
      const g1 = l1.grant;
      const l2 = await L.rowL2(client, g1);
      record("L2", { outcome: l2.listed_count > 0 ? `listed=${l2.listed_count}` : "stop no_listed_model", ...l2 });
      if (!(l2.listed_count > 0)) return out;
      const slugs = (l2.models ?? []).map((m) => m.slug);
      const r19 = existsSync(join(ROOT, ".probe/m52/results/row-19.json")) ? JSON.parse(readFileSync(join(ROOT, ".probe/m52/results/row-19.json"), "utf8")) : null;
      const unlisted = r19 ? Object.entries(r19.data.helper_models).flatMap(([h, ms]) => ms.filter((m) => !slugs.includes(m)).map((m) => `${h}:${m}`)) : ["row_19_missing"];
      record("19-live", { outcome: unlisted.length ? `stop helper_model_unlisted ${unlisted.join(",")}` : "helpers_listed", unlisted });
      const r9 = existsSync(join(ROOT, ".probe/m52/results/row-9.json")) ? JSON.parse(readFileSync(join(ROOT, ".probe/m52/results/row-9.json"), "utf8")) : null;
      const need = r9 && r19 ? Math.max(...HARNESSES.map((h) => (r9.per[h]?.tool_and_second_turn_calls ?? 99) + (r19.per[h]?.helper_calls ?? 0))) : 99;
      if (need > 4) {
        say(`spend_cap_too_low per_harness=${need}`);
        return out;
      }
      const model = slugs[0];
      const proxy = await L.startRecordingProxy(client, g1);
      try {
        let retries = 0;
        for (const h of HARNESSES) {
          let shapeTries = 0;
          let overrides = {};
          for (;;) {
            proxy.setOverrides(overrides);
            const before = proxy.records.length;
            const dir = join(ctx.base, `L3-${h}-${retries}-${shapeTries}`);
            mkdirSync(dir, { recursive: true });
            await runSession(h, { dir, model, baseUrl: `${proxy.url}/v1`, turns: ["Run `echo alethio-probe` with your shell tool, then reply done.", "Reply with the single word ok."], turnTimeoutMs: 180_000 });
            const bad = proxy.records.slice(before).find((r) => r.route === "responses" && r.status >= 400 && r.status !== 429);
            if (!bad || proxy.spend().spend_cap_reached) break;
            const param = bad.error_param ?? "";
            if (/^tools/.test(param) && shapeTries < 2) {
              overrides = { ...overrides, toolShape: shapeTries === 0 ? "namespace" : "additional_tools" };
              shapeTries++;
            } else if (retries < 3 && param) {
              overrides = L.DRAFT_RULES.strip.includes(param) ? { ...overrides, restore: param } : { ...overrides, remove: { field: param } };
              retries++;
            } else break;
          }
        }
        const l3 = L.l3Outcomes(proxy.records);
        record("L3", { outcome: proxy.spend().spend_cap_reached ? "stop spend_cap_reached" : `top_level_function_tools=${l3.top_level_function_tools} web_search=${l3.web_search} reasoning_replay=${l3.reasoning_replay}`, ...l3, spend: proxy.spend() });
        say("live ask the user whether ChatGPT's Usage page shows these calls under Alethio on this host (L3 attribution)");
      } finally {
        await proxy.close();
      }
      const l4 = await L.rowL4(client, g1, { model });
      record("L4", { outcome: l4.outcome, ...l4 });
      const l5 = await L.rowL5Refresh(client, g1);
      record("L5-refresh", { outcome: l5.ok ? `rotation=${l5.rotation}` : `stop refresh ${l5.outcome}`, ...l5 });
      const l6 = await L.rowL6(client, g1);
      record("L6", { outcome: `first_grant=${l6.first_grant} same_host_reregistration=${l6.same_host_reregistration} sub_across_clients=${l6.sub_across_clients}`, ...l6 });
      say("live ask the user how many Alethio entries ChatGPT's Usage page shows, and whether their limits are separate (L6)");
      const l5r = await L.rowL5Replay(client, g1);
      record("L5-replay", { outcome: `replay=${l5r.replay} new_token=${l5r.new_token}`, ...l5r });
      return out;
    });
    revokedAll = revocations.every((r) => r.revoked === "yes") ? "yes" : "no";
    return value;
  } catch (e) {
    revokedAll = (e.revocations ?? []).every((r) => r.revoked === "yes") ? "yes" : "no";
    say(`live error ${String(e.code ?? e.message).slice(0, 120)}`);
  } finally {
    say(`live_grant_revoked=${revokedAll}`);
    if (revokedAll !== "yes") say("live a grant may be unrevoked: open ChatGPT Settings, Usage, and remove the Alethio entry this run made");
  }
}

/** Drops grant handles from a row result before it is written. */
const strip = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== "grant"));

if (import.meta.url === `file://${process.argv[1]}`) await main();
