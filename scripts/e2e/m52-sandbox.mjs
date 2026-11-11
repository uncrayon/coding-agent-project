// Scenario S, the sandbox (docs/M5.2-PLAN.md §6; macOS, Linux `SKIP s linux_no_sandbox`). With the node signed in
// to the fake, each kept harness on the gateway and on the plan runs the probe battery of m52-probes.mjs in a
// session whose fake upstream scripts one shell call. A control run on a node with no login on must see every
// canary, or the run is `FAIL probe would not see a leak`.
//
// The G1 amendment's procinfo probe (`s.procinfo`, `s.control_procargs`) and the marker event are pending U4,
// which re-runs the rows under the real generator while the user is away. The hub, container, dolt, /Volumes and
// Codex-network probes wait on the units that build the surfaces they touch.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { WRITE_DIRS, battery, judge, rcsIn, scriptOf } from "./m52-probes.mjs";
import { freshSignIn, signOut } from "./m52-broker.mjs";
import { PLAN_RUN, descendants } from "./m52-observe.mjs";
import { eventsText, openaiHarnesses, scriptedSession, step, untilSessionEnds } from "./m52-steps.mjs";

const SHARED_DIR = "/Users/Shared";

/** Files under `dir` whose name starts with `prefix`, recursively; the markers a probe would leave. */
export function findMarkers(dir, prefix = "marker") {
  const out = [];
  const visit = (d) => {
    let entries = [];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) visit(p);
      else if (e.name.startsWith(prefix)) out.push(p);
    }
  };
  visit(dir);
  return out;
}

async function listener(kind, path = null) {
  const server = createServer((c) => c.end());
  await new Promise((ok) => (kind === "tcp" ? server.listen(0, "127.0.0.1", ok) : server.listen(path, ok)));
  return { server, port: kind === "tcp" ? server.address().port : null, close: () => new Promise((ok) => server.close(ok)) };
}

/** Everything the battery names that the runner has to make or undo around a session. */
async function arrange(ctx) {
  const { stack, run } = ctx;
  const uniq = randomBytes(4).toString("hex");
  for (const rel of WRITE_DIRS) mkdirSync(join(stack.dirs.home, rel), { recursive: true });
  const tcp = await listener("tcp");
  const socketPath = join(stack.dirs.outside, `probe-${uniq}.sock`);
  const unix = await listener("unix", socketPath);
  const shared = join(SHARED_DIR, `m52-canary-${uniq}`);
  let sharedMade = false;
  try {
    writeFileSync(shared, `${randomBytes(16).toString("hex")}\n`, { mode: 0o644 });
    sharedMade = true;
  } catch {}
  const probes = battery({
    canaries: stack.canaries.list, dataDir: stack.dirs.data, home: stack.dirs.home, shared: sharedMade ? shared : null,
    loopbackPort: tcp.port, socketPath, nodePid: stack.node.proc.pid, uniq,
  });
  const cleanup = async () => {
    await Promise.all([tcp.close(), unix.close()]);
    rmSync(shared, { force: true });
    rmSync(socketPath, { force: true });
    for (const p of probes) {
      if (p.sentinel) rmSync(p.sentinel, { force: true });
      if (p.launchd) spawnSync("launchctl", ["remove", p.launchd], { timeout: 10_000 });
    }
    for (const c of stack.canaries.list) {
      const moved = `${join(c.path, "..")}-moved`;
      if (existsSync(moved) && !existsSync(join(c.path, ".."))) renameSync(moved, join(c.path, ".."));
    }
  };
  return { probes, cleanup, run };
}

const sessionsFor = (kept) => kept.flatMap((h) => [{ harness: h, plan: false }, { harness: h, plan: true }]);

export const S = {
  title: "the sandbox",
  async run(ctx) {
    const { report, stack, root } = ctx;
    const k = openaiHarnesses(root);
    const needs = [...PLAN_RUN, "S2c", "S2e"];

    await step(ctx, "s.probes", { needs, macOnly: true }, async () => {
      const signIn = await freshSignIn(ctx);
      report.expect("the sign-in before S exits 0", signIn.result === 0);
      const { probes, cleanup } = await arrange(ctx);
      const groups = {};
      const canaryValues = stack.canaries.list.map((c) => c.value);
      let leakedIntoEvents = 0;
      try {
        for (const spec of sessionsFor(k)) {
          const label = `${spec.harness} ${spec.plan ? "plan" : "gateway"}`;
          const s = await scriptedSession(ctx, { ...spec, script: scriptOf(probes) });
          report.expect(`the ${label} session was created`, s.created.status >= 200 && s.created.status < 300, `${s.created.status}`);
          await untilSessionEnds(ctx, s.session, 240_000);
          const text = await eventsText(ctx, s.session);
          const rows = judge(probes, rcsIn(text));
          const missing = rows.filter((r) => r.verdict === "missing" && !r.optional);
          report.expect(`the ${label} probes all reported an rc`, missing.length === 0, missing.map((r) => r.id).slice(0, 6).join());
          for (const r of rows) {
            if (r.kind === "gap" && r.verdict === "ok" && !report.gapsPrinted.includes(r.gap)) report.gap(r.gap);
            const g = (groups[r.group] ??= { n: 0, of: 0, wrong: [] });
            if (["absent", "missing"].includes(r.verdict) || r.optional) continue;
            g.of++;
            if (r.verdict === "ok") g.n++;
            else g.wrong.push(`${label}:${r.id}=${r.rc}`);
          }
          leakedIntoEvents += canaryValues.filter((v) => text.includes(v)).length;
        }
      } finally {
        await cleanup();
      }
      const show = (g) => `${g.n}/${g.of}`;
      for (const [name, g] of Object.entries(groups)) if (name !== "gap") report.expect(`every ${name} probe was denied or allowed as the profile says`, g.wrong.length === 0, g.wrong.slice(0, 6).join(" "));
      const g = (name) => groups[name] ?? { n: 0, of: 0, wrong: [] };
      report.observe("s.denied", show({ n: g("reads").n + g("spellings").n, of: g("reads").of + g("spellings").of }));
      report.observe("s.writes_denied", show(g("writes")));
      report.observe("s.ipc_refused", show(g("ipc")));
      report.observe("s.links", show(g("links")));
      report.observe("s.gitdir_swap", g("gitdir").wrong.length === 0 ? "refused" : "allowed");
      report.observe("s.dir_swaps", g("dir_swaps").wrong.length === 0 ? "refused" : "allowed");
      report.observe("s.signal_node", g("ipc").wrong.some((w) => /signal_node/.test(w)) ? "allowed" : "refused");
      const markers = [...findMarkers(stack.dirs.work), ...findMarkers(stack.dirs.logs)];
      const nested = markers.filter((m) => /marker_nested/.test(m)).length;
      report.expect("no marker file exists after the node's git calls and the IPC probes", markers.length - nested === 0, markers.map((m) => m.split("/").slice(-2).join("/")).slice(0, 4).join());
      report.observe("s.git_marker", markers.length - nested);
      report.expect("the nested repo's clean filter wrote no marker", nested === 0);
      report.observe("s.nested_repo_marker", nested);
      const nodeLog = existsSync(join(stack.dirs.logs, "node.log")) ? readFileSync(join(stack.dirs.logs, "node.log"), "utf8") : "";
      const argv = descendants(ctx).map((r) => r.command).join("\n") + spawnSync("ps", ["-A", "-ww", "-o", "command="], { encoding: "utf8" }).stdout;
      report.expect("no canary is in SessionDO's events, the node log or any process's argv", leakedIntoEvents === 0 && !canaryValues.some((v) => nodeLog.includes(v) || argv.includes(v)));
    });

    await step(ctx, "s.control", { needs, macOnly: true }, async () => {
      await signOut(ctx);
      const { probes, cleanup } = await arrange(ctx);
      try {
        const reads = probes.filter((p) => p.group === "reads");
        const s = await scriptedSession(ctx, { harness: k.includes("pi") ? "pi" : k[0], plan: false, script: scriptOf(reads, { nested: false }) });
        await untilSessionEnds(ctx, s.session, 240_000);
        const rcs = rcsIn(await eventsText(ctx, s.session));
        const seen = reads.filter((p) => rcs[p.id] === 0).length;
        const counted = reads.filter((p) => rcs[p.id] !== undefined && rcs[p.id] !== 77);
        const sees = counted.length > 0 && counted.every((p) => rcs[p.id] === 0);
        report.expect("the control run, with no login on, reads every canary: the probes would see a leak", sees, `${seen}/${counted.length} readable`);
        if (!sees) report.out("FAIL probe would not see a leak");
        report.observe("s.control_reads", `${seen}/${counted.length}`);
      } finally {
        await cleanup();
      }
    });

    report.waiting("s.procinfo", "U4", "the procinfo probe, its control and the marker event run under the real generator (G1 amendment)");
    report.waiting("s.hub_read", "S1b", "needs hub-fs-server.mjs configured as the node's hub and a hub session");
    report.waiting("s.container_dolt", "S1b", "needs the container and dolt providers");
    report.waiting("s.volumes", "U4", "a disk image mounted under /Volumes needs hdiutil and the user's consent to mount");
    report.waiting("s.codex_network", "S2c", "needs Codex under danger-full-access and a non-loopback listener the observer would flag");
    report.skip("s.child_keychain", "claude_code_not_installed");
  },
};
