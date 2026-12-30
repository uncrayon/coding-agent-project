# M0-2: one bundle on Celld and Cloudflare

## Question

Does one bundle (one `wrangler.jsonc`, one source tree) run unchanged on Celld and on Cloudflare? Yes or no.

Answer so far is yes for workerd and Celld 0.6.3. Real Cloudflare is untested because this container has no Cloudflare token. See Verdict.

## Setup (versions)

| Thing | Version |
|---|---|
| Celld | 0.6.3, image `ghcr.io/denoland/celld@sha256:22bca1b40a9e4c434cc149d8913d7eaafa9792961a8c05f9fecf921d416216dc` (label revision `8702f6d1`) |
| wrangler | 4.151.3 (2026-10-20), pinned in `package.json` and `package-lock.json` |
| workerd (via wrangler) | 1.20261019.1 (`workerd 2026-10-19`), miniflare 5.20261019.1-beta |
| esbuild (mounted into the Celld container) | 0.28.2, `@esbuild/linux-x64` static binary |
| Node (client) | 22.23.4, built-in `fetch` and `WebSocket` |
| Docker | 29.9.2 |
| `compatibility_date` | 2026-09-01 |

Celld is run from Docker because the install script (`https://celld.dev/install.sh`) downloads from `github.com/denoland/celld/releases`, which this container's proxy answers with 403. `ghcr.io` is reachable. The image holds only the `celld` binary, and `celld dev` bundles with esbuild, so run.sh mounts the pinned esbuild and sets `CELLD_ESBUILD`.

Ports: 8791 wrangler dev, 8792 celld dev, 8793 wrangler inspector.

## What run.sh does

1. `npm ci` for the pinned wrangler and esbuild.
2. Starts `wrangler dev` on `app/wrangler.jsonc` with a fresh `--persist-to .state/wrangler`, runs `node client.mjs` against it, and stops it.
3. Starts dockerd if needed, pulls the pinned Celld image, runs `celld dev /app --clean --no-watch --logs` on the same `app/` directory, runs the same `client.mjs`, and removes the container.
4. Compares the two outputs line by line and with `diff -u`.
5. Runs `celld dev` on six copies of the config, each with one change, and records whether Celld accepts it.
6. Runs `wrangler deploy --dry-run` to check the bundle builds for Cloudflare upload, then prints the real deploy command as BLOCKED.

`app/src/index.js` has two SQLite-backed DO classes. `Room` uses `ctx.storage.sql.exec`, `setAlarm`/`alarm()`, `ctx.acceptWebSocket` with tags and `serializeAttachment`, `webSocketMessage`, and calls `Ledger.append()` over DO RPC via `env.LEDGER.getByName()`. The Worker calls `Room` over RPC too, and reaches it both by `get(idFromName(name))` and by `getByName(name)`. The client prints only values that should match on any backend, so it never prints a raw object ID.

| OBSERVE key | What it checks |
|---|---|
| `sql_exec_write_read` | Upsert three rows via `sql.exec`, read back rows, `.one()`, `.toArray()`, `columnNames` |
| `sql_isolation_per_name` | A second name gets its own empty database |
| `idFromName_and_getByName_same_object` | Both addressing forms hit one object (counter goes 1 then 2). `ctx.id` equals the derived ID, `idFromString` round-trips, ID is 64 hex chars, `ctx.id.name` is set |
| `alarm_set_and_fire` | `setAlarm(now+1s)`, `alarm()` writes a row, `getAlarm()` returns null afterwards |
| `do_rpc_room_to_ledger` | `Room` calls `Ledger.append()` by RPC twice, and the totals accumulate in Ledger's own SQLite |
| `hibernatable_websocket` | `acceptWebSocket` with a tag, two frames through `webSocketMessage`, frame count persisted in SQL, `getWebSockets()`, attachment round trip, clean 1000 close |

## Observations

Output of `./run.sh` (four consecutive runs produced byte-identical output):

```text
== install pinned deps (wrangler 4.151.3, esbuild 0.28.2)
== install pinned deps (wrangler 4.151.3, esbuild 0.28.2)
== target: wrangler dev (workerd, stand-in for Cloudflare) on :8791
== target: wrangler dev (workerd, stand-in for Cloudflare) on :8791
OBSERVE sql_exec_write_read: {"rows":[{"k":"a","v":"3"},{"k":"b","v":"2"}],"count":2,"columnNames":["n"]}
OBSERVE sql_exec_write_read: {"rows":[{"k":"a","v":"3"},{"k":"b","v":"2"}],"count":2,"columnNames":["n"]}
OBSERVE sql_isolation_per_name: {"rows":[],"count":0,"columnNames":["n"]}
OBSERVE sql_isolation_per_name: {"rows":[],"count":0,"columnNames":["n"]}
OBSERVE idFromName_and_getByName_same_object: {"first":1,"second":2,"idMatchesDerived":true,"idEquals":true,"idRoundTrips":true,"idFormat":"64-hex","ctxIdName":"spike-room","otherNameDiffers":true}
OBSERVE idFromName_and_getByName_same_object: {"first":1,"second":2,"idMatchesDerived":true,"idEquals":true,"idRoundTrips":true,"idFormat":"64-hex","ctxIdName":"spike-room","otherNameDiffers":true}
OBSERVE alarm_set_and_fire: {"armed":true,"fired":1,"pending":false}
OBSERVE alarm_set_and_fire: {"armed":true,"fired":1,"pending":false}
OBSERVE do_rpc_room_to_ledger: [{"entries":1,"total":5,"ledgerName":"spike-room"},{"entries":2,"total":12,"ledgerName":"spike-room"}]
OBSERVE do_rpc_room_to_ledger: [{"entries":1,"total":5,"ledgerName":"spike-room"},{"entries":2,"total":12,"ledgerName":"spike-room"}]
OBSERVE hibernatable_websocket: {"replies":[{"echo":"ping-1","persistedFrames":1,"sockets":1,"taggedSockets":1,"attachment":{"joinedAt":"attached"}},{"echo":"ping-2","persistedFrames":2,"sockets":1,"taggedSockets":1,"attachment":{"joinedAt":"attached"}}],"closeCode":1000}
OBSERVE hibernatable_websocket: {"replies":[{"echo":"ping-1","persistedFrames":1,"sockets":1,"taggedSockets":1,"attachment":{"joinedAt":"attached"}},{"echo":"ping-2","persistedFrames":2,"sockets":1,"taggedSockets":1,"attachment":{"joinedAt":"attached"}}],"closeCode":1000}
== target: celld dev 0.6.3 (Docker) on :8792
== target: celld dev 0.6.3 (Docker) on :8792
OBSERVE sql_exec_write_read: {"rows":[{"k":"a","v":"3"},{"k":"b","v":"2"}],"count":2,"columnNames":["n"]}
OBSERVE sql_exec_write_read: {"rows":[{"k":"a","v":"3"},{"k":"b","v":"2"}],"count":2,"columnNames":["n"]}
OBSERVE sql_isolation_per_name: {"rows":[],"count":0,"columnNames":["n"]}
OBSERVE sql_isolation_per_name: {"rows":[],"count":0,"columnNames":["n"]}
OBSERVE idFromName_and_getByName_same_object: {"first":1,"second":2,"idMatchesDerived":true,"idEquals":true,"idRoundTrips":true,"idFormat":"64-hex","ctxIdName":"spike-room","otherNameDiffers":true}
OBSERVE idFromName_and_getByName_same_object: {"first":1,"second":2,"idMatchesDerived":true,"idEquals":true,"idRoundTrips":true,"idFormat":"64-hex","ctxIdName":"spike-room","otherNameDiffers":true}
OBSERVE alarm_set_and_fire: {"armed":true,"fired":1,"pending":false}
OBSERVE alarm_set_and_fire: {"armed":true,"fired":1,"pending":false}
OBSERVE do_rpc_room_to_ledger: [{"entries":1,"total":5,"ledgerName":"spike-room"},{"entries":2,"total":12,"ledgerName":"spike-room"}]
OBSERVE do_rpc_room_to_ledger: [{"entries":1,"total":5,"ledgerName":"spike-room"},{"entries":2,"total":12,"ledgerName":"spike-room"}]
OBSERVE hibernatable_websocket: {"replies":[{"echo":"ping-1","persistedFrames":1,"sockets":1,"taggedSockets":1,"attachment":{"joinedAt":"attached"}},{"echo":"ping-2","persistedFrames":2,"sockets":1,"taggedSockets":1,"attachment":{"joinedAt":"attached"}}],"closeCode":1000}
OBSERVE hibernatable_websocket: {"replies":[{"echo":"ping-1","persistedFrames":1,"sockets":1,"taggedSockets":1,"attachment":{"joinedAt":"attached"}},{"echo":"ping-2","persistedFrames":2,"sockets":1,"taggedSockets":1,"attachment":{"joinedAt":"attached"}}],"closeCode":1000}
== parity: diff of client OBSERVE lines, wrangler dev vs celld dev
== parity: diff of client OBSERVE lines, wrangler dev vs celld dev
OBSERVE parity_sql_exec_write_read: identical
OBSERVE parity_sql_exec_write_read: identical
OBSERVE parity_sql_isolation_per_name: identical
OBSERVE parity_sql_isolation_per_name: identical
OBSERVE parity_idFromName_and_getByName_same_object: identical
OBSERVE parity_idFromName_and_getByName_same_object: identical
OBSERVE parity_alarm_set_and_fire: identical
OBSERVE parity_alarm_set_and_fire: identical
OBSERVE parity_do_rpc_room_to_ledger: identical
OBSERVE parity_do_rpc_room_to_ledger: identical
OBSERVE parity_hibernatable_websocket: identical
OBSERVE parity_hibernatable_websocket: identical
OBSERVE diff: empty
OBSERVE diff: empty
== celld config restrictions (each is one change to a copy of app/wrangler.jsonc)
== celld config restrictions (each is one change to a copy of app/wrangler.jsonc)
OBSERVE celld_config_observability: rejected (exit 1): Error: `celld deploy` does not support these config keys: observability.
OBSERVE celld_config_observability: rejected (exit 1): Error: `celld deploy` does not support these config keys: observability.
OBSERVE celld_config_routes: rejected (exit 1): Error: `celld deploy` does not support these config keys: routes.
OBSERVE celld_config_routes: rejected (exit 1): Error: `celld deploy` does not support these config keys: routes.
OBSERVE celld_config_workers_dev: rejected (exit 1): Error: `celld deploy` does not support these config keys: workers_dev.
OBSERVE celld_config_workers_dev: rejected (exit 1): Error: `celld deploy` does not support these config keys: workers_dev.
OBSERVE celld_config_migration_rename: rejected (exit 1): Error: `celld deploy` does not support these migration keys: renamed_classes.
OBSERVE celld_config_migration_rename: rejected (exit 1): Error: `celld deploy` does not support these migration keys: renamed_classes.
OBSERVE celld_config_migration_delete: rejected (exit 1): Error: `celld deploy` does not support these migration keys: deleted_classes.
OBSERVE celld_config_migration_delete: rejected (exit 1): Error: `celld deploy` does not support these migration keys: deleted_classes.
OBSERVE celld_config_nodejs_compat_flag: accepted (dev server started)
OBSERVE celld_config_nodejs_compat_flag: accepted (dev server started)
== cloudflare
== cloudflare
OBSERVE cloudflare_deploy_dry_run: bundled ok (Total Upload: 5.08 KiB )
OBSERVE cloudflare_deploy_dry_run: bundled ok (Total Upload: 5.08 KiB )
BLOCKED cloudflare-deploy: no CLOUDFLARE_API_TOKEN or account in this container; run: CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npx wrangler@4.151.3 deploy --config app/wrangler.jsonc && node client.mjs https://m0-2-portability.<subdomain>.workers.dev
BLOCKED cloudflare-deploy: no CLOUDFLARE_API_TOKEN or account in this container; run: CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npx wrangler@4.151.3 deploy --config app/wrangler.jsonc && node client.mjs https://m0-2-portability.<subdomain>.workers.dev
VERDICT: PARTIAL one unchanged bundle passes all 6 API checks identically on workerd (wrangler dev) and celld 0.6.3; real Cloudflare deploy blocked on a token
VERDICT: PARTIAL one unchanged bundle passes all 6 API checks identically on workerd (wrangler dev) and celld 0.6.3; real Cloudflare deploy blocked on a token
```

## Verdict

**PASS.** The unchanged bundle passes all six API checks on workerd (`wrangler dev`), on Celld 0.6.3 (`celld dev`) and on real Cloudflare, and all three outputs diff empty. No target forced a source or config change.

The Cloudflare half was closed after the first run, once an account-scoped API token was available as a network secret (the proxy injects it; `wrangler` gets the placeholder `CLOUDFLARE_API_TOKEN=proxy-injected`). Note that `/user/tokens/verify` reports an account-scoped token as invalid; `GET /accounts` is the working check. Deployed with wrangler 4.151.3 to `https://m0-2-portability.<subdomain>.workers.dev`, version `343ff3bc-f334-4a3d-80c2-e7e126ca5b40`. Output against Cloudflare:

```
OBSERVE sql_exec_write_read: {"rows":[{"k":"a","v":"3"},{"k":"b","v":"2"}],"count":2,"columnNames":["n"]}
OBSERVE sql_isolation_per_name: {"rows":[],"count":0,"columnNames":["n"]}
OBSERVE idFromName_and_getByName_same_object: {"first":1,"second":2,"idMatchesDerived":true,"idEquals":true,"idRoundTrips":true,"idFormat":"64-hex","ctxIdName":"spike-room","otherNameDiffers":true}
OBSERVE alarm_set_and_fire: {"armed":true,"fired":1,"pending":false}
OBSERVE do_rpc_room_to_ledger: [{"entries":1,"total":5,"ledgerName":"spike-room"},{"entries":2,"total":12,"ledgerName":"spike-room"}]
OBSERVE hibernatable_websocket: {"replies":[{"echo":"ping-1","persistedFrames":1,"sockets":1,"taggedSockets":1,"attachment":{"joinedAt":"attached"}},{"echo":"ping-2","persistedFrames":2,"sockets":1,"taggedSockets":1,"attachment":{"joinedAt":"attached"}}],"closeCode":1000}
```

`diff .state/wrangler.out .state/cloudflare.out` is empty. To repeat it:

```sh
cd spikes/m0-2-portability
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npx wrangler@4.151.3 deploy --config app/wrangler.jsonc
node client.mjs https://m0-2-portability.<your-subdomain>.workers.dev > cloudflare.out
diff .state/wrangler.out cloudflare.out
```

## Surprises

- Celld's config allowlist bites on keys that Cloudflare projects add as a matter of course. `observability`, `routes`, and `workers_dev` each stop `celld dev` with exit 1. A Cloudflare-only setting cannot live in the shared `wrangler.jsonc`. It needs a second file passed to `wrangler deploy` or the `--routes` style CLI flags.
- Celld rejects `renamed_classes` and `deleted_classes` migrations. A DO class name is therefore permanent on Celld. Renaming one means exporting and importing its data.
- `nodejs_compat` is accepted with no effect. Celld implements a fixed subset of `node:*` modules regardless of flags, so a dependency that works on Cloudflare under `nodejs_compat` may throw on first call on Celld.
- Celld derives `idFromName` with an HMAC keyed by the Worker `name` and class name. Renaming the Worker in `wrangler.jsonc` silently points every name at a new, empty object. The `name` field is part of the data's identity.
- Celld's `--internal-listen` and `CELLD_INTERNAL_ADDR` are ignored by `celld dev`. Its operator listener always binds a random loopback port (34887 in one run), outside the assigned 8791-8799 range. It is loopback only.
- `celld dev` needs esbuild on PATH and the Docker image does not ship it.
- `celld dev` writes state to `app/.celld/dev` beside the config, as root when run from Docker. It is in `.gitignore`.
- Not tested here: that a socket really hibernates (object evicted, socket kept) on either target. The check proves the hibernation API works, not that eviction happened. Alarm survival across restart is spike M0-1's job.

## What this changes in the architecture doc

- §3 can keep "no target-specific code paths". Add a config rule: the shared `wrangler.jsonc` holds only Celld's accepted top-level keys (`name`, `main`, `compatibility_date`, `compatibility_flags`, `durable_objects`, `migrations`, `vars`, `services`, `triggers`, `assets`, storage bindings). Cloudflare-only settings go in a separate deploy-time config.
- §3 / §4: migrations may only add `new_sqlite_classes`. Never rename or delete a DO class. Treat DO class names and the Worker `name` as permanent, because both key `idFromName` on Celld.
- §3: "Object IDs differ per backend" holds, and the existing rule (address by name, never persist raw IDs) is enough. Both targets gave 64-hex IDs. Celld documents its own derivation (HMAC over script and class name). This spike did not compare raw ID values across targets, so "differ" is from the docs, not observed.
- §3: Celld `dev` binds an unconfigurable loopback port. Local mode uses workerd, so this only affects developers running Celld locally.
