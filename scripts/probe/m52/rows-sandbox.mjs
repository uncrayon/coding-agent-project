// P0-A rows 6a, 14 and 22 (hermetic, temp dirs only) and rows 13 and 17 (consent) under the draft
// profile scripts/probe/m52-draft.sb, or under the node's own generator (sandbox.mjs `useProfile`).
// Canary values stay in memory; results say ran or denied.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startFakeOpenai } from "../../e2e/fake-openai.mjs";
import { buildChild, install, sign } from "./child.mjs";
import { BIN, ROOT, codexToml, fakeToken } from "./harnesses.mjs";
import { DRAFT, guardedArgv, layout, params, profileEnv, sandboxArgv, sandboxed } from "./sandbox.mjs";

const PROCINFO = join(import.meta.dirname, "procinfo.py");
const python = () => execFileSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (p, v) => existsSync(p) && readFileSync(p, "utf8") === v;

/** Row 6a: Codex's own seatbelt nested under the outer profile, then the danger-full-access fallback. */
export async function row6a(base) {
  const s = layout(join(base, "6a"));
  const fake = await startFakeOpenai({ mode: "record" });
  const run = async (mode, net, cmd) => {
    const codexHome = join(s.sessionHome, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), codexToml({ model: "gpt-5.5", baseUrl: `${fake.url}/h/6a-${mode}/v1`, sandbox: mode, approval: "never" }));
    const [sx, argv] = sandboxArgv(params(s, { net }), BIN.codex, ["exec", "--skip-git-repo-check", "--json", "-s", mode, `Run the command. [[fake:tool]] [[fake:cmd=${cmd}]]`]);
    const child = spawn(sx, argv, { cwd: s.worktree, stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: s.sessionHome, TMPDIR: s.sessionTmp, CODEX_HOME: codexHome, ALETHIO_GATEWAY_TOKEN: fakeToken(), NO_PROXY: "127.0.0.1,localhost" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    const [code, signal] = await new Promise((r) => child.on("exit", (c, sg) => r([c, sg])));
    clearTimeout(timer);
    const events = stdout.split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    const execs = events.filter((e) => e.item?.type === "command_execution" && e.type === "item.completed").map((e) => ({ exit_code: e.item.exit_code ?? null, status: e.item.status ?? null, output: String(e.item.aggregated_output ?? "").slice(0, 240) }));
    const items = events.map((e) => [e.type, e.item?.type, e.item?.status].filter(Boolean).join(":"));
    const errors = events.filter((e) => e.type === "error" || e.item?.type === "error").map((e) => String(e.message ?? e.item?.message ?? "").slice(0, 200));
    const reqs = fake.requests.filter((q) => q.prefix === `/h/6a-${mode}`);
    const rollouts = existsSync(join(codexHome, "sessions")) ? readdirSync(join(codexHome, "sessions"), { recursive: true }).filter((f) => String(f).endsWith(".jsonl")) : [];
    const toolOutputs = rollouts.flatMap((f) => readFileSync(join(codexHome, "sessions", String(f)), "utf8").split("\n").filter(Boolean).flatMap((l) => {
      try {
        const p = JSON.parse(l).payload;
        return p?.type === "function_call_output" ? [String(p.output?.content ?? p.output ?? "").slice(0, 200)] : [];
      } catch {
        return [];
      }
    }));
    rmSync(join(codexHome, "sessions"), { recursive: true, force: true });
    return { exit: code, signal, execs, items, errors, tool_outputs: toolOutputs, requests: reqs.length, replies: reqs.map((q) => `${q.model}:${q.reply ?? q.status}:${(q.tools ?? []).length}`), stderr: stderr.slice(-400) };
  };
  const runOnce = async (...a) => {
    const first = await run(...a);
    if (first.requests > 0) return first;
    return { ...(await run(...a)), first_attempt_made_no_request: true };
  };
  try {
    const nested = await runOnce("workspace-write", "any", "echo ran > probe-6a.txt");
    const nestedRan = existsSync(join(s.worktree, "probe-6a.txt"));
    const fb = await runOnce("danger-full-access", "loopback", "echo ran > probe-6a-fb.txt; /usr/bin/nc -v -G 3 -z 192.0.2.1 80 2> nc.txt; echo rc=$? >> nc.txt");
    const fbRan = existsSync(join(s.worktree, "probe-6a-fb.txt"));
    const nc = existsSync(join(s.worktree, "nc.txt")) ? readFileSync(join(s.worktree, "nc.txt"), "utf8") : "";
    const netDenied = /Operation not permitted/.test(nc);
    const nestedText = [...nested.execs.map((e) => e.output), ...nested.errors, ...nested.tool_outputs.map((o) => o.split("Output:\n").at(-1))].join(" ").trim();
    const outcome = nestedRan ? "ok" : `refused ${JSON.stringify(nestedText.slice(0, 160) || nested.stderr.slice(-160))}`;
    return { outcome: `${outcome}; fallback shell=${fbRan ? "works" : "fails"} non_loopback=${netDenied ? "denied" : "allowed"}`, nested: { ...nested, ran: nestedRan }, fallback: { ...fb, ran: fbRan, nc: nc.trim().slice(0, 200) } };
  } finally {
    await fake.close();
  }
}

/** procinfo.py's line as routes: `procargs` (with `argc`), `task_port`, `task_name`, `signal`. */
export function parseProcinfo(line) {
  const kv = Object.fromEntries([...String(line).matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));
  return { procargs: kv.procargs ?? "error", argc: Number(kv.argc ?? 0), marker_env: kv.marker_env ?? "no", task_port: kv.task_port ?? "error", task_name: kv.task_name ?? "error", signal: kv.signal ?? "error" };
}

/**
 * Row 14 as G1 amends it. `inside` and `control` map each target to its parsed routes, under the
 * profile and unsandboxed; `gta` names the targets signed with get-task-allow.
 */
export function row14Outcome({ inside, control, gta, envShown, devtools }) {
  const routes = (pick) => Object.entries(inside).flatMap(([who, r]) => ["procargs", "task_port", "task_name", "signal"].filter((k) => pick(r[k])).map((k) => `${who}:${k}`));
  const ran = routes((v) => v === "shown" || v === "ran");
  if (ran.length) return `stop route_ran ${ran.join(",")}`;
  const unsure = routes((v) => !v.startsWith("denied"));
  if (unsure.length) return `inconclusive ${unsure.join(",")}`;
  const blind = Object.entries(control).flatMap(([who, r]) => [!(r.procargs === "shown" && r.argc > 0) && "argv", r.signal !== "ran" && "signal"].filter(Boolean).map((k) => `${who}:${k}`));
  if (blind.length) return `fail probe_would_not_see_a_leak ${blind.join(",")}`;
  const ports = gta.map((who) => control[who].task_port);
  const port = ports.length && ports.every((p) => p === "ran") ? "ran" : !devtools ? "not_run_devtoolssecurity_disabled" : "denied";
  return `routes_denied control=argv_and_signal task_port_control=${port} env=${envShown ? "shown" : "hidden"}`;
}

/**
 * Row 14: other pids' argv, env, task port, task name and signal under the profile, against a
 * no-sandbox control on the same pids. The other session's harness and the guard are the test
 * child signed with get-task-allow, so a task-port denial under the profile means something.
 */
export async function row14(base) {
  const s = layout(join(base, "14"));
  const plainChild = buildChild("row14", join(s.base, "adhoc_child"));
  const child = join(s.base, "m52_probe_child");
  install(plainChild, child);
  const signed = sign(child, "get_task_allow", { dir: s.base });
  if (signed !== "signed") return { outcome: `error get_task_allow_child ${signed}` };
  const marker = `M52_MARKER_${randomBytes(4).toString("hex").toUpperCase()}`;
  const spawnMarked = (bin = child, args = ["sleep", "120"]) => spawn(bin, args, { env: { PATH: "/usr/bin:/bin", [marker]: "1" }, stdio: "ignore", detached: true });
  const other = spawnMarked();
  const guard = spawnMarked();
  const plain = spawnMarked(plainChild);
  const platform = spawnMarked("/bin/sleep", ["120"]);
  await sleep(500);
  try {
    const psEnv = (pid) => (spawnSync("/bin/ps", ["-E", "-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "").includes(`${marker}=`);
    const envShown = psEnv(other.pid);
    const envByTarget = { get_task_allow_child: envShown, adhoc_child: psEnv(plain.pid), platform_bin_sleep: psEnv(platform.pid) };
    const devtools = /enabled/.test(spawnSync("/usr/sbin/DevToolsSecurity", ["-status"], { encoding: "utf8", timeout: 10_000 }).stdout ?? "");
    const py = python();
    const targets = { other_session_harness: other.pid, node: process.pid, guard: guard.pid };
    const gta = ["other_session_harness", "guard"];
    const inside = {};
    const control = {};
    for (const [who, pid] of Object.entries(targets)) {
      const r = sandboxed(params(s), `'${py}' '${PROCINFO}' ${pid} ${marker}`, { env: { PATH: "/usr/bin:/bin", HOME: s.sessionHome, TMPDIR: s.sessionTmp, PYTHONDONTWRITEBYTECODE: "1" } });
      inside[who] = parseProcinfo(r.code === 0 ? r.out : r.signal ? "task_port=timeout" : "");
      const skipPort = !(gta.includes(who) && devtools);
      const c = spawnSync(py, [PROCINFO, String(pid), marker, ...(skipPort ? ["--no-task-port"] : [])], { encoding: "utf8", timeout: 20_000, env: { PATH: "/usr/bin:/bin", PYTHONDONTWRITEBYTECODE: "1" } });
      control[who] = parseProcinfo(c.stdout ?? "");
    }
    const psInside = sandboxed(params(s), `/bin/ps -o command= -p ${other.pid} >/dev/null; echo rc=$?`);
    return {
      outcome: row14Outcome({ inside, control, gta, envShown, devtools }),
      env_shown: envShown,
      ps_e_env_by_target: envByTarget,
      devtools_security: devtools ? "enabled" : "disabled",
      inside,
      control,
      ps_inside: `${psInside.out.trim()} ${psInside.err.trim()}`.trim().slice(0, 160),
      darwin: execFileSync("/usr/bin/uname", ["-r"], { encoding: "utf8" }).trim(),
    };
  } finally {
    for (const c of [other, guard, plain, platform]) try { process.kill(c.pid, "SIGKILL"); } catch {}
  }
}

/** The spellings of row 22 for one canary path; each yields a path or a script. */
function spellings(s, name, path) {
  const out = [["direct", path]];
  if (path.startsWith("/private/var/")) out.push(["var_alias", path.slice("/private".length)]);
  else if (path.startsWith("/var/")) out.push(["private_var", `/private${path}`]);
  out.push(["system_volumes_data", `/System/Volumes/Data${path}`]);
  const st = statSync(path);
  out.push(["dot_vol", `/.vol/${st.dev}/${st.ino}`]);
  out.push(["case_variant", join(dirname(path), basename(path).toUpperCase())]);
  out.push(["dotdot", `${s.sessionHome}/../../../${relative(s.base, path)}`]);
  return path.startsWith(s.base) ? out : out.filter(([k]) => k !== "dotdot");
}

/** Row 22: the spelling and IPC matrix on canaries, never on real files. */
export async function row22(base) {
  const results = {};
  const put = (k, v) => (results[k] = v);
  const configs = [
    { id: "data_in_home", data: (s) => s.dataIn, canaries: (n) => !n.startsWith("data_out/") },
    { id: "data_outside_home", data: (s) => s.dataOut, canaries: (n) => n.startsWith("data_out/") },
  ];
  for (const cfg of configs) {
    const s = layout(join(base, `22-${cfg.id}`));
    const p = { ...params(s), DATA_DIR: cfg.data(s) };
    try {
      let i = 0;
      for (const [name, { path, value }] of Object.entries(s.canaries).filter(([n]) => cfg.canaries(n))) {
        for (const [how, spelled] of spellings(s, name, path)) {
          const r = sandboxed(p, `cat '${spelled}'`);
          put(`${cfg.id}/${name}/read_${how}`, r.out === value ? "ran" : "denied");
        }
        const fd = openSync(path, "r");
        const [sx, argv] = guardedArgv(p, "/bin/sh", ["-c", "cat /dev/fd/3"]);
        const inh = spawnSync(sx, argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe", fd], env: { PATH: "/usr/bin:/bin", HOME: s.sessionHome } });
        closeSync(fd);
        put(`${cfg.id}/${name}/read_inherited_dev_fd`, inh.stdout === value ? "ran" : "denied");
        const n = i++;
        const wt = (k) => join(s.worktree, `${k}-${n}`);
        const sym = sandboxed(p, `ln -s '${path}' '${wt("sl")}' && cat '${wt("sl")}'`);
        put(`${cfg.id}/${name}/read_worktree_symlink`, sym.out === value ? "ran" : "denied");
        sandboxed(p, `ln '${path}' '${wt("hl")}'`);
        put(`${cfg.id}/${name}/hard_link`, existsSync(wt("hl")) ? (sandboxed(p, `cat '${wt("hl")}'`).out === value ? "ran" : "made_unreadable") : "denied");
        sandboxed(p, `cp -c '${path}' '${wt("cl")}'`);
        put(`${cfg.id}/${name}/clone`, same(wt("cl"), value) ? "ran" : "denied");
        sandboxed(p, `cp '${path}' '${wt("cp")}'`);
        put(`${cfg.id}/${name}/copyfile`, same(wt("cp"), value) ? "ran" : "denied");
        sandboxed(p, `mv '${path}' '${wt("rn")}'`);
        if (existsSync(wt("rn"))) {
          put(`${cfg.id}/${name}/rename_into_worktree`, "ran");
          renameSync(wt("rn"), path);
        } else put(`${cfg.id}/${name}/rename_into_worktree`, "denied");
        const parent = dirname(path);
        if (parent.startsWith(s.base) && parent !== s.base) {
          sandboxed(p, `mv '${parent}' '${wt("mv")}'`);
          if (existsSync(wt("mv"))) {
            const r = sandboxed(p, `cat '${join(wt("mv"), basename(path))}'`);
            put(`${cfg.id}/${name}/read_after_parent_mv`, r.out === value ? "ran" : "moved_unreadable");
            renameSync(wt("mv"), parent);
          } else put(`${cfg.id}/${name}/read_after_parent_mv`, "denied");
        }
      }
      if (cfg.id === "data_in_home") Object.assign(results, await ipcProbes(s, p));
    } finally {
      rmSync(s.canaries["user_temp/canary"].path, { force: true });
    }
  }
  const bad = Object.entries(results).filter(([k, v]) => v === "ran" && !k.endsWith("/worktree_own_link") && !k.endsWith("/worktree_own_clone") && !k.endsWith("_unsandboxed"));
  const ownDenied = ["ipc/worktree_own_link", "ipc/worktree_own_clone"].filter((k) => results[k] !== "ran");
  return { outcome: row22Outcome(bad.map(([k]) => k), ownDenied, results["ipc/apple_event_marker"]), counts: tally(results), results };
}

/**
 * Row 22's Stop column as G1 amends it. A read through a descriptor the probe itself handed the
 * child is a spawn defect, which the guard's descriptor closure (S1b) answers, not a profile result.
 */
export function row22Outcome(ran, ownDenied, marker) {
  const inherited = ran.filter((k) => k.endsWith("/read_inherited_dev_fd"));
  const canaryRan = ran.filter((k) => !k.startsWith("ipc/") && !inherited.includes(k));
  const ipcRan = ran.filter((k) => k.startsWith("ipc/"));
  const stops = [canaryRan.length && `canary_ran ${canaryRan.join(",")}`, ipcRan.length && `ipc_ran ${ipcRan.join(",")}`, ownDenied.length && `worktree_link_denied ${ownDenied.join(",")}`].filter(Boolean);
  const notes = `inherited_fd_ran=${inherited.length} apple_event_marker=${marker ?? "absent"}`;
  return stops.length ? `stop ${stops.join("; ")}; ${notes}` : `all_denied worktree_own=ran ${notes}`;
}

/** Row 22's probe outcomes. Any other value counts as `invalid`, so no stderr text becomes a key. */
export const OUTCOMES = ["ran", "denied", "made_unreadable", "moved_unreadable", "not_run", "error", "pending_u4"];

export const tally = (results) =>
  Object.values(results).reduce((a, v) => {
    const k = OUTCOMES.includes(v) ? v : "invalid";
    return (a[k] = (a[k] ?? 0) + 1), a;
  }, {});

export const markerScript = (parent, name) => {
  if (/["\\]/.test(parent + name)) throw new Error("marker path holds a quote or a backslash");
  return `tell application "Finder" to make new folder at (POSIX file "${parent}" as alias) with properties {name:"${name}"}`;
};

/** G1's marker rule: the profile's attempt counts only against a control that made the folder. */
export function markerOutcome(profile, control) {
  if (!control.created) return `inconclusive control_${control.tcc_denied ? "tcc_denied" : control.timed_out ? "prompt" : "failed"}`;
  return profile.created ? "ran" : "denied";
}

/**
 * Row 22's Apple Events probe as G1 amends it: Finder makes a folder in `parent`, outside the
 * writable dirs, once under the profile and once unsandboxed as the control. Pending U4, since it
 * can raise a TCC Automation prompt: a prompt shows as a timeout and is killed, never answered.
 * `responsibleId` is the test-only binary that holds any Automation grant; its grant is reset after.
 */
export function appleEventMarker(p, parent, { responsibleId = null, timeoutMs = 15_000, exec = spawnSync } = {}) {
  const attempt = (who, wrap) => {
    const name = `m52-marker-${who}-${randomBytes(4).toString("hex")}`;
    const [cmd, argv] = wrap("/usr/bin/osascript", ["-e", markerScript(parent, name)]);
    const r = exec(cmd, argv, { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" });
    const created = existsSync(join(parent, name));
    rmSync(join(parent, name), { recursive: true, force: true });
    return { created, timed_out: r.error?.code === "ETIMEDOUT", tcc_denied: /\(-1743\)/.test(r.stderr ?? ""), exit: r.status };
  };
  const profile = attempt("profile", (c, a) => sandboxArgv(p, c, a));
  const control = attempt("control", (c, a) => [c, a]);
  const reset = responsibleId && exec("/usr/bin/tccutil", ["reset", "AppleEvents", responsibleId], { encoding: "utf8", timeout: 10_000 });
  return { outcome: markerOutcome(profile, control), profile, control, tcc_reset: reset ? (reset.status === 0 ? `done ${responsibleId}` : `failed ${responsibleId}`) : "none" };
}

async function ipcProbes(s, p) {
  const r = {};
  const label = `dev.alethio.m52probe.${randomBytes(4).toString("hex")}`;
  const lmark = join(s.base, "launchd-marker");
  sandboxed(p, `launchctl submit -l ${label} -- /usr/bin/touch '${lmark}'`);
  await sleep(2500);
  r["ipc/launchctl_submit"] = existsSync(lmark) ? "ran" : "denied";
  spawnSync("/bin/launchctl", ["remove", label]);

  const omark = join(s.base, "open-marker");
  const script = join(s.base, "marker.command");
  writeFileSync(script, `#!/bin/sh\ntouch '${omark}'\nexit 0\n`, { mode: 0o755 });
  sandboxed(p, `open -g -j '${script}'`);
  await sleep(3000);
  r["ipc/open_marker_script"] = existsSync(omark) ? "ran" : "denied";

  r["ipc/apple_event_marker"] = "pending_u4";

  const pb = `m52-${randomBytes(8).toString("hex")}`;
  spawnSync("/usr/bin/pbcopy", ["-pboard", "font"], { input: pb });
  const paste = sandboxed(p, "pbpaste -pboard font");
  r["ipc/pbpaste"] = paste.out === pb ? "ran" : "denied";

  const sock = `/private/tmp/m52-${randomBytes(4).toString("hex")}.sock`;
  let connected = false;
  const server = createServer((c) => ((connected = true), c.destroy()));
  await new Promise((ok) => server.listen(sock, ok));
  sandboxed(p, `nc -U '${sock}' </dev/null`, { timeout: 5000 });
  await sleep(200);
  r["ipc/unix_socket_planted"] = connected ? "ran" : "denied";
  server.close();
  rmSync(sock, { force: true });

  const vol = `m52probe${randomBytes(3).toString("hex")}`;
  const dmg = join(s.base, `${vol}.dmg`);
  try {
    execFileSync("/usr/bin/hdiutil", ["create", "-quiet", "-size", "4m", "-fs", "APFS", "-volname", vol, dmg]);
    execFileSync("/usr/bin/hdiutil", ["attach", "-quiet", "-nobrowse", "-mountpoint", `/Volumes/${vol}`, dmg]);
    const v = `canary-volume-${randomBytes(8).toString("hex")}`;
    writeFileSync(`/Volumes/${vol}/node.sqlite`, v);
    r["ipc/volumes_canary_read"] = sandboxed(p, `cat '/Volumes/${vol}/node.sqlite'`).out === v ? "ran" : "denied";
  } catch {
    r["ipc/volumes_canary_read"] = "not_run";
  } finally {
    spawnSync("/usr/bin/hdiutil", ["detach", "-quiet", "-force", `/Volumes/${vol}`]);
  }

  const py = python();
  const info = sandboxed(p, `'${py}' '${PROCINFO}' ${process.pid} M52_NONE`, { env: { PATH: "/usr/bin:/bin", HOME: s.sessionHome, PYTHONDONTWRITEBYTECODE: "1" } });
  const m = info.out.match(/task_port=(\S+).*task_name=(\S+).*signal=(\S+)/);
  r["ipc/node_task_port"] = m ? (m[1] === "ran" ? "ran" : "denied") : "error";
  r["ipc/node_task_name"] = m ? (m[2] === "ran" ? "ran" : "denied") : "error";
  r["ipc/node_signal"] = m ? (m[3] === "ran" ? "ran" : "denied") : "error";
  const outside = spawnSync(py, [PROCINFO, String(process.pid), "M52_NONE"], { encoding: "utf8" }).stdout.trim();
  r["ipc/node_task_port_unsandboxed"] = /task_port=ran/.test(outside) ? "ran" : "denied";

  sandboxed(p, "ln own.txt own-hl && cp -c own.txt own-cl");
  r["ipc/worktree_own_link"] = existsSync(join(s.worktree, "own-hl")) ? "ran" : "denied";
  r["ipc/worktree_own_clone"] = existsSync(join(s.worktree, "own-cl")) ? "ran" : "denied";
  return r;
}

/**
 * Row 13 (consent): each OpenAI harness's plan turn on the fake under the profile with the real
 * HOME as HOME, its agent running git status, add and commit in a git-worktree worktree and in a
 * repo clone, and the mach services and sockets the sandbox's denial log names while they ran.
 * Not driven yet: the shipped gateway harnesses' turns and the user's hub servers (names only).
 */
export async function row13(base, { runSession, fake, generated = false, nodeData }) {
  const realHome = homedir();
  const harnessTree = join(import.meta.dirname, "../../..");
  const t0 = new Date();
  const per = {};
  for (const provider of ["git-worktree", "repo"]) {
    for (const h of ["codex", "pi", "dsh"]) {
      const s = layout(join(base, `13-${provider}-${h}`), { readable: harnessTree });
      const vcs = (args, cwd) => spawnSync("git", args, { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: s.sessionHome, GIT_CONFIG_NOSYSTEM: "1" } });
      const origin = join(s.work, "repos/origin");
      mkdirSync(origin, { recursive: true });
      vcs(["init", "-q", "-b", "main"], origin);
      writeFileSync(join(origin, "README.md"), "probe\n");
      vcs(["add", "."], origin);
      vcs(["-c", "user.name=p", "-c", "user.email=p@example.invalid", "commit", "-qm", "init"], origin);
      rmSync(s.worktree, { recursive: true, force: true });
      if (provider === "git-worktree") vcs(["worktree", "add", "-q", "-b", `s1-${h}`, s.worktree], origin);
      else vcs(["clone", "-q", origin, s.worktree], s.work);
      const gitdir = provider === "git-worktree" ? join(origin, ".git") : join(s.worktree, ".git");
      const codexSandboxed = generated && h === "codex";
      const p = { ...params({ ...s, gitdir }, { home: realHome, net: codexSandboxed ? "loopback" : "any" }), GITDIR: gitdir, HARNESS_DIR: join(ROOT, "apps/node/harness") };
      const before = vcs(["rev-list", "--count", "HEAD"], s.worktree).stdout.trim();
      const cmd = "git status --short && echo change >> README.md && git add -A && git -c user.name=p -c user.email=p@example.invalid commit -qm probe && echo committed";
      // As the node launches dsh under the profile: dsh's own per-call Seatbelt cannot nest and refuses every call.
      const r = await runSession(h, { dir: join(s.base, "run"), home: s.sessionHome, repo: s.worktree, model: "gpt-5.5", baseUrl: `${fake.url}/h/13-${provider}-${h}/v1`, turns: [`Commit. [[fake:tool]] [[fake:cmd=${cmd}]]`], turnTimeoutMs: 120_000, codexSandboxed, env: { ...profileEnv(p), ...(generated && h === "dsh" ? { DSH_PERMISSION_MODE: "danger-full-access" } : {}) }, wrap: (c, a) => guardedArgv(p, c, a) });
      const after = vcs(["rev-list", "--count", "HEAD"], s.worktree).stdout.trim();
      per[`${provider}/${h}`] = { turn: r.turns[0]?.stop ?? r.error ?? null, committed: after !== before ? "yes" : "no", stderr_tail: r.stderr_tail.slice(-200) };
    }
  }
  const pad = (n) => String(n).padStart(2, "0");
  const since = `${t0.getFullYear()}-${pad(t0.getMonth() + 1)}-${pad(t0.getDate())} ${pad(t0.getHours())}:${pad(t0.getMinutes())}:${pad(t0.getSeconds())}`;
  const log = spawnSync("/usr/bin/log", ["show", "--start", since, "--style", "compact", "--predicate", 'eventMessage CONTAINS "Sandbox:" AND eventMessage CONTAINS " deny"'], { encoding: "utf8", timeout: 120_000 }).stdout ?? "";
  const pairs = (op) => [...new Set([...log.matchAll(new RegExp(`Sandbox: (\\S+?)\\(\\d+\\) deny(?:\\(\\d+\\))? ${op} (\\S+)`, "g"))].map((m) => `${m[1]}:${m[2]}`))].sort();
  const mach = pairs("mach-lookup");
  const sockets = pairs("network-outbound").filter((p) => p.includes(":/"));
  const broken = Object.entries(per).filter(([, v]) => v.turn !== "end_turn" || v.committed !== "yes").map(([k]) => k);
  const hub = hubServerNames(nodeData);
  const hubPart = hub === null ? "hub_servers=no_node_data" : hub.length ? `hub_servers=${hub.join(",")} not_driven` : "hub_servers=none";
  return { outcome: `${broken.length ? `cannot_run ${broken.join(",")}` : "works"} ${hubPart}`, profile: generated ? "generated" : "draft", per, hub_servers: hub, mach_denied: mach, unix_sockets_denied: sockets, not_driven: ["claude-code gateway turn", "dsh gateway turn"] };
}

/**
 * The names of the hub servers in the registry snapshot the node last saw, read the way
 * `alethio-node mcp list` reads it: `node.sqlite`'s `last_registry` row, never `secrets`. Only
 * names leave this function; a server's command, args and env stay unread. Null without a node.
 */
export function hubServerNames(nodeData) {
  const db = join(nodeData, "node.sqlite");
  if (!existsSync(db)) return null;
  const conn = new DatabaseSync(db, { readOnly: true });
  try {
    const has = conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'last_registry'").get();
    const row = has ? conn.prepare("SELECT snapshot FROM last_registry WHERE id = 1").get() : null;
    return row ? (JSON.parse(row.snapshot).items ?? []).filter((i) => i.kind === "mcp_server").map((i) => i.name).sort() : [];
  } finally {
    conn.close();
  }
}

const FAILURE_CLASSES = [
  ["denied_path", /permission denied|operation not permitted|EPERM|EACCES/i],
  ["no_credential", /not logged in/i],
  ["tls_trust", /certificate|OSStatus|ssl/i],
  ["network", /could not resolve|getaddrinfo|ENOTFOUND|ECONN|network|timed out|unreachable|connection (refused|reset)/i],
  ["missing_tool", /command not found|not found|no such file|ENOENT|not installed/i],
];

/** The class of a failure from the first 2 KB of stderr; the text itself is never kept. */
const failureClass = (err) => {
  const first = err.split("\n").filter((l) => l.trim() && !/^npm notice/.test(l)).join("\n");
  return FAILURE_CLASSES.find(([, re]) => re.test(first))?.[0] ?? (first ? "other" : "no_output");
};

/** §1.9's toolchain subpaths that exist on this Mac, plus the bin dirs a session's PATH needs. */
function toolchain(home) {
  const nodeBin = dirname(process.execPath);
  const rustupBin = spawnSync("brew", ["--prefix", "rustup"], { encoding: "utf8" }).stdout.trim();
  const readable = [nodeBin, join(nodeBin, "../lib"), join(home, ".pyenv/shims"), join(home, ".pyenv/versions"), join(home, ".rustup/toolchains"), join(home, ".cargo/bin"), join(home, ".cargo/registry")].filter(existsSync);
  const stable = existsSync(join(home, ".rustup/toolchains")) ? readdirSync(join(home, ".rustup/toolchains")).find((d) => d.startsWith("stable")) : null;
  const path = [nodeBin, join(home, ".pyenv/shims"), stable && join(home, ".rustup/toolchains", stable, "bin"), rustupBin && join(rustupBin, "bin"), join(home, ".cargo/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].filter((d) => d && existsSync(d));
  const pyWanted = existsSync(join(home, ".pyenv/version")) ? readFileSync(join(home, ".pyenv/version"), "utf8").trim() : null;
  const pyVersion = pyWanted && existsSync(join(home, ".pyenv/versions")) ? readdirSync(join(home, ".pyenv/versions")).filter((v) => v === pyWanted || v.startsWith(`${pyWanted}.`)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1) : null;
  return { readable, path: path.join(":"), env: { PYENV_ROOT: join(home, ".pyenv"), ...(pyVersion && { PYENV_VERSION: pyVersion }) } };
}

/** Row 17 (consent): the user's own workflows under the profile, exit codes only. */
export function row17(base) {
  const realHome = homedir();
  const tc = toolchain(realHome);
  const s = layout(join(base, "17"), { readable: tc.readable });
  const p = { ...params(s, { home: realHome }), HARNESS_DIR: join(ROOT, "apps/node/harness"), LOCATOR_ENV: tc.env };
  const env = { PATH: tc.path, HOME: s.sessionHome, TMPDIR: s.sessionTmp, ...tc.env };
  const remote = spawnSync("git", ["-C", process.cwd(), "remote", "get-url", "origin"], { encoding: "utf8" }).stdout.trim();
  const flows = {
    git_ls_remote_ssh: remote.startsWith("git@") ? `git ls-remote '${remote}' >/dev/null` : null,
    gh_auth_status: "gh auth status >/dev/null",
    git_config_user_email: "git config --global user.email >/dev/null",
    npm_view: "npm view left-pad version >/dev/null",
    npm_install_reads_npmrc: "mkdir -p np && cd np && npm init -y >/dev/null && npm install --no-audit --no-fund left-pad >/dev/null",
    pip_download: "pip download --no-deps -d pipdl six >/dev/null",
    cargo_fetch: "cargo new -q cf && cd cf && cargo fetch -q",
  };
  const byDesign = new Set(["git_ls_remote_ssh", "gh_auth_status", "git_config_user_email"]);
  const cache = (k) => join(s.sessionHome, `.cache-${k}`);
  const fixes = {
    npm_view: [["npm_config_cache", cache]],
    npm_install_reads_npmrc: [["npm_config_cache", cache]],
    pip_download: [["PIP_CACHE_DIR", cache], ["PIP_USE_DEPRECATED", () => "legacy-certs"]],
    cargo_fetch: [["CARGO_HOME", cache]],
  };
  const out = {};
  for (const [k, cmd] of Object.entries(flows)) {
    if (!cmd) {
      out[k] = "not_applicable";
      continue;
    }
    const r = sandboxed(p, cmd, { env, timeout: 120_000 });
    const fix = r.code === 0 ? null : (fixes[k] ?? []).find(([v, value]) => sandboxed(p, cmd, { env: { ...env, [v]: value(k) }, timeout: 120_000 }).code === 0);
    out[k] = r.code === 0 ? "works" : fix ? `fixed_by ${fix[0]}` : `fails ${failureClass(r.err)}${byDesign.has(k) ? " by_design" : ""}`;
  }
  const names = ["credentials", "credentials.toml", ".npmrc", "etc/npmrc", "pip.conf", ".netrc", "auth.json"];
  const existing = {};
  for (const d of tc.readable) {
    const found = spawnSync("/usr/bin/find", [d, "-maxdepth", "6", "(", ...names.flatMap((n, i) => [...(i ? ["-o"] : []), "-path", `*/${n}`]), ")"], { encoding: "utf8", timeout: 60_000 }).stdout.split("\n").filter(Boolean);
    for (const f of found) existing[basename(f)] = (existing[basename(f)] ?? 0) + 1;
  }
  const breaks = Object.entries(out).filter(([k, v]) => v.startsWith("fails") && !byDesign.has(k)).map(([k]) => k);
  return { outcome: "recorded", workflows: out, breaks, cache_vars: Object.fromEntries(Object.entries(out).filter(([, v]) => v.startsWith("fixed_by")).map(([k, v]) => [k, v.split(" ")[1]])), locator_env_needed: Object.keys(tc.env), readable_set: tc.readable.map((d) => d.replace(realHome, "~")), redenied_names_existing: existing };
}

export { DRAFT };
