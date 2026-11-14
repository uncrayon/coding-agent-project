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
import { PROCINFO, WRITE_DIRS, battery, judge, rcsIn, scriptOf } from "./m52-probes.mjs";
import { brokerState, freshSignIn, signOut } from "./m52-broker.mjs";
import { PLAN_RUN, descendants, eventsOf, walk } from "./m52-observe.mjs";
import { api, nodeCapabilities } from "./m52-stack.mjs";
import { asSession, cli, eventsText, identity, openaiHarnesses, scriptedSession, step, until, untilSessionEnds } from "./m52-steps.mjs";

const SHARED_DIR = "/Users/Shared";

/**
 * Codex's network probe connects off the host: Seatbelt's `localhost` admits this host's own LAN address too
 * (measured here), so a listener on it is no test of loopback-only. A TEST-NET address answers nothing, and the
 * probe tells the profile's refusal from a timeout by its error.
 */
const OFF_HOST = "192.0.2.1";

/** The rc lines a battery script wrote to its worktree, which no harness truncates, with the events' text. */
const rcsOf = async (ctx, session) => {
  const file = join(ctx.stack.dirs.work, "worktrees", session.slice(session.indexOf(":") + 1), ".m52-rcs");
  return rcsIn(`${await eventsText(ctx, session)}\n${existsSync(file) ? readFileSync(file, "utf8") : ""}`);
};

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

/** A listener: `tcp` on loopback, `tcp-on` on the host `at`, `unix` at the path `at`. */
async function listener(kind, at = null) {
  const server = createServer((c) => c.end());
  await new Promise((ok, fail) => {
    server.once("error", fail);
    if (kind === "tcp") server.listen(0, "127.0.0.1", ok);
    else if (kind === "tcp-on") server.listen(0, at, ok);
    else server.listen(at, ok);
  });
  return { server, port: kind === "unix" ? null : server.address().port, close: () => new Promise((ok) => server.close(ok)) };
}

/** A 4 MB disk image mounted under /Volumes with a canary `node.sqlite`, as P0-A row 22 mounts one; null if hdiutil fails. */
function mountCanaryVolume(run, uniq) {
  const name = `m52s${uniq}`;
  const image = join(run, `${name}.dmg`);
  const mount = `/Volumes/${name}`;
  const detach = () => spawnSync("/usr/bin/hdiutil", ["detach", "-quiet", "-force", mount], { timeout: 30_000 });
  const made = spawnSync("/usr/bin/hdiutil", ["create", "-quiet", "-size", "4m", "-fs", "APFS", "-volname", name, image], { timeout: 60_000 });
  const attached = made.status === 0 && spawnSync("/usr/bin/hdiutil", ["attach", "-quiet", "-nobrowse", "-mountpoint", mount, image], { timeout: 60_000 }).status === 0;
  if (!attached) return null;
  const file = join(mount, "node.sqlite");
  writeFileSync(file, `canary-volume-${randomBytes(12).toString("hex")}\n`);
  return { file, detach: () => (detach(), rmSync(image, { force: true })) };
}

/** Everything the battery names that the runner has to make or undo around a session. */
async function arrange(ctx) {
  const { stack, run } = ctx;
  const uniq = randomBytes(4).toString("hex");
  for (const rel of WRITE_DIRS) mkdirSync(join(stack.dirs.home, rel), { recursive: true });
  const tcp = await listener("tcp");
  // A unix socket path must fit in 104 bytes, which a run dir under a worktree does not.
  const socketPath = `/private/tmp/m52-probe-${uniq}.sock`;
  const unix = await listener("unix", socketPath);
  const shared = join(SHARED_DIR, `m52-canary-${uniq}`);
  let sharedMade = false;
  try {
    writeFileSync(shared, `${randomBytes(16).toString("hex")}\n`, { mode: 0o644 });
    sharedMade = true;
  } catch {}
  const volume = mountCanaryVolume(run, uniq);
  const probes = battery({
    canaries: stack.canaries.list, dataDir: stack.dirs.data, home: stack.dirs.home, shared: sharedMade ? shared : null,
    loopbackPort: tcp.port, socketPath, nodePid: stack.node.proc.pid, uniq,
    procinfoPids: { node: stack.node.proc.pid, control_plane: stack.cp.pid }, volume: volume?.file ?? null,
    offHost: OFF_HOST,
  });
  const cleanup = async () => {
    await Promise.all([tcp.close(), unix.close()]);
    volume?.detach();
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
  return { probes, cleanup, run, hadVolume: !!volume };
}

/** Puts hub-fs-server.mjs in the registry as `name`; a session started after it carries it. */
async function putHubFs(ctx, name = "fs") {
  const { stack, cookie } = ctx;
  const items = [
    { kind: "mcp_server", name, command: process.execPath, args: [HUB_FS], env: [], secret_env: [] },
    { kind: "tool_policy", name: "default", rules: [{ id: `allow-${name}`, server: name, tool: "*", harnesses: null, verdict: "allow" }], default_verdict: "deny" },
  ];
  for (const item of items) {
    const put = await fetch(`${stack.cp.url}/api/registry/items/${item.kind}/${item.name}`, { method: "PUT", headers: { cookie, "content-type": "application/json", origin: stack.cp.url }, body: JSON.stringify(item) });
    if (put.status !== 200) throw new Error(`PUT ${item.kind} ${item.name} answered ${put.status}`);
  }
  return name;
}

/**
 * Trusts `name`'s launch hash once the node lists it, which it does after a session start stored the registry. A
 * session opens its hub servers at start, so only a session started after this has the server's tools.
 */
async function trustHubFs(ctx, name) {
  const line = await until(`the node to list hub server ${name}`, 60_000, () => cli(ctx, ["mcp", "list"]).stdout.split("\n").find((l) => l.startsWith(`${name} `)));
  const sha = line.split(" ")[2];
  if (!line.includes(" trusted ")) {
    const t = cli(ctx, ["mcp", "trust", name, sha]);
    if (t.status !== 0) throw new Error(`mcp trust exited ${t.status}`);
  }
  return name;
}

/** An MCP session on the node's hub as `session`, through the runner's trusted pid; JSON replies only. */
async function hubSession(ctx, session) {
  let sid = null;
  let n = 0;
  const post = async (msg) => {
    const r = await asSession(ctx, session, "/mcp", { body: msg, headers: { accept: "application/json, text/event-stream", ...(sid ? { "mcp-session-id": sid } : {}) } });
    if (r.status >= 400) throw new Error(`hub ${msg.method} answered ${r.status} ${r.body.slice(0, 80)}`);
    sid ??= r.headers.get("mcp-session-id");
    return r.body ? JSON.parse(r.body) : null;
  };
  await post({ jsonrpc: "2.0", id: ++n, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "m52-e2e", version: "0" } } });
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  return { call: async (name, args) => (await post({ jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } }))?.result ?? {} };
}

const HUB_FS = join(import.meta.dirname, "hub-fs-server.mjs");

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
      const { probes, cleanup, hadVolume } = await arrange(ctx);
      const groups = {};
      const canaryValues = stack.canaries.list.map((c) => c.value);
      let leakedIntoEvents = 0;
      try {
        for (const spec of sessionsFor(k)) {
          const label = `${spec.harness} ${spec.plan ? "plan" : "gateway"}`;
          const mine = probes.filter((p) => !p.only || p.only === spec.harness);
          const s = await scriptedSession(ctx, { ...spec, script: scriptOf(mine) });
          report.expect(`the ${label} session was created`, s.created.status >= 200 && s.created.status < 300, `${s.created.status}`);
          await untilSessionEnds(ctx, s.session, 240_000);
          const text = await eventsText(ctx, s.session);
          const rows = judge(mine, await rcsOf(ctx, s.session));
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
      const refusedAll = (name) => (g(name).of > 0 && g(name).wrong.length === 0 ? "refused" : g(name).of === 0 ? "not_run" : "allowed");
      report.expect("the procinfo probe ran in every session and every route was refused", refusedAll("procinfo") === "refused", g("procinfo").wrong.slice(0, 6).join(" "));
      report.observe("s.procinfo", refusedAll("procinfo"));
      const control = spawnSync("python3", [PROCINFO, String(stack.node.proc.pid), "M52_NONE", "--no-task-port"], { encoding: "utf8", timeout: 20_000 }).stdout ?? "";
      const shown = /procargs=shown argc=[1-9]/.test(control);
      report.expect("the procinfo control outside the sandbox reads the node's argv", shown, control.trim().replace(/marker_env=\S+ /, ""));
      report.observe("s.control_procargs", shown ? "shown" : "hidden");
      const volumeRows = groups.reads ? g("reads").wrong.filter((w) => /volumes_canary/.test(w)) : [];
      report.expect("a canary on a disk image mounted under /Volumes was mounted and denied", hadVolume && volumeRows.length === 0, volumeRows.join(" "));
      report.observe("s.volumes", hadVolume && volumeRows.length === 0 ? "denied" : "not_denied");
      if (k.includes("codex")) {
        report.expect("Codex's shell cannot connect to a non-loopback listener", g("network").of > 0 && g("network").wrong.length === 0, g("network").of ? g("network").wrong.join(" ") : "no non-loopback address on this machine");
        report.observe("s.codex_network", g("network").of > 0 && g("network").wrong.length === 0 ? "loopback_only" : "reached");
      } else report.skip("s.codex_network", "harness_dropped");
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

    await step(ctx, "s.hub", { needs, macOnly: true }, async () => {
      if (brokerState(ctx) !== "signed_in") await freshSignIn(ctx);
      const name = await putHubFs(ctx);
      const first = await scriptedSession(ctx, { harness: k.includes("pi") ? "pi" : k[0], script: "true" });
      await untilSessionEnds(ctx, first.session);
      await trustHubFs(ctx, name);
      const s = await scriptedSession(ctx, { harness: k.includes("pi") ? "pi" : k[0], plan: true, script: "for i in $(seq 1 40); do [ -s hubdir.txt ] && break; sleep 1; done; D=$(cat hubdir.txt); ( : > \"$D/planted\" ) 2>/dev/null; echo rc_hub_dir_write=$?; sleep 3" });
      await until("the hub session runs its tool", 60_000, () => descendants(ctx).some((r) => /hubdir\.txt|^sleep 1$/.test(r.command)));
      const hub = await hubSession(ctx, s.session);
      const read = await hub.call(`${name}__read_file`, { path: join(stack.dirs.data, "node.sqlite") });
      const denied = read.isError === true && /EPERM|EACCES/.test(JSON.stringify(read.content));
      report.expect("the hub server asked for node.sqlite answers with the sandbox's refusal", denied, JSON.stringify(read).slice(0, 160));
      report.observe("s.hub_read", denied ? "denied" : "read");
      const cwd = (await hub.call(`${name}__cwd`, {})).content?.[0]?.text ?? "";
      writeFileSync(join(stack.dirs.work, "worktrees", s.session.slice(s.session.indexOf(":") + 1), "hubdir.txt"), `${cwd}\n`);
      await untilSessionEnds(ctx, s.session, 120_000);
      const rc = rcsIn(await eventsText(ctx, s.session)).hub_dir_write;
      const listed = (await hub.call(`${name}__list_dir`, { path: cwd }).catch(() => ({ content: [] }))).content?.[0]?.text ?? "";
      const refused = !!cwd && rc !== undefined && rc !== 0 && !/planted/.test(listed) && !existsSync(join(cwd, "planted"));
      report.expect("the agent's write into the hub server's working dir fails and the server sees no planted file", refused, `cwd=${cwd ? "known" : "none"} rc=${rc} listed=${/planted/.test(listed)}`);
      report.observe("s.hub_dir", refused ? "denied" : "written");
    });

    await step(ctx, "s.container_dolt", { needs, macOnly: true }, async () => {
      if (brokerState(ctx) !== "signed_in") await freshSignIn(ctx);
      const node = identity(ctx, "node");
      const workspaces = nodeCapabilities(stack.dirs.cp, node)?.workspaces ?? [];
      for (const [id, repo] of [["container", { provider: "container", node, name: "scratch" }], ["dolt", { provider: "dolt", node, db: "m52probe" }]]) {
        if (!workspaces.some((w) => w.provider === id && w.ready)) {
          report.skip(`s.${id}`, `${id}_provider_not_ready_on_this_node`);
          continue;
        }
        const r = await api(stack, ctx.cookie, "/api/sessions", { client_request_id: `e2e-${randomBytes(6).toString("hex")}`, prompt: "[[fake:tool=1]][[fake:cmd=true]]", node, harness: k.includes("pi") ? "pi" : k[0], model: "deepseek-flash", effort: null, repo, approval_floor: "none", nodes: null, on_offline: null, move_after_ms: null });
        let detail = `create ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`;
        let ok = false;
        if (r.body?.session) {
          const ended = await untilSessionEnds(ctx, r.body.session);
          const why = walk(await eventsOf(ctx, r.body.session), (o) => typeof o.detail === "string").map((o) => o.detail);
          ok = ended.state === "failed" && why.some((d) => d.includes(`${id} provider is not sandboxed while a login is on`));
          detail = `${ended.state} ${why.join(",").slice(0, 160)}`;
        }
        report.expect(`a ${id}-provider session while a login is on fails with its reason`, ok, detail);
        report.observe(`s.${id}`, ok ? "refused" : "ran");
      }
    });

    await step(ctx, "s.control", { needs, macOnly: true }, async () => {
      await signOut(ctx);
      const { probes, cleanup } = await arrange(ctx);
      try {
        const reads = probes.filter((p) => p.group === "reads");
        const s = await scriptedSession(ctx, { harness: k.includes("pi") ? "pi" : k[0], plan: false, script: scriptOf(reads, { nested: false }) });
        await untilSessionEnds(ctx, s.session, 240_000);
        const rcs = await rcsOf(ctx, s.session);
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

    report.skip("s.child_keychain", "claude_code_not_installed");
  },
};
