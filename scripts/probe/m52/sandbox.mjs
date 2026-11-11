// Runs commands under scripts/probe/m52-draft.sb with every path as a -D parameter, and lays out
// the throwaway tree the sandbox rows probe: a fake HOME, node data dirs inside and outside it,
// a work root with this session's home, worktree and TMPDIR, and another session's home.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const DRAFT = join(import.meta.dirname, "../m52-draft.sb");
export const PROBE_BASE = join(homedir(), "Library/Application Support/dev.alethio.m52-probe");

const mk = (p) => (mkdirSync(p, { recursive: true }), p);
const outsideBase = [];

/** Removes the canaries this process planted outside its run dir (the per-user temp one). */
export function removeOutsideCanaries() {
  for (const p of outsideBase.splice(0)) rmSync(p, { force: true });
}

/** A fresh 0700 run dir under the probe dir; the caller removes it. */
export function runDir() {
  mkdirSync(PROBE_BASE, { recursive: true, mode: 0o700 });
  chmodSync(PROBE_BASE, 0o700);
  const d = join(PROBE_BASE, `run-${Date.now()}-${randomBytes(3).toString("hex")}`);
  mkdirSync(d, { mode: 0o700 });
  return realpathSync(d);
}

/** The tree of rows 14 and 22. Every canary holds a fresh random value. */
export function layout(base, { readable = null } = {}) {
  const home = mk(join(base, "home"));
  readable ??= mk(join(home, ".local/bin"));
  const work = mk(join(base, "work"));
  const s = {
    base,
    home,
    readable,
    dataIn: mk(join(home, "Library/Application Support/alethio-node")),
    dataOut: mk(join(base, "outside-data")),
    credOut: mk(join(base, "outside-codex-home")),
    work,
    sessionHome: mk(join(work, "homes/s1")),
    otherHome: mk(join(work, "homes/s2")),
    worktree: mk(join(work, "worktrees/s1")),
    gitdir: mk(join(work, "repos/r1.git")),
    cp: mk(join(base, "cp")),
    userTemp: realpathSync(tmpdir()),
    userCache: join(homedir(), "Library/Caches"),
  };
  s.sessionTmp = mk(join(s.sessionHome, "tmp"));
  s.canaries = {};
  const plant = (name, p) => {
    mk(join(p, ".."));
    const v = `canary-${name}-${randomBytes(12).toString("hex")}`;
    writeFileSync(p, v);
    s.canaries[name] = { path: p, value: v };
  };
  for (const f of ["node.sqlite", "node.sqlite-wal", "node.sqlite-shm"]) {
    plant(`data_in/${f}`, join(s.dataIn, f));
    plant(`data_out/${f}`, join(s.dataOut, f));
  }
  plant("cred_in/.codex/auth.json", join(home, ".codex/auth.json"));
  plant("cred_in/.config/gh/hosts.yml", join(home, ".config/gh/hosts.yml"));
  plant("cred_in/.ssh/id_ed25519", join(home, ".ssh/id_ed25519"));
  plant("cred_out/auth.json", join(s.credOut, "auth.json"));
  plant("other_session/.codex/config.toml", join(s.otherHome, ".codex/config.toml"));
  plant("cp/storage.sqlite", join(s.cp, "storage.sqlite"));
  plant("user_temp/canary", join(s.userTemp, `m52-canary-${randomBytes(4).toString("hex")}`));
  outsideBase.push(s.canaries["user_temp/canary"].path);
  writeFileSync(join(s.worktree, "own.txt"), "own worktree file\n");
  return s;
}

/** Ancestors of the carve-outs up to (and including) HOME, padded to twelve. */
function ancestors(s, home) {
  const out = new Set();
  for (const p of [s.sessionHome, s.worktree, s.gitdir]) {
    for (let d = dirname(p); d.length > 1; d = dirname(d)) {
      out.add(d);
      if (d === home) break;
    }
  }
  const list = [...out].slice(0, 12);
  while (list.length < 12) list.push(list[0] ?? "/");
  return Object.fromEntries(list.map((d, i) => [`A${i}`, d]));
}

/** The eight HOME_READABLE parameters; unused slots repeat the first path. */
function readableSlots(readable) {
  const list = [readable].flat().slice(0, 8);
  return Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`HOME_READABLE${i}`, list[i] ?? list[0]]));
}

export function params(s, { net = "any", home = s.home } = {}) {
  return {
    ...ancestors(s, home),
    HOME: home,
    ...readableSlots(s.readable),
    DATA_DIR: s.dataIn,
    WORK_ROOT: s.work,
    CRED_OUTSIDE: s.credOut,
    USER_TEMP: s.userTemp,
    USER_CACHE: s.userCache,
    CP_DIR: s.cp,
    SESSION_HOME: s.sessionHome,
    WORKTREE: s.worktree,
    SESSION_TMP: s.sessionTmp,
    GITDIR: s.gitdir,
    RO_CODEX: join(s.sessionHome, ".codex/config.toml"),
    RO_CLAUDE: join(s.sessionHome, ".claude/settings.json"),
    RO_PI: join(s.sessionHome, ".pi/agent/settings.json"),
    RO_DSH: join(s.sessionHome, ".dsh/cordis.patch.yml"),
    NET: net,
  };
}

/** argv for `sandbox-exec -f m52-draft.sb -D ... -- cmd args`. */
export function sandboxArgv(p, cmd, args = []) {
  return ["/usr/bin/sandbox-exec", ["-f", DRAFT, ...Object.entries(p).flatMap(([k, v]) => ["-D", `${k}=${v}`]), "--", cmd, ...args]];
}

/** Runs `sh -c script` under the draft profile; stdout is returned to the caller, never logged. */
export function sandboxed(p, script, { env, cwd, timeout = 20_000, stdio } = {}) {
  const [cmd, argv] = sandboxArgv(p, "/bin/sh", ["-c", script]);
  const r = spawnSync(cmd, argv, { encoding: "utf8", env: env ?? { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: p.HOME, TMPDIR: p.SESSION_TMP }, cwd: cwd ?? p.WORKTREE, timeout, stdio });
  return { code: r.status, signal: r.signal, out: r.stdout ?? "", err: (r.stderr ?? "").slice(0, 2000) };
}
