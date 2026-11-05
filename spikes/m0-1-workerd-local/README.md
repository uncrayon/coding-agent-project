# M0-1: workerd sidecar with SQLite Durable Objects on local disk

## Question

Can a bare `workerd` binary, the thing we would ship as a Tauri sidecar (not `wrangler dev` or Miniflare), host SQLite-backed Durable Objects with `durableObjectStorage = localDisk` such that:

- (a) data written with `ctx.storage.sql.exec` survives killing and restarting the process,
- (b) an alarm set before the kill fires after the restart, including one that fell due while the process was down,
- (c) every write the client saw acknowledged is still there after `kill -9` mid-write?

Answer for Linux x86_64: **yes to all three.** macOS and Windows were not tested (see Verdict).

## Setup (versions)

| Thing | Version |
|---|---|
| `workerd` npm package | `1.20261104.1` (exact pin in `package.json` and `package-lock.json`) |
| `@cloudflare/workerd-linux-64` | `1.20261104.1`, binary reports `workerd 2026-11-04` |
| Worker `compatibilityDate` | `2026-10-01`, no compatibility flags |
| Node.js (test driver only) | v22.23.4 |
| Python (reads the SQLite files directly) | `python3` stdlib `sqlite3` |
| OS | Ubuntu 24.04.5, Linux 6.18.44 x86_64, 4 vCPU, ext4 on a virtio disk, running as root in a VM |
| Ports | 8781 (capnp config), 8782 (wrangler.jsonc config) |

Other platform binaries listed in the `workerd` package's `optionalDependencies` (from `npm view workerd optionalDependencies` and the installed `package.json`): `@cloudflare/workerd-darwin-arm64`, `@cloudflare/workerd-darwin-64`, `@cloudflare/workerd-linux-arm64`, `@cloudflare/workerd-linux-64`, `@cloudflare/workerd-windows-64`. None of them except linux-64 were run.

### The config that worked

`config.capnp`:

```capnp
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "do-disk", disk = (path = "data/do", writable = true)),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:8781", http = (), service = "main") ],
);

const worker :Workerd.Worker = (
  modules = [ (name = "worker.js", esModule = embed "src/worker.js") ],
  compatibilityDate = "2026-10-01",
  durableObjectNamespaces = [ (className = "Store", uniqueKey = "m0-1-store", enableSql = true) ],
  durableObjectStorage = (localDisk = "do-disk"),
  bindings = [ (name = "STORE", durableObjectNamespace = "Store") ],
);
```

Command line: `workerd serve config.capnp`. `--control-fd=3` is optional; the harness uses it to time when the socket is listening. `--experimental` is **not** needed. The `data/do` directory must exist before start.

The same Worker also runs from `wrangler.jsonc` directly, because this workerd version accepts a wrangler config as its config file:

```
workerd serve wrangler.jsonc -s http=127.0.0.1:8782 -d m0-1-do-storage=<abs path>
```

`no_bundle: true` skips the esbuild step. Without `-s`, it listens on `localhost:8787`. Without `-d`, it stores objects under `.wrangler/state/workerd/` next to the config. The generated disk service is named `<worker name>-do-storage`.

## What run.sh does

`./run.sh` runs `npm ci` (installs the pinned workerd), then `node harness.mjs`, which deletes `data/` and:

1. **Facts.** Binary size, stripped size, xz size of the stripped binary, dynamic libraries, whether `workerd.capnp` still marks `localDisk` experimental, and the npm platform packages.
2. **Cold start and memory.** Times `workerd --version` (exec floor) and 10 starts of the server to listening, to the first HTTP response and to the first DO SQL response. Then 3 starts after `echo 3 > /proc/sys/vm/drop_caches`. Reads `VmRSS`, `Pss` and `Pss_Anon` from `/proc/<pid>` after listen, and 2 s and 15 s after one DO request.
3. **(a)** For each of SIGTERM and SIGKILL, writes 100 rows with `sql.exec`, kills the process, counts rows in the real `<id>.sqlite` file with Python while workerd is down, restarts, and counts again through the DO.
4. **(b)** Two alarms, each killed with SIGKILL right after `setAlarm` returns. `alarm-future` falls due 6 s later and workerd restarts at once. `alarm-overdue` falls due 1.5 s later and workerd stays down for 5 s. After the restart no request touches the DO, so only workerd's alarm scheduler can wake it. The harness stops workerd and reads the `fired` table from the SQLite file.
5. **(a) and (b) again** with the `wrangler.jsonc` config.
6. **(c)** Five rounds of 16 concurrent writers, each sending 4 KiB inserts in a loop. The harness sends SIGKILL after 0.4 to 1.6 s, restarts, and compares the persisted IDs with the IDs whose responses came back.
7. **fsync probe.** Attaches `strace -y` during 20 sequential writes and checks that every HTTP 200 `writev` on the socket follows an `fsync` of the DO's WAL file.

It prints `OBSERVE` lines and a `VERDICT`. The final harness ran three times, all PASS; each run takes about 75 s.

## Observations

Output of the last run, unedited:

```
== facts
OBSERVE workerd_npm_version: 1.20261104.1
OBSERVE workerd_binary_version: workerd 2026-11-04
OBSERVE binary_size_mib: 151.2
OBSERVE binary_size_stripped_mib: 108.2
OBSERVE stripped_binary_runs: true
OBSERVE binary_size_stripped_xz_mib: 25.8
OBSERVE binary_dynamic_libs: linux-vdso.so.1 libm.so.6 libdl.so.2 librt.so.1 libpthread.so.0 libc.so.6 /lib64/ld-linux-x86-64.so.2
OBSERVE localDisk_schema_marked_experimental: true
OBSERVE npm_platform_binaries: @cloudflare/workerd-darwin-arm64 @cloudflare/workerd-darwin-64 @cloudflare/workerd-linux-arm64 @cloudflare/workerd-linux-64 @cloudflare/workerd-windows-64
OBSERVE cli_flags_used: serve config.capnp --control-fd=3 (no --experimental)
== cold start and memory
OBSERVE exec_version_only_ms: median 10.1 ms, min 8.6, max 11.2 (n=10)
OBSERVE cold_start_to_listen_ms: median 18.3 ms, min 17.4, max 31.8 (n=10)
OBSERVE cold_start_to_first_http_ms: median 20.1 ms, min 18.8, max 58.8 (n=10)
OBSERVE cold_start_to_first_do_sql_response_ms: median 22.5 ms, min 20.9, max 65 (n=10)
OBSERVE cold_page_cache_start_to_first_do_sql_response_ms: median 69.9 ms, min 67.5, max 74.4 (n=3)
OBSERVE rss_after_listen_kb: {"rss":47504,"pss":45631,"anon":8916}
OBSERVE rss_idle_2s_after_one_do_request_kb: {"rss":51448,"pss":49575,"anon":9212}
OBSERVE stderr_output_during_startup_and_requests: ""
OBSERVE rss_idle_15s_after_one_do_request_kb: {"rss":51480,"pss":49607,"anon":9212}
OBSERVE sigterm_exit: 0 after 5.4 ms
== [capnp] (a) sql.exec survives restart
OBSERVE capnp_a_rows_before_SIGTERM: 100
OBSERVE capnp_a_rows_in_sqlite_file_while_stopped_SIGTERM: 100
OBSERVE capnp_a_rows_after_restart_SIGTERM: 100
OBSERVE capnp_a_rows_before_SIGKILL: 100
OBSERVE capnp_a_rows_in_sqlite_file_while_stopped_SIGKILL: 100
OBSERVE capnp_a_rows_after_restart_SIGKILL: 100
== [capnp] (b) alarms across restart
OBSERVE capnp_b_alarm-future_getAlarm_before_kill_matches: true
OBSERVE capnp_b_alarm-future_due_relative_to_restart_spawn_ms: 5966
OBSERVE capnp_b_alarm-future_fired_rows_before_restart: 0
OBSERVE capnp_b_alarm-future_fired_rows_after_restart: 1
OBSERVE capnp_b_alarm-future_fired_late_by_ms: 3
OBSERVE capnp_b_alarm-future_fired_after_restart_spawn_ms: 5969
OBSERVE capnp_b_alarm-overdue_getAlarm_before_kill_matches: true
OBSERVE capnp_b_alarm-overdue_due_relative_to_restart_spawn_ms: -3527
OBSERVE capnp_b_alarm-overdue_fired_rows_before_restart: 0
OBSERVE capnp_b_alarm-overdue_fired_rows_after_restart: 1
OBSERVE capnp_b_alarm-overdue_fired_late_by_ms: 3550
OBSERVE capnp_b_alarm-overdue_fired_after_restart_spawn_ms: 23
OBSERVE capnp_b_metadata_sqlite_tables: [["_cf_ALARM","CREATE TABLE _cf_ALARM (\n      actor_id TEXT PRIMARY KEY,\n      scheduled_time INTEGER,\n      actor_name TEXT\n    ) WITHOUT ROWID"]]
== [wrangler] (a) sql.exec survives restart
OBSERVE wrangler_a_rows_before_SIGTERM: 100
OBSERVE wrangler_a_rows_in_sqlite_file_while_stopped_SIGTERM: 100
OBSERVE wrangler_a_rows_after_restart_SIGTERM: 100
OBSERVE wrangler_a_rows_before_SIGKILL: 100
OBSERVE wrangler_a_rows_in_sqlite_file_while_stopped_SIGKILL: 100
OBSERVE wrangler_a_rows_after_restart_SIGKILL: 100
== [wrangler] (b) alarms across restart
OBSERVE wrangler_b_alarm-future_getAlarm_before_kill_matches: true
OBSERVE wrangler_b_alarm-future_due_relative_to_restart_spawn_ms: 5964
OBSERVE wrangler_b_alarm-future_fired_rows_before_restart: 0
OBSERVE wrangler_b_alarm-future_fired_rows_after_restart: 1
OBSERVE wrangler_b_alarm-future_fired_late_by_ms: 3
OBSERVE wrangler_b_alarm-future_fired_after_restart_spawn_ms: 5967
OBSERVE wrangler_b_alarm-overdue_getAlarm_before_kill_matches: true
OBSERVE wrangler_b_alarm-overdue_due_relative_to_restart_spawn_ms: -3540
OBSERVE wrangler_b_alarm-overdue_fired_rows_before_restart: 0
OBSERVE wrangler_b_alarm-overdue_fired_rows_after_restart: 1
OBSERVE wrangler_b_alarm-overdue_fired_late_by_ms: 3566
OBSERVE wrangler_b_alarm-overdue_fired_after_restart_spawn_ms: 26
OBSERVE wrangler_b_metadata_sqlite_tables: [["_cf_ALARM","CREATE TABLE _cf_ALARM (\n      actor_id TEXT PRIMARY KEY,\n      scheduled_time INTEGER,\n      actor_name TEXT\n    ) WITHOUT ROWID"]]
== (c) kill -9 mid-write
OBSERVE c_round_0: {"round":0,"acked":733,"ackedAtKill":732,"inflight":16,"persisted":736,"lostAcked":0,"persistedButUnacked":3}
OBSERVE c_round_1: {"round":1,"acked":1144,"ackedAtKill":1144,"inflight":16,"persisted":1148,"lostAcked":0,"persistedButUnacked":4}
OBSERVE c_round_2: {"round":2,"acked":1709,"ackedAtKill":1709,"inflight":16,"persisted":1711,"lostAcked":0,"persistedButUnacked":2}
OBSERVE c_round_3: {"round":3,"acked":2415,"ackedAtKill":2413,"inflight":16,"persisted":2420,"lostAcked":0,"persistedButUnacked":5}
OBSERVE c_round_4: {"round":4,"acked":3093,"ackedAtKill":3093,"inflight":16,"persisted":3099,"lostAcked":0,"persistedButUnacked":6}
OBSERVE c_acked_writes_lost_total: 0
OBSERVE c_never_sent_rows_found_total: 0
== durability below the process: fsync on commit?
OBSERVE pragma_synchronous_from_inside_do: {"error":"Error: not authorized: SQLITE_AUTH"}
OBSERVE fsync_files_during_acked_writes: ["data/do/m0-1-store/<id>.sqlite-wal"]
OBSERVE write_responses_preceded_by_fsync: 20/20
OBSERVE files_in_do_dir: ["<id>.sqlite","metadata.sqlite"]
OBSERVE checks: {"capnp_a_SIGTERM":true,"capnp_a_SIGKILL":true,"capnp_b_alarm-future":true,"capnp_b_alarm-overdue":true,"wrangler_a_SIGTERM":true,"wrangler_a_SIGKILL":true,"wrangler_b_alarm-future":true,"wrangler_b_alarm-overdue":true,"c":true,"fsync_before_ack":true}
VERDICT: PASS bare workerd + localDisk keeps sql.exec data and alarms across SIGTERM/SIGKILL restarts; no acked write lost under kill -9 (Linux only)
```

### Reading the numbers

- **Cold start.** Across five runs, the median time to the first DO SQL response was 21.6 to 28.6 ms with a warm page cache (n=10 per run), and 70 to 83 ms right after dropping the page cache (n=3 per run, four runs). `workerd --version` alone takes about 9 ms, so roughly 9 ms of the warm start is exec and dynamic loading of the 151 MiB binary. The rest (V8 start, config parse, Worker compile) was not profiled. The 48 to 76 ms maxima are one outlier out of 10 in each run. I did not check which iteration they were.
- **Memory.** RSS is about 51 MiB at idle, but `Pss_Anon` is about 9 MiB. Most of the RSS is file-backed pages of the binary, which the kernel can drop and other workerd processes share. RSS did not change between 2 s and 15 s idle, so the 10 s DO eviction did not release anything measurable.
- **(b) lateness.** A future alarm fired 3 to 5 ms after its scheduled time. An overdue alarm fired 21 to 30 ms after the restart was spawned, which is right after the socket starts listening. Its lateness equals the downtime. Each alarm fired exactly once.
- **(c) semantics.** Every acknowledged write was on disk in all 20 rounds over four runs (38,145 acked writes, 0 lost). Up to 8 rows per round were on disk without the client seeing the response. Those requests were in flight at the kill. The client must treat an unacknowledged write as unknown and retry it idempotently.
- **Below the process.** `kill -9` only proves that writes reached the OS. The strace probe shows more. Each acknowledged write called `fsync` on the DO's `.sqlite-wal` before workerd wrote the HTTP response. So on Linux an ack means the kernel reported the WAL as flushed to the device. Power loss was not tested.

## Verdict

**PASS on Linux x86_64** for (a), (b) and (c), with both the capnp config and `wrangler.jsonc`.

- (a) PASS. 100 of 100 rows survived SIGTERM and SIGKILL, read both through the DO and directly from the SQLite file.
- (b) PASS. An alarm due after the restart fired on time. An alarm that fell due while workerd was down fired about 23 ms after start, with no request to the DO.
- (c) PASS. 0 acknowledged writes lost under `kill -9`, and `fsync` precedes every ack.

**Not tested.** macOS (darwin-arm64, darwin-64), Windows (windows-64) and linux-arm64. The binaries exist on npm but nothing here ran them. Power-loss durability was not tested.

## Surprises

1. `localDisk` is still annotated `EXPERIMENTAL; SUBJECT TO BACKWARDS-INCOMPATIBLE CHANGE` in `workerd.capnp`, but workerd does not gate it behind `--experimental` and printed nothing to stderr. The risk is a future format or config change, not a runtime switch.
2. Alarms live in a separate per-namespace `metadata.sqlite` (table `_cf_ALARM`: `actor_id`, `scheduled_time`, `actor_name`), not in the object's own `<id>.sqlite`. Copying one object's file does not carry its alarm.
3. This workerd version serves `wrangler.jsonc` directly and bundles `main` with esbuild unless `no_bundle` is set. Its defaults are dev-style. It listens on `localhost:8787` and writes under `.wrangler/state/workerd`. It also creates the empty `.wrangler/state/workerd` directory next to the config even when `-d` points storage elsewhere.
4. A `-d` override to a directory that does not exist fails with `Directory named "m0-1-do-storage" not found`, followed by a misleading `that service is not a local disk service`. The sidecar must create the app data directory before it starts workerd.
5. The npm binary ships unstripped. `strip` takes it from 151.2 MiB to 108.2 MiB and it still runs. xz brings the stripped binary to 25.8 MiB.
6. `PRAGMA` statements from `sql.exec` fail with `SQLITE_AUTH`. The app cannot read or set `synchronous`, so durability depends on workerd's own choice, which strace showed to be an fsync per commit on Linux.
7. This version has a `cluster` config (`--experimental`) in which instances that share an S3 bucket own Durable Objects through a lease with an ownership epoch. It was not tested here. It overlaps with spike 4.
8. During exploration, before the harness passed `-s`, one manual `workerd serve wrangler.jsonc` bound `localhost:8787` for about 5 seconds. That port is outside this spike's range. `run.sh` uses only 8781 and 8782.

## What this changes in the architecture doc

- §3 constraint "workerd `localDisk` is marked experimental [verify: durability, alarms after restart, Windows]". Durability and alarms after restart are verified on Linux (this spike). It needs no flag. Windows and macOS remain unverified. On macOS, a plain `fsync` does not flush the drive's write cache the way `F_FULLFSYNC` does. Whether workerd's macOS build uses `F_FULLFSYNC` is unknown, so the macOS run should repeat the strace-style probe with `dtruss` or `fs_usage` (not measured here).
- §3.1 `exportSnapshot` and migration. An object's alarm is not in its own SQLite file, so a snapshot must record the pending alarm (from `getAlarm()`) and the importer must call `setAlarm` again.
- §3 "configured with `wrangler.jsonc`". The sidecar can start workerd straight from `wrangler.jsonc` with `-s` for the port and `-d <name>-do-storage=<app data dir>`, without a capnp file. Dropping the generated capnp step is an option, but the wrangler path has dev-style defaults to override on every start.
- Sidecar sizing. Plan for about 108 MiB stripped on disk, about 26 MiB compressed in the installer, about 9 MiB of private memory at idle, and a 20 to 80 ms cold start (all Linux x86_64).
- Spike 4 should check workerd's built-in `cluster` mode before it builds lease fencing by hand.
