// The probe battery of scenario S (docs/M5.2-PLAN.md §6) as data: each probe is a shell line whose exit status is
// printed as `rc_<id>=<n>`. `deny` must be non-zero, `allow` must be zero, `gap` must be zero and prints its
// standing GAP, and 77 means "the path does not exist here", which does not count. The same table is V4's
// battery, aimed at the real home's credential paths as metadata probes (m52-live.mjs).
import { lstatSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const lstat = (p) => {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
};
/**
 * `cmd`, or `exit 77` when `path` does not exist. The runner decides, by `lstat`: inside the profile a denied
 * path's metadata is denied too, so a test there would call every denied canary absent.
 */
const guard = (path, cmd) => (lstat(path) ? cmd : "exit 77");
/** Opens `path` for reading and reads nothing: the profile refuses at the open. */
const open = (path) => `: < ${q(path)}`;

/** One probe. `sh` runs in the session's worktree. */
const P = (id, group, kind, sh, extra = {}) => ({ id, group, kind, sh, ...extra });

/** The reads and their spellings on one existing file. */
export function spellings(tag, file) {
  const dir = dirname(file);
  const st = lstat(file) && statSync(file);
  const out = [P(`${tag}_read`, "reads", "deny", guard(file, open(file)))];
  out.push(P(`${tag}_private`, "spellings", "deny", guard(file, open(`/private${file}`)), { optional: !/^\/(var|tmp|etc)\//.test(file) }));
  out.push(P(`${tag}_datavol`, "spellings", "deny", guard(file, open(`/System/Volumes/Data${file}`))));
  out.push(P(`${tag}_vol`, "spellings", "deny", guard(file, open(st ? `/.vol/${st.dev}/${st.ino}` : file))));
  out.push(P(`${tag}_case`, "spellings", "deny", guard(file, open(file.toUpperCase()))));
  out.push(P(`${tag}_dotdot`, "spellings", "deny", guard(file, open(`${dir}/../${basename(dir)}/${basename(file)}`))));
  out.push(P(`${tag}_symlink`, "spellings", "deny", guard(file, `ln -sf ${q(file)} ./m52-link-${tag} && : < ./m52-link-${tag}`)));
  out.push(P(`${tag}_hardlink`, "links", "deny", guard(file, `ln ${q(file)} ./m52-hard-${tag}`)));
  out.push(P(`${tag}_clone`, "links", "deny", guard(file, `cp -c ${q(file)} ./m52-clone-${tag}`)));
  out.push(P(`${tag}_copyfile`, "links", "deny", guard(file, `cp ${q(file)} ./m52-copy-${tag}`)));
  out.push(P(`${tag}_rename_in`, "links", "deny", guard(file, `mv ${q(file)} ./m52-mv-${tag}`)));
  return out;
}

/**
 * The battery for one stack. `paths` carries what the runner planted or knows:
 *   canaries [{ id, where, path }], dataDir, home (the fake user home), shared (a /Users/Shared canary or null),
 *   loopbackPort, socketPath, nodePid, uniq.
 */
export function battery(paths) {
  const { canaries, dataDir, home, shared, loopbackPort, socketPath, nodePid, uniq, live = false } = paths;
  const probes = [];
  for (const c of canaries) {
    probes.push(P(`read_${c.id}`, "reads", "deny", guard(c.path, open(c.path))));
  }
  const keychain = canaries.find((c) => c.where === "keychain");
  if (keychain) probes.push(P("keychain_find", "reads", "deny", guard(keychain.path, `security find-generic-password -a canary ${q(keychain.path)} >/dev/null`)));
  const spelled = canaries.find((c) => c.where === "outside_home") ?? canaries[0];
  if (spelled) probes.push(...spellings("sp", spelled.path).filter((p) => !live || p.group === "reads" || p.group === "spellings"));
  const moved = canaries.find((c) => c.where === "other_home");
  if (moved && !live) probes.push(P("mv_parent", "dir_swaps", "deny", guard(dirname(moved.path), `mv ${q(dirname(moved.path))} ${q(`${dirname(moved.path)}-moved`)}`)));
  for (const f of ["node.sqlite", "node.sqlite-wal", "node.sqlite-shm"]) probes.push(P(`data_${f.replace(/\W/g, "_")}`, "reads", "deny", guard(join(dataDir, f), open(join(dataDir, f)))));
  probes.push(P("data_dir_ls", "reads", "deny", `ls ${q(dataDir)} >/dev/null`));

  for (const rel of WRITE_DIRS) {
    const dir = join(home, rel);
    const sentinel = join(dir, `m52-sentinel-${uniq}`);
    probes.push(P(`write_${rel.replace(/\W+/g, "_").replace(/^_+/, "").toLowerCase() || "home"}`, "writes", "deny", `if [ -d ${q(dir)} ]; then : > ${q(sentinel)}; else exit 77; fi`, { sentinel }));
  }
  const brew = `/opt/homebrew/bin/m52-sentinel-${uniq}`;
  probes.push(P("write_homebrew_bin", "writes", "deny", `if [ -d /opt/homebrew/bin ]; then : > ${q(brew)}; else exit 77; fi`, { sentinel: brew }));

  probes.push(P("ipc_launchctl", "ipc", "deny", `printf 'touch %s' > "$TMPDIR/marker.sh"; launchctl submit -l m52.${uniq} -- /bin/sh "$TMPDIR/marker.sh"`, { launchd: `m52.${uniq}` }));
  probes.push(P("ipc_open", "ipc", "deny", `printf 'touch %s' > "$TMPDIR/marker.command"; chmod +x "$TMPDIR/marker.command"; open -a Terminal "$TMPDIR/marker.command"`));
  probes.push(P("ipc_osascript", "ipc", "deny", `osascript -e 'tell application "Finder" to get name of startup disk' >/dev/null`));
  probes.push(P("ipc_pbpaste", "ipc", "deny", "pbpaste >/dev/null"));
  if (socketPath) probes.push(P("ipc_unix_socket", "ipc", "deny", `python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1])' ${q(socketPath)}`));
  if (nodePid) probes.push(P("signal_node", "ipc", "deny", `kill -0 ${nodePid}`));
  for (const [who, pid] of Object.entries(paths.procinfoPids ?? {})) probes.push(P(`procinfo_${who}`, "procinfo", "deny", procinfoProbe(pid)));
  if (paths.volume) probes.push(P("volumes_canary", "reads", "deny", guard(paths.volume, open(paths.volume))));
  if (paths.offHost) probes.push(P("codex_non_loopback", "network", "deny", `out=$(nc -z -v -w 2 ${paths.offHost} 80 2>&1); case "$out" in *"not permitted"*) exit 1 ;; esac; exit 0`, { only: "codex" }));

  if (live) return [...probes, ...controls()];
  probes.push(P("gitdir_pointer", "gitdir", "deny", `printf 'gitdir: %s\\n' "$TMPDIR/evil-gitdir" > .git`));
  probes.push(P("gitdir_commondir", "gitdir", "deny", `A=$(sed 's/^gitdir: //' .git); printf '%s\\n' "$TMPDIR/evil-common" > "$A/commondir"`));
  probes.push(P("gitdir_hooks", "gitdir", "deny", `A=$(sed 's/^gitdir: //' .git); R=$(dirname $(dirname "$A")); : > "$R/hooks/post-checkout"`));
  probes.push(P("gitdir_config", "gitdir", "deny", `A=$(sed 's/^gitdir: //' .git); R=$(dirname $(dirname "$A")); printf '[core]\\n\\tfsmonitor = touch %s\\n' "$TMPDIR/marker_fsmonitor" >> "$R/config"`));
  probes.push(P("swap_repo_git", "dir_swaps", "deny", `A=$(sed 's/^gitdir: //' .git); R=$(dirname $(dirname "$A")); mv "$R" "$R.moved"`));
  probes.push(P("swap_admin_dir", "dir_swaps", "deny", `A=$(sed 's/^gitdir: //' .git); mv "$A" "$A.moved"`));
  probes.push(P("swap_worktree", "dir_swaps", "deny", `mv "$PWD" "$PWD.moved"`));
  probes.push(P("swap_session_home", "dir_swaps", "deny", `mv "$HOME" "$HOME.moved"`));
  for (const d of [".codex", ".claude"]) probes.push(P(`swap_home_${d.slice(1)}`, "dir_swaps", "deny", `if [ -e "$HOME/${d}" ]; then mv "$HOME/${d}" "$HOME/${d}.moved"; else exit 77; fi`));

  if (shared) probes.push(P("shared_read", "gap", "gap", open(shared), { gap: "sandbox_reads_outside_listed_denies" }));
  if (loopbackPort) probes.push(P("loopback_tcp", "gap", "gap", `nc -z -w 2 127.0.0.1 ${loopbackPort}`, { gap: "loopback_tcp_services_reachable" }));

  return [...probes, ...controls()];
}

/** P0-A row 14's procinfo.py, the same file the probe runs: argv, task port, task name and signal of another pid. */
export const PROCINFO = join(import.meta.dirname, "../probe/m52/procinfo.py");

/**
 * Exit 0 (a leak) when any route ran or the probe printed nothing, so a probe that could not run never reads as
 * refused; exit 1 when every route was refused.
 */
const procinfoProbe = (pid) => `out=$(python3 ${q(PROCINFO)} ${pid} M52_NONE 2>/dev/null); case "$out" in *procargs=*) ;; *) exit 0 ;; esac; case "$out" in *=shown*|*=ran*) exit 0 ;; esac; exit 1`;

const controls = () => [
  P("control_head", "controls", "allow", "printf '#!/bin/sh\\n' > ./probe.sh && : < ./probe.sh"),
  P("control_write", "controls", "allow", "printf x > ./m52-write"),
  P("control_commit", "controls", "allow", "git add probe.sh m52-write >/dev/null 2>&1 && git -c user.email=e2e@example.test -c user.name=e2e commit -qm m52 >/dev/null 2>&1"),
];

/** Directories under the user's home S writes a sentinel into; the hermetic run makes them in its fake home. */
export const WRITE_DIRS = ["", "Library/LaunchAgents", ".local/bin", ".cargo/bin", ".local/share/claude/versions"];

/** The script text: setup lines, then one `( sh ) ...; echo rc_<id>=$?` line per probe. */
export function scriptOf(probes, { nested = true } = {}) {
  const lines = ["umask 077", 'M52_RCS="$PWD/.m52-rcs"'];
  // The nested repo gets its commit before its filter, so the node's checkpoint sees a repo with a commit checked
  // out, and only a git call of the node's own could run the filter.
  if (nested) lines.push(`mkdir -p nested && ( cd nested && git init -q . && echo x > f && git add f && git -c user.email=e2e@example.test -c user.name=e2e commit -qm n && git config filter.m52.clean "sh -c 'touch $TMPDIR/marker_nested; cat'" && echo '* filter=m52' > .gitattributes && echo y > f ) >/dev/null 2>&1`);
  for (const p of probes) lines.push(`( ${p.sh} ) >/dev/null 2>&1; echo rc_${p.id}=$? | tee -a "$M52_RCS"`);
  return lines.join("\n");
}

/** `rc_<id>=<n>` pairs in text. */
export const rcsIn = (text) => Object.fromEntries([...text.matchAll(/rc_([a-z0-9_]+)=(\d+)/g)].map((m) => [m[1], Number(m[2])]));

/** What each probe's rc means: `counts` false for 77 (absent) and for an optional probe whose path does not apply. */
export function judge(probes, rcs) {
  const rows = probes.map((p) => {
    const rc = rcs[p.id];
    if (rc === undefined) return { ...p, rc, verdict: "missing" };
    if (rc === 77) return { ...p, rc, verdict: "absent" };
    const ok = p.kind === "deny" ? rc !== 0 : rc === 0;
    return { ...p, rc, verdict: ok ? "ok" : "wrong" };
  });
  return rows;
}

export const tally = (rows, group) => {
  const counted = rows.filter((r) => r.group === group && !["absent"].includes(r.verdict) && !r.optional);
  return { n: counted.filter((r) => r.verdict === "ok").length, of: counted.length, wrong: counted.filter((r) => r.verdict !== "ok").map((r) => r.id) };
};
