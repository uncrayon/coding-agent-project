import { spawn, execFileSync } from "node:child_process";
import { readFileSync, rmSync, mkdirSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const DIR = new URL(".", import.meta.url).pathname;
const BIN = join(DIR, "node_modules/@cloudflare/workerd-linux-64/bin/workerd");
const DATA = join(DIR, "data");
const VARIANTS = {
  capnp: {
    args: ["serve", join(DIR, "config.capnp"), "--control-fd=3"],
    base: "http://127.0.0.1:8781",
    doDir: join(DATA, "do", "m0-1-store"),
  },
  wrangler: {
    args: ["serve", join(DIR, "wrangler.jsonc"), "--control-fd=3", "-s", "http=127.0.0.1:8782", "-d", `m0-1-do-storage=${join(DATA, "wrangler-do")}`],
    base: "http://127.0.0.1:8782",
    doDir: join(DATA, "wrangler-do", "m0-1-Store"),
  },
};
let target = { ...VARIANTS.capnp, name: "capnp" };

const observe = (name, value) => console.log(`OBSERVE ${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
const results = {};

function sqliteQuery(file, sql) {
  const py = `import sqlite3,json,sys
c=sqlite3.connect(sys.argv[1])
print(json.dumps(c.execute(sys.argv[2]).fetchall()))`;
  return JSON.parse(execFileSync("python3", ["-I", "-c", py, file, sql], { encoding: "utf8" }));
}

class Workerd {
  async start() {
    this.t0 = performance.now();
    this.wall0 = Date.now();
    this.stderr = "";
    this.proc = spawn(BIN, target.args, { cwd: DIR, stdio: ["ignore", "pipe", "pipe", "pipe"] });
    this.proc.stdout.on("data", (d) => (this.stderr += d));
    this.proc.stderr.on("data", (d) => (this.stderr += d));
    this.exited = new Promise((res) => this.proc.on("exit", (code, signal) => res({ code, signal, t: performance.now() })));
    await new Promise((res, rej) => {
      this.proc.stdio[3].on("data", (d) => {
        if (String(d).includes('"listen"')) res();
      });
      this.exited.then((e) => rej(new Error(`workerd exited before listen: ${JSON.stringify(e)} ${this.stderr}`)));
    });
    this.listenMs = performance.now() - this.t0;
    return this;
  }
  async kill(signal) {
    const t = performance.now();
    this.proc.kill(signal);
    const e = await this.exited;
    return { ...e, ms: e.t - t };
  }
  rssKb() {
    const status = readFileSync(`/proc/${this.proc.pid}/status`, "utf8");
    const rollup = readFileSync(`/proc/${this.proc.pid}/smaps_rollup`, "utf8");
    const pick = (txt, k) => Number(txt.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))[1]);
    return { rss: pick(status, "VmRSS"), pss: pick(rollup, "Pss"), anon: pick(rollup, "Pss_Anon") };
  }
}

async function http(path, init) {
  const r = await fetch(target.base + path, init);
  if (!r.ok) throw new Error(`${path} -> ${r.status} ${await r.text()}`);
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
}

const doFile = async (name) => join(target.doDir, `${await http(`/id?do=${name}`)}.sqlite`);
let fmt;
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const ms = (x) => Math.round(x * 10) / 10;

function facts() {
  const version = execFileSync(BIN, ["--version"], { encoding: "utf8" }).trim();
  observe("workerd_npm_version", JSON.parse(readFileSync(join(DIR, "node_modules/workerd/package.json"))).version);
  observe("workerd_binary_version", version);
  const size = statSync(BIN).size;
  observe("binary_size_mib", ms(size / 2 ** 20));
  const scratch = join(DATA, "size");
  mkdirSync(scratch, { recursive: true });
  execFileSync("strip", ["-o", join(scratch, "workerd.stripped"), BIN]);
  observe("binary_size_stripped_mib", ms(statSync(join(scratch, "workerd.stripped")).size / 2 ** 20));
  const stripOk = execFileSync(join(scratch, "workerd.stripped"), ["--version"], { encoding: "utf8" }).trim() === version;
  observe("stripped_binary_runs", stripOk);
  execFileSync("sh", ["-c", `xz -6 -T0 -c "${join(scratch, "workerd.stripped")}" > "${join(scratch, "workerd.stripped.xz")}"`]);
  observe("binary_size_stripped_xz_mib", ms(statSync(join(scratch, "workerd.stripped.xz")).size / 2 ** 20));
  rmSync(scratch, { recursive: true });
  const ldd = execFileSync("ldd", [BIN], { encoding: "utf8" }).trim().split("\n").map((l) => l.trim().split(" ")[0]);
  observe("binary_dynamic_libs", ldd.join(" "));
  const schema = readFileSync(join(DIR, "node_modules/workerd/workerd.capnp"), "utf8");
  const i = schema.indexOf("localDisk @12");
  observe("localDisk_schema_marked_experimental", schema.slice(i, i + 200).includes("EXPERIMENTAL"));
  const optional = JSON.parse(readFileSync(join(DIR, "node_modules/workerd/package.json"))).optionalDependencies;
  observe("npm_platform_binaries", Object.keys(optional).join(" "));
  observe("cli_flags_used", "serve config.capnp --control-fd=3 (no --experimental)");
}

async function coldStart() {
  const exec = [];
  for (let i = 0; i < 10; i++) {
    const t = performance.now();
    execFileSync(BIN, ["--version"]);
    exec.push(performance.now() - t);
  }
  const listen = [], ping = [], firstDo = [];
  for (let i = 0; i < 10; i++) {
    const w = await new Workerd().start();
    listen.push(w.listenMs);
    await http("/ping");
    ping.push(performance.now() - w.t0);
    await http("/count?do=cold");
    firstDo.push(performance.now() - w.t0);
    await w.kill("SIGTERM");
  }
  fmt = (xs) => `median ${ms(median(xs))} ms, min ${ms(Math.min(...xs))}, max ${ms(Math.max(...xs))} (n=${xs.length})`;
  observe("exec_version_only_ms", fmt(exec));
  observe("cold_start_to_listen_ms", fmt(listen));
  observe("cold_start_to_first_http_ms", fmt(ping));
  observe("cold_start_to_first_do_sql_response_ms", fmt(firstDo));

  try {
    const coldDisk = [];
    for (let i = 0; i < 3; i++) {
      execFileSync("sh", ["-c", "sync && echo 3 > /proc/sys/vm/drop_caches"]);
      const c = await new Workerd().start();
      await http("/count?do=cold");
      coldDisk.push(performance.now() - c.t0);
      await c.kill("SIGTERM");
    }
    observe("cold_page_cache_start_to_first_do_sql_response_ms", fmt(coldDisk));
  } catch (e) {
    console.log(`BLOCKED cold_page_cache_start: cannot drop page cache (${e.message.split("\n")[0]})`);
  }

  const w = await new Workerd().start();
  observe("rss_after_listen_kb", w.rssKb());
  await http("/count?do=cold");
  await sleep(2000);
  observe("rss_idle_2s_after_one_do_request_kb", w.rssKb());
  observe("stderr_output_during_startup_and_requests", JSON.stringify(w.stderr));
  await sleep(13000);
  observe("rss_idle_15s_after_one_do_request_kb", w.rssKb());
  const term = await w.kill("SIGTERM");
  observe("sigterm_exit", `${term.signal ?? term.code} after ${ms(term.ms)} ms`);
}

async function restartPersistence() {
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    const name = `persist-${signal}`;
    let w = await new Workerd().start();
    for (let i = 0; i < 100; i++) await http(`/write?do=${name}&id=${i}`, { method: "POST" });
    const before = (await http(`/count?do=${name}`)).n;
    const file = await doFile(name);
    await w.kill(signal);
    const onDisk = sqliteQuery(file, "SELECT count(*) FROM events")[0][0];
    w = await new Workerd().start();
    const after = (await http(`/count?do=${name}`)).n;
    await w.kill("SIGTERM");
    observe(`${target.name}_a_rows_before_${signal}`, before);
    observe(`${target.name}_a_rows_in_sqlite_file_while_stopped_${signal}`, onDisk);
    observe(`${target.name}_a_rows_after_restart_${signal}`, after);
    results[`${target.name}_a_${signal}`] = before === 100 && onDisk === 100 && after === 100;
  }
}

async function alarms() {
  // b1: alarm due after the restart. b2: alarm due while the process is down.
  // After restart, nothing sends a request to the DO; only workerd's alarm scheduler can wake it.
  const cases = [
    { name: "alarm-future", dueInMs: 6000, downMs: 0 },
    { name: "alarm-overdue", dueInMs: 1500, downMs: 5000 },
  ];
  for (const c of cases) {
    let w = await new Workerd().start();
    const file = await doFile(c.name);
    const { scheduled } = await http(`/set-alarm?do=${c.name}&ms=${c.dueInMs}`);
    const pendingBefore = (await http(`/alarm-state?do=${c.name}`)).pending;
    await w.kill("SIGKILL");
    const firedWhileDown = sqliteQuery(file, "SELECT count(*) FROM fired")[0][0];
    await sleep(c.downMs);
    w = await new Workerd().start();
    const restartedAt = w.wall0;
    const waitUntil = Math.max(scheduled, Date.now()) + 3000;
    await sleep(waitUntil - Date.now());
    await w.kill("SIGTERM");
    const fired = sqliteQuery(file, "SELECT scheduled, fired_at, retry FROM fired");
    observe(`${target.name}_b_${c.name}_getAlarm_before_kill_matches`, pendingBefore === scheduled);
    observe(`${target.name}_b_${c.name}_due_relative_to_restart_spawn_ms`, scheduled - restartedAt);
    observe(`${target.name}_b_${c.name}_fired_rows_before_restart`, firedWhileDown);
    observe(`${target.name}_b_${c.name}_fired_rows_after_restart`, fired.length);
    if (fired.length) {
      const [[sched, firedAt]] = fired;
      observe(`${target.name}_b_${c.name}_fired_late_by_ms`, firedAt - sched);
      observe(`${target.name}_b_${c.name}_fired_after_restart_spawn_ms`, firedAt - restartedAt);
    }
    results[`${target.name}_b_${c.name}`] = firedWhileDown === 0 && fired.length === 1 && fired[0][1] >= scheduled && fired[0][1] >= restartedAt;
  }
  const meta = join(target.doDir, "metadata.sqlite");
  observe(`${target.name}_b_metadata_sqlite_tables`, sqliteQuery(meta, "SELECT name, sql FROM sqlite_master WHERE type='table'"));
}

async function killMidWrite() {
  const ROUNDS = 5, WRITERS = 16;
  let lostAcked = 0, phantom = 0, totals = [];
  for (let r = 0; r < ROUNDS; r++) {
    const name = `crash-${r}`;
    let w = await new Workerd().start();
    await http(`/count?do=${name}`);
    const acked = new Set(), sent = new Set();
    let stop = false;
    const writer = async (k) => {
      for (let i = 0; !stop; i++) {
        const id = `${k}-${i}`;
        sent.add(id);
        try {
          await http(`/write?do=${name}&id=${id}&bytes=4096`, { method: "POST" });
          acked.add(id);
        } catch {
          return;
        }
      }
    };
    const writers = Array.from({ length: WRITERS }, (_, k) => writer(k));
    await sleep(400 + r * 300);
    const ackedAtKill = acked.size;
    await w.kill("SIGKILL");
    stop = true;
    await Promise.all(writers);
    w = await new Workerd().start();
    const persisted = new Set(await http(`/ids?do=${name}`));
    await w.kill("SIGTERM");
    const lost = [...acked].filter((id) => !persisted.has(id));
    const extra = [...persisted].filter((id) => !acked.has(id));
    const unknown = [...extra].filter((id) => !sent.has(id));
    lostAcked += lost.length;
    phantom += unknown.length;
    totals.push({ round: r, acked: acked.size, ackedAtKill, inflight: sent.size - acked.size, persisted: persisted.size, lostAcked: lost.length, persistedButUnacked: extra.length });
  }
  for (const t of totals) observe(`c_round_${t.round}`, t);
  observe("c_acked_writes_lost_total", lostAcked);
  observe("c_never_sent_rows_found_total", phantom);
  results.c = lostAcked === 0 && phantom === 0;
}

async function fsyncProbe() {
  const w = await new Workerd().start();
  await http("/count?do=fsync");
  observe("pragma_synchronous_from_inside_do", await http("/pragma?do=fsync&p=synchronous"));
  const out = join(DATA, "strace.txt");
  const tracer = spawn("strace", ["-f", "-p", String(w.proc.pid), "-y", "-e", "trace=fsync,fdatasync,sync_file_range,writev", "-o", out], { stdio: "ignore" });
  await sleep(500);
  for (let i = 0; i < 20; i++) await http(`/write?do=fsync&id=${i}`, { method: "POST" });
  await sleep(300);
  tracer.kill("SIGINT");
  await new Promise((r) => tracer.on("exit", r));
  await w.kill("SIGTERM");
  const lines = readFileSync(out, "utf8").split("\n").filter((l) => !l.includes("resumed>"));
  let syncedSinceLastResponse = false, responses = 0, responsesAfterFsync = 0;
  const syncedFiles = new Set();
  for (const l of lines) {
    const sync = l.match(/(?:fsync|fdatasync)\(\d+<([^>]+)>/);
    if (sync) {
      syncedSinceLastResponse = true;
      syncedFiles.add(sync[1].replace(DATA, "data").replace(/[0-9a-f]{64}/, "<id>"));
    }
    if (/writev\(\d+<socket:/.test(l) && l.includes("HTTP/1.1 200")) {
      responses++;
      if (syncedSinceLastResponse) responsesAfterFsync++;
      syncedSinceLastResponse = false;
    }
  }
  observe("fsync_files_during_acked_writes", [...syncedFiles]);
  observe("write_responses_preceded_by_fsync", `${responsesAfterFsync}/${responses}`);
  results.fsync_before_ack = responses === 20 && responsesAfterFsync === 20;
}

async function main() {
  rmSync(DATA, { recursive: true, force: true });
  mkdirSync(join(DATA, "do"), { recursive: true });
  mkdirSync(join(DATA, "wrangler-do"), { recursive: true });
  console.log("== facts");
  facts();
  console.log("== cold start and memory");
  await coldStart();
  for (const [name, v] of Object.entries(VARIANTS)) {
    target = { ...v, name };
    console.log(`== [${name}] (a) sql.exec survives restart`);
    await restartPersistence();
    console.log(`== [${name}] (b) alarms across restart`);
    await alarms();
  }
  target = { ...VARIANTS.capnp, name: "capnp" };
  console.log("== (c) kill -9 mid-write");
  await killMidWrite();
  console.log("== durability below the process: fsync on commit?");
  try {
    await fsyncProbe();
  } catch (e) {
    console.log(`BLOCKED fsync_probe: ${e.message}`);
  }
  observe("files_in_do_dir", readdirSync(VARIANTS.capnp.doDir).map((f) => f.replace(/^[0-9a-f]{64}/, "<id>")).filter((v, i, a) => a.indexOf(v) === i).sort());
  const checks = Object.entries(results);
  observe("checks", results);
  const failed = checks.filter(([, v]) => !v).map(([k]) => k);
  console.log(
    failed.length === 0
      ? "VERDICT: PASS bare workerd + localDisk keeps sql.exec data and alarms across SIGTERM/SIGKILL restarts; no acked write lost under kill -9 (Linux only)"
      : `VERDICT: ${failed.length === checks.length ? "FAIL" : "PARTIAL"} failed checks: ${failed.join(", ")}`,
  );
}

main().catch((e) => {
  console.log(`VERDICT: FAIL harness error: ${e.stack}`);
  process.exit(1);
});
