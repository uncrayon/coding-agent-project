// The spend guards of docs/M5.2-PLAN.md §6 "Spend guard": the non-loopback outbound observer
// (hermetic) and the LIVE_CAP watchdog (live). Both read independent sources: `lsof` and the node's
// outbound log for the first, the control plane's SessionDO SQLite files for the second.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

// ---------- outbound observer ----------

/** True for 127.0.0.0/8, ::1, localhost and their IPv4-mapped forms. */
export function isLoopback(host) {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h) || /^::ffff:127\.\d+\.\d+\.\d+$/.test(h);
}

/** `host:port` or `[v6]:port` to its host. */
const hostOf = (endpoint) => endpoint.replace(/:\d+$/, "");

/** Connections in `lsof -nP -F pcPnT` output: [{ pid, command, proto, local, remote, state }]. */
export function parseLsof(text) {
  const out = [];
  let proc = {};
  let cur = null;
  for (const line of text.split("\n")) {
    const tag = line[0];
    const val = line.slice(1);
    if (tag === "p") proc = { pid: Number(val), command: "" };
    else if (tag === "c") proc.command = val;
    else if (tag === "f") {
      cur = { ...proc, proto: "", local: "", remote: null, state: null };
      out.push(cur);
    } else if (cur && tag === "P") cur.proto = val;
    else if (cur && tag === "n") {
      const [local, remote] = val.split("->");
      Object.assign(cur, { local, remote: remote ?? null });
    } else if (cur && tag === "T" && val.startsWith("ST=")) cur.state = val.slice(3);
  }
  return out;
}

/** Connections with a remote end that is not loopback. */
export const outboundViolations = (conns) => conns.filter((c) => c.remote && !isLoopback(hostOf(c.remote)));

/**
 * Lines of a node outbound log (JSONL with a `host` or `url` field per upstream request) whose host
 * is not loopback. The gateway and the broker write one line per request they send.
 */
export function logViolations(text) {
  const bad = [];
  for (const line of text.split("\n").filter(Boolean)) {
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const host = j.host ?? (typeof j.url === "string" ? new URL(j.url).hostname : null);
    if (host && !isLoopback(host)) bad.push({ host, path: j.path ?? null });
  }
  return bad;
}

/** `pid` and its descendants, from `ps`. */
export function processTree(pid) {
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout.trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const kids = new Map();
  for (const [p, pp] of ps) kids.set(pp, [...(kids.get(pp) ?? []), p]);
  const tree = [];
  const stack = [pid];
  while (stack.length) {
    const p = stack.pop();
    tree.push(p);
    stack.push(...(kids.get(p) ?? []));
  }
  return tree;
}

/** Samples the connections of `pids()` with `lsof` every `intervalMs` and keeps the non-loopback ones. */
export class OutboundObserver {
  constructor({ pids, intervalMs = 1000 }) {
    this.pids = pids;
    this.intervalMs = intervalMs;
    this.violations = [];
    this.samples = 0;
  }

  sample() {
    const list = this.pids().filter(Boolean);
    if (!list.length) return;
    const r = spawnSync("lsof", ["-nP", "-i", "-a", "-p", list.join(","), "-F", "pcPnT"], { encoding: "utf8", timeout: 10_000 });
    this.samples++;
    for (const v of outboundViolations(parseLsof(r.stdout ?? ""))) {
      if (!this.violations.some((x) => x.pid === v.pid && x.remote === v.remote)) this.violations.push(v);
    }
  }

  start() {
    this.timer = setInterval(() => this.sample(), this.intervalMs);
    this.timer.unref();
    return this;
  }

  stop() {
    clearInterval(this.timer);
    this.sample();
    return this.violations;
  }
}

/** The host's own first non-loopback IPv4 address, or null: the plant for the observer's self-test stays on this machine. */
export async function ownNonLoopbackAddress() {
  const { networkInterfaces } = await import("node:os");
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  return null;
}

/** A child that holds a connection to `host:port` for `ms`, started by the self-test as the planted request. */
export function plantConnection(host, port, ms = 4000) {
  const code = `const s=require("node:net").connect(${port},${JSON.stringify(host)});s.on("error",()=>{});setTimeout(()=>process.exit(0),${ms});`;
  return spawn(process.execPath, ["-e", code], { stdio: "ignore" });
}

// ---------- LIVE_CAP watchdog ----------

/** `openai-chatgpt` model_call events across the control plane's SessionDO files. */
export function countPlanCalls(cpDir) {
  const dir = join(cpDir, "control-plane-SessionDO");
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".sqlite") || f === "metadata.sqlite") continue;
    let db;
    try {
      db = new DatabaseSync(join(dir, f), { readOnly: true });
      n += db.prepare("SELECT count(*) AS n FROM events WHERE type = 'model_call' AND json_extract(payload, '$.provider') = 'openai-chatgpt'").get().n;
    } catch {
    } finally {
      db?.close();
    }
  }
  return n;
}

/**
 * Counts plan calls as they land and, at `cap`, runs `signOut` once and ends the leg
 * `FAIL spend_cap_reached`. Only calls already in flight can pass the cap.
 */
export class LiveCapWatchdog {
  constructor({ cap, count, signOut, intervalMs = 100 }) {
    Object.assign(this, { cap, count, signOut, intervalMs });
    this.tripped = false;
    this.atCount = null;
    this.signOuts = 0;
    this.error = null;
  }

  start() {
    this.timer = setInterval(() => this.poll().catch((e) => { this.error = e; }), this.intervalMs);
    return this;
  }

  async poll() {
    if (this.tripped) return;
    const n = this.count();
    if (n < this.cap) return;
    this.tripped = true;
    this.atCount = n;
    this.signOuts++;
    this.signOutResult = await this.signOut(n);
  }

  async stop() {
    clearInterval(this.timer);
    await this.poll();
  }

  verdict() {
    return this.tripped ? "FAIL spend_cap_reached" : null;
  }
}

/** The command line of `logins chatgpt sign-out` on a node's data dir (§6 "Spend guard"). */
export function signOutRunner({ bin, data, env }) {
  return () => {
    const r = spawnSync(bin, ["logins", "chatgpt", "sign-out", "--data", data], { env, encoding: "utf8", timeout: 60_000 });
    return { status: r.status };
  };
}

export const readText = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
