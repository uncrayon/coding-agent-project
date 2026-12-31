# Architecture (draft v0.5)

Status: proposal. Nothing here is implemented yet. Items marked **[verify]** are
assumptions to confirm with a spike before we build on them. Items marked
**[open]** are undecided.

Changes in v0.5: M0 spike results folded in (§3, §3.1, §12).

Changes in v0.4: OpenAI's Pando incorporated (§7.1); "baby Pando" `repo`
remote in the control plane replaces `changeset-log`; provenance and rewind
via plain git commits with trailers (§7.2); git remote URL as the seam for
future source-control systems; spike M0.5.

Changes in v0.3: we compete with `dsh` at the orchestration layer (§6.1);
lessons from Anthropic's Scion and Zed's DeltaDB (§7.1).

Changes in v0.2: high-level mode redefined; new promise "adapts as the tech
moves"; desktop node generalised to N execution nodes; replication replaces
one-shot migration as the core mechanism; DeepSeek Harness (`dsh`) added as a
harness; per-provider auth policy; native + cross-harness sub-agents with model
and effort; spawn briefs; swarm protocol (§8) with validators and pings;
workspaces (git, GitHub, Dolt, containers) as pluggable providers.

---

## 1. What this is

A desktop app (Tauri; macOS, Windows, Linux) plus a durable control plane that
lets one person run **any agent harness with any model**, on any of their
machines, from desktop or phone, with **one** set of skills, MCP servers and
instructions shared across all of them, and with every prompt, tool call and
decision visible and replayable.

Two modes over the same engine and the same event log:

- **Low level**: choose harness × model × effort, inspect raw events, edit
  skills/MCP, permissions, budgets, swarm shape.
- **High level**: say what you want done and get it done fast and well. It is
  for non-technical users **and** for technical users who want speed. It is a
  fast lane, not a simplified toy. Every high-level view can be opened into its
  low-level detail in one click.

### Principles

1. **Harnesses own their auth** unless the provider sanctions sharing (§6.2).
   **Dated note, 2026-11-11.** M5.2: the ChatGPT plan is held by the node's
   broker (§6.2).
2. **Nothing hidden from the human; need-to-know for agents.** The human can
   see every event. Each agent's context gets only what it needs (§8.1).
3. **Spend as little human attention as possible.** The system asks a person
   only when someone must act or can use a result. (Borrowed from
   `dsh-superagent`.)
4. **Narrow interfaces, swappable parts.** Harness, model, workspace, execution
   node, storage backend and validator are plugins behind small interfaces, so
   new tech is adopted by adding a provider, not by rewriting the core.

### The promise (what we are judged on)

1. **One config, every harness.** Skills, MCP servers, instructions and
   permissions defined once, compiled into each harness's native format.
2. **Nothing hidden.** Every session is an append-only event log; every model
   call, tool call, spawn, message, validation and approval is in it.
3. **Nothing lost.** State lives in Durable Objects and replicates; a crash, a
   sleeping laptop or a move to a server does not lose work.
4. **Runs where you want.** The same control-plane code runs locally, on your
   own server (Celld) or on Cloudflare; agents run on any of your machines.
5. **Adapts as the tech moves.** New harnesses, models and workspace tools
   (worktrees, Dolt, Scion-style containers, …) plug in without breaking
   existing sessions (§7).

### Non-goals

- Extracting subscription tokens from a provider that forbids it (Anthropic).
- Bundling proprietary harness binaries (e.g. Claude Code). Users install them;
  we detect and drive them.

---

## 2. Topology

```
            ┌──────────── Clients ────────────┐
            │  Desktop UI · Phone (PWA)       │
            └───────────────┬─────────────────┘
                            │ HTTPS + WebSocket
 ┌──────────────────────────▼──────────────────────────────┐
 │ CONTROL PLANE (primary)        local | self-host | cloud │
 │  UserDO · SessionDO · SwarmDO · TaskBoardDO · TopicDO    │
 │  NodeDO · RegistryDO · WorkspaceDO                       │
 │  validators (deterministic) in the message path          │
 └───────┬───────────────────────────────▲─────────────────┘
         │ log replication (continuous)  │ outbound WebSockets
 ┌───────▼────────┐              ┌───────┴────────────────────────────┐
 │ CONTROL PLANE  │              │ EXECUTION NODES (same Rust binary)  │
 │ (replica)      │              │  node 1: laptop (Tauri app)         │
 │ e.g. cloud copy│              │  node 2: EC2 / VPS / home server    │
 └────────────────┘              │  node N: …  (headless)              │
                                 │  harness supervisor (ACP) · model   │
                                 │  gateway · MCP hub · skills compiler│
                                 │  workspace providers · CUA manager  │
                                 └─────────────────────────────────────┘
```

- **Clients** talk only to the control plane.
- **Execution nodes** are the only things that run code, touch files or
  control a screen. Durable Objects cannot spawn processes, so this split is
  forced. The desktop app is just the node that also has a UI; the same binary
  runs headless on a server.
- **One agent tree can span nodes**: the main agent on the laptop, a sub-agent
  on an EC2 node. Messages between them go through the control plane, never
  node to node.
- **Laptop asleep:** work assigned to it queues in its `NodeDO`, or, if the
  user allows, moves to another online node that has the required harness and
  workspace.

**M4 decision.** Placement is one rule table in `placement.ts`: a session with `node: null` and every spawn go to an online node that lists the harness ready, the workspace provider and the model, inside the tree's machine allow-list (`nodes`, default the root's node), which stands in for §10's cross-node approval; a `placement` event records the choice and why each other node was ineligible. Work for an offline node queues; with `on_offline: move` it moves to another capable node after `move_after_ms` (10 s to 1 h, default 60 s), but only if no job for it ever went out.

---

## 3. Control plane: one bundle, three targets

All control-plane code uses the **standard Workers + Durable Objects API**
(SQLite storage, alarms, hibernatable WebSockets, RPC), configured with
`wrangler.jsonc`. No target-specific code paths inside DO classes.

| Target | Runtime | Storage | Use |
|---|---|---|---|
| **Local** | `workerd` shipped as a Tauri sidecar | `durableObjectStorage: localDisk` in the app data dir | Default. Works offline. |
| **Self-host** | Celld (Deno, Apache-2.0, beta) | Per-cell SQLite replicated to your bucket (S3/R2/GCS/Azure) | Your server; phone access without Cloudflare. |
| **Cloud** | Cloudflare Workers + DOs | Cloudflare | Zero-ops remote. |

Constraints:

- **workerd `localDisk`** is still marked experimental in the schema but needs
  no flag. M0-1 (Linux) showed data and alarms survive SIGTERM and SIGKILL, and
  0 of 38,145 acknowledged writes were lost under `kill -9` (the WAL is fsynced
  before each ack). macOS and Windows binaries exist but are untested.
  Alarms live in a separate `metadata.sqlite`; snapshots must carry it.
- **Shared config stays minimal** (M0-2): Celld rejects Cloudflare-only keys
  (`observability`, `routes`, `workers_dev`) and class rename/delete
  migrations. **DO class names and the Worker name are permanent**: the Worker
  name keys `idFromName` on Celld.
- **Celld**: beta (v0.6.x), no Windows, plaintext peer traffic (private network
  or Tailscale only), 30 s transaction cap, no jurisdictions.
- **Object IDs differ per backend.** Rule: address every DO by name
  (`idFromName` / `getByName`); never persist raw IDs.
- **Local mode + phone** needs Tailscale or a Cloudflare Tunnel in front of
  local workerd, or a replica in the cloud that the phone talks to.

**M4 decision.** One `dist/worker.js` runs on local workerd, Cloudflare (`alethio-dev`, deployed by `agentctl deploy cloudflare`, the module's SHA-256 checked against the local file) and Celld; Cloudflare-only settings are deploy flags. Local workerd reaches other deployments only through `ALETHIO_OUTBOUND_VIA` (the egress relay), since workerd has no outbound network of its own. Celld runs the bundle as an async replica only: it cannot index a push (`inflateSync` lacks `info`), it takes bindings from `vars` alone (so its replication secret sits in its `wrangler.jsonc`), and its Litestream tables (`_litestream_*`) are internal, like `sqlite_*` and `_cf_*`. When Cloudflare's free-tier row quota is spent, the acceptance run's `--skip-cf` puts a second workerd with its outbound closed in Cloudflare's place and reports the Cloudflare legs as `INCONCLUSIVE quota`.

### 3.1 Event sourcing → replication → migration

The append-only event log is the source of truth; every other table in a DO
is a projection rebuilt from it. That makes three features one mechanism:

1. **Replication.** A primary ships each object's new log entries (by `seq`) to
   one or more replicas (e.g. local primary → cloud copy, "node_1_copy" in the
   sketch). Replicas are read-only and can serve the phone.
2. **Failover / hand-off.** Exactly one primary per object at a time, enforced
   by an epoch number (fencing); writes carrying an old epoch are rejected.
   Validated in M0-4, which changed four things:
   - **The user's explicit `promote` hands out epochs.** Time-based leases
     (held by a third node or by the replica) stopped laptop writes 0.7 s
     after the holder vanished, which breaks offline use. Failover is
     therefore never automatic. Default is a planned **hand-off** (0 writes
     lost, 17–43 ms write pause); **force-promote** only when the old primary
     is unreachable.
   - Each epoch starts with an `epoch` marker event, so replicas learn the
     new epoch even when there is nothing else to ship.
   - Epoch numbers include the node index, so two simultaneous promotes
     cannot both win.
   - After a force-promote, the old primary may still ack writes until it
     meets the new epoch; on rejoin it **parks and re-sends** them by event
     id (none lost, order changes). Objects that need strict order, such as
     `TaskBoardDO` claims, ack only after replication (0 parked writes).
3. **Migration** = replicate everything, then promote the destination. A
   one-off `exportSnapshot`/`importSnapshot` per DO still exists for
   bootstrapping and backups.

`UserDO` keeps a registry of every object name it created, because DOs cannot
be enumerated. Each DO keeps a `schema_version` and migrates forward on wake.
`agentctl replicate | promote | migrate` drives this. Replication is tested in
CI from M1.

Point-in-time restore: Cloudflare's SQLite DOs offer bookmarks for time travel;
Celld and workerd [verify]. Our own guarantee comes from the event log, not
from the backend.

**M4 decision.** §3.1 amended: replication ships each object's replication log by `seq`, made of captured row changes (SQLite triggers writing `put`/`del` per table, `$hex`/`$real`/`$int` for values JSON cannot carry) plus the command that caused them, hashed as a JCS chain. Non-event tables are no longer projections rebuilt from the domain log; the domain event log stays the user's record and the source of `eid` idempotency. A class table (`repl/classes.ts`) names each class's local tables, its resend adapters and what it re-derives on promotion.

**M4 decision.** The promotion unit is the user's whole object set (UserDO's `objects` registry: sessions, swarms, boards, topics, repos, the registry). A planned hand-off runs fence (every object stops taking writes), drain (every object's log acked by the target), assume (UserDO last); links between deployments are measured with `hello` probes per pair, and a deployment never needs a link back from Cloudflare.

**M4 decision.** Hand-off is asked of the primary; force-promote is asked of the sync replica, only after the primary has been silent for `ALETHIO_FORCE_AFTER_MS`, and only with the replica's lag acknowledged by number. Epochs are `(floor(seen / 16) + 1) * 16 + index`, so each epoch names its deployment, and each starts with an epoch marker.

**M4 decision.** A deposed primary does park-and-resend: every entry after the agreed `seq` goes to `repl_quarantine`, and its command is re-sent to the new primary, which applies it once by its key (`applied` or `already_present`). Commands carrying secrets or bulk (A2A and source secrets, webhook bodies, pushes) store only an argument hash; they come back `not_resendable` and are listed for re-issue in the new primary's Replication view. `TaskBoardDO` claims, releases and contracts (and `RepoDO` ref updates) answer only after the sync replica holds them, so they are never parked as acked; unconfirmed after 5 s they answer `unknown_outcome`, the node's hub re-sends the call with the same id, and the board answers a repeated call id from its first result.

**M4 decision.** Replicas are read-only (409 `read_only` naming the primary); the phone reaches another deployment through a single-use login link (`#login=<ticket>`, sealed with `ALETHIO_SEAL_KEY`, bound to that deployment, nonce burned on first use), never by copying a cookie.

**M4 decision.** `NodeDO` is not replicated: it holds a deployment's live links and delivery cursors. A demoted primary sends every linked node `moved {to, url}`, and a replica answers a node's connect the same way, so nodes follow the primary without a welcome from it first. A welcome to a node whose hello names `endpoints` carries the deployment's id and the others' public URLs; a welcome received over the node's enrollment URL keeps that URL for the deployment. The target of a hand-off that has not assumed yet answers 4503 `not_yet` instead (it knows from its last pull that the primary drains towards it), so a node does not bounce between the two; a node backs off on a repeated `moved` all the same. An object with nothing to ship on a primary deposed by a force learns it from the next `attach` of the user's conf, whose newer epoch fences it.

**M4 decision.** Every replication message names its replication set (`set_<ulid>`, minted by the `UserDO` whose `replicate` creates the set) next to the epoch, because deployment ids and indexes are reused from one set to the next: neither `from` nor an epoch tells a member from a peer still running an earlier set (left by a wipe, a re-setup, a migration). An object belongs to the set of its last `attach`; a request of any other set, and any request to an object nothing attached yet, answers `409 wrong_set` and changes no epoch, role, log or peer state. Epochs fence primaries inside a set, and a hand-off, a migration or a force keeps the set. A new member learns the id from `join`; a `join` to a deployment bound to another set is refused (`409 in_another_set`), so one call never discards another set's data. An attach to another set drops what the object held, except an object's rows written before any attach on the deployment the set names primary (the user's data from before replication). A wipe deletes the binding with the rest, and the wiped deployment comes back through `replicate`. Every peer of an object reports why its last exchange did not move it forward (`last_error`), and a deployment's status shows the first such error. The M4 plan's §1.2 "Replication set identity" has the shapes and rules.

---

## 4. Durable Objects

| DO | Name | Holds |
|---|---|---|
| `UserDO` | `user:<id>` | Profile, enrolled devices and nodes, object registry, global budgets. |
| `SessionDO` | `session:<ulid>` | One agent run (main or sub-agent): event log, inbox, parent/children links, budget counters, A2A task state, lease epoch. |
| `SwarmDO` | `swarm:<root-session>` | One task tree: budgets, depth/fan-out limits, roster, waits-for graph (deadlock detection), stuck detection. |
| `TaskBoardDO` | `board:<root-session>` | Shared task board; claims are compare-and-set, which is trivially correct because a DO handles one request at a time. Decisions and interface contracts. |
| `TopicDO` | `topic:<root>:<name>` | Pub/sub channel inside a swarm (e.g. `api-schema`, `build-status`). |
| `NodeDO` | `node:<id>` | Live connection to an execution node, capabilities (harnesses, workspaces, OS), job queue, heartbeat. |
| `WorkspaceDO` | `ws:<id>` | Workspace metadata: provider, branch/commit/Dolt branch, diffstat, checkpoints, PR links (§7). |
| `RegistryDO` | `registry:<user>` | Versioned skills, MCP servers, instructions, permission policies, agent profiles. Single source of truth. |

Event: `{seq, ts, epoch, session, actor, type, payload, causation_id}` where
`type` ∈ `prompt | model_call | message_chunk | tool_call | tool_result |
approval_request | approval | spawn | agent_message | ping | validation |
workspace | status | error`. Every UI (desktop, phone, high level) is a
projection of these events.

---

## 5. Execution node

A Rust binary: embedded in the Tauri app on desktops, headless on servers.

- **Connector**: outbound WebSocket to the control plane; node keypair;
  resumes from the last acknowledged `seq`.
- **Harness supervisor**: launches harnesses as subprocesses over **ACP**,
  translates ACP updates into events, and routes permission requests to the
  user (desktop or phone).
- **Model gateway**: local Anthropic- and OpenAI-compatible endpoints routing to
  any provider; harnesses are pointed at it. Every model call is logged.
- **Auth broker**: holds the ChatGPT grant on the node and adds the bearer
  at the gateway; harnesses never see a token. It holds OAuth logins only for
  providers that sanction third-party use (§6.2).
- **MCP hub**: the node is itself an MCP server; each harness has exactly one
  MCP entry, the hub. It proxies the user's real MCP servers, enforces
  permissions, logs every call, and serves our own tools (`agents.*`,
  `board.*`, `topic.*`, `workspace.*`).
- **Skills compiler**: renders `RegistryDO` skills, instructions and briefs
  into each harness's native layout (`.claude/skills`, `CLAUDE.md`,
  `AGENTS.md`, system-prompt flags, Pi/dsh config). Generated files are
  marked and never hand-edited.
- **Workspace providers** (§7) and **CUA manager** (cua; VM by default, host
  control only with explicit per-session opt-in and phone approval).

**M2 decision.** One loopback HTTP server per node carries both the model gateway and the MCP hub; a harness authenticates with a per-session token that lives as long as its process group and is revoked, not deleted, at the end of a turn. The gateway is pass-through (Anthropic Messages and OpenAI Responses, no translation) and prices calls itself in integer nano-USD; the hub runs only MCP servers whose launch hash the node's local user trusted.

**M5 decision.** The desktop shell runs workerd and the node through `alethio-node guard`, which makes itself a process-group leader, waits on its parent with a pidfd (kqueue on macOS) and kills its group when the parent dies, never with `PR_SET_PDEATHSIG`, so a sidecar does not die with a shell thread and outlives neither the shell nor a crash of it. Sidecar state changes only through one pure transition function with backoff, a give-up after 10 crashes in 2 minutes and health checks; everything lives under the OS app-data directory.

**M5 decision.** Harness probes retry: a 30 s first timeout, backoff 2 s to 5 minutes, at most 8 attempts; `hello` waits at most 15 s for the first round, so a warm start is ready at hello. Later transitions reach the control plane in a `capabilities` frame (after a welcome with `capability_updates`), or by one reconnect to an M4 control plane.

---

## 6. Harnesses, models, auth

### 6.1 Harness × model matrix (v0)

| Harness | How we drive it | Models |
|---|---|---|
| Claude Code | Zed's Claude Code ACP adapter | Claude via the user's own login, or any model via the gateway |
| Codex | `codex-acp` | OpenAI via ChatGPT login or API key; or gateway |
| Pi | community `pi-acp` over `pi --mode rpc`; MVP quality, pin a fork [open] | Any; Pi is multi-provider |
| DeepSeek Harness (`dsh`) | built-in ACP server (`dsh --profile acp`); MIT; developer preview with breaking changes | DeepSeek natively; others via its providers |
| OpenCode | built-in ACP server (`opencode acp --pure`, pinned 1.19.6, native binary per platform); MIT | Any gateway model with a provider key; no ChatGPT plan and no Claude login (its plan-route rows have not run, §6.2) |

Models as providers (not harnesses): DeepSeek's Anthropic-format API
(`api.deepseek.com/anthropic`) plugs into Claude Code via `ANTHROPIC_BASE_URL`;
it ignores `anthropic-beta`/`anthropic-version` and maps Claude model names to
its own. Harnesses tuned for one model family behave worse with others; the UI
says so.

`dsh` limitations over ACP: no transcript replay, forks or deletion. `dsh` has
its own sub-agents (including Claude Code and Codex children) and a team task
board; when it uses them, they count as **native** sub-agents for us (§8.2).

**Position relative to `dsh`: we compete, at the orchestration layer.**
`dsh` is one harness with a plugin platform around it (and it can host Claude
Code / Codex as its own sub-agents). We compete one level up: across
harnesses, machines and backends. `dsh` stays supported as a harness, because
supporting it costs one ACP adapter and makes us a superset.

Ideas taken from `dsh`, and how we go further:

| `dsh` idea | Ours, beyond it |
|---|---|
| Everything is a plugin (Cordis) | Same principle, but the plugin seams are *across* tools: harness, model, workspace, node, backend, validator (§1 principle 4). |
| Durable session log with derived projections | Same, but in Durable Objects that run locally, self-hosted or on Cloudflare, and replicate between them (§3.1). |
| Team task board with compare-and-set claims | Same, plus topics, budgets, deadlock/stuck detection, validators and pings, and members on different harnesses and machines (§8). |
| Sub-agents backed by Claude Code / Codex (results only, internals hidden from parent) | Cross-harness sub-agents whose full event logs are visible to the human, with profiles and briefs (§8.2–8.3). |
| Per-peer remote access policy | Device/node enrolment, phone approvals, per-action approval policy (§10). |
| Presets / profiles | Profiles compiled into *every* harness's native format (§5). |
| Sources (`dsh-superagent`: GitHub, chat open work items) | Sources as plugins feeding the high-level mode (§9). |

**Decided: no agent loop of our own.** We compete at the orchestration layer
and drive existing harnesses only. Revisit after M3 only if a concrete gap
appears that no harness fills.

`dsh-superagent-prototype` (research prototype, MIT) contributes ideas, not
code: **Sources** (GitHub, chat) that open work items, and the
minimal-attention principle.

**M2 decision.** Four harnesses ship, all on the gateway: Claude Code (`claude-agent-acp`), Codex (`codex-acp` 2.5.0, Responses API, `workspace-write`, repo `.codex/config.toml` refused), `dsh`, and Pi through upstream `pi-acp` 0.0.34, with model, effort, skills and its one MCP entry set in the session home's `~/.pi/agent/` files because `pi-acp` passes no flags to pi (P0 §6). Pi asks no approvals.


### 6.2 Auth policy per provider

| Provider | Third-party harness use of the subscription | Our behaviour |
|---|---|---|
| Anthropic | Forbidden; enforced | Only the official Claude Code binary uses the Claude login. Other harnesses use Claude via API key. |
| OpenAI (ChatGPT login) | Publicly encouraged by OpenAI staff; Pi and OpenCode support it; terms neither permit nor forbid it explicitly [verify current terms] | Pi has its own Sign in with ChatGPT registration. One ChatGPT sign-in, held by the node's broker, serves Codex, Pi and dsh through the gateway. OpenCode stays on API keys until its plan-route rows (M5.2 Phase 3, P0-C O5 and O-L) run against live ChatGPT. |
| API keys (any) | Allowed | Stored on the node, used by the gateway. |

Why a broker rather than copying the token file into each harness: OAuth
refresh tokens rotate. If two harnesses share a refresh token and one
refreshes, the other's copy can stop working. The broker is the single holder
and refresher. Tokens never leave the node.

**M2 decision.** The policy is a table in the node (`auth.rs`); only `gateway_api_key` launches. Provider keys are node secrets (`provider/<id>`) read only by the gateway; MCP secrets (`mcp/<server>/<VAR>`) only by the hub. Logins and the OAuth broker wait for M3+.

**Dated note, 2026-11-11.** M5.2 builds the broker for the ChatGPT plan only (`docs/M5.2-PLAN.md`). The node holds the grant and the gateway adds the bearer, so a harness never receives a token.

**Dated note, 2026-11-28.** The Claude plan is built, for Claude Code only, without a broker: the user's own `claude` signs in with Anthropic in Terminal and keeps its own credential; Alethio reads only `claude auth status` and holds nothing. Plan sessions run the user's `claude` with its real home and a hub-only token; gateway Claude Code sessions refuse to bill a plan. Decision, sources and the T3 Code comparison: `docs/CLAUDE-PLAN-LOGIN.md`.

**M5 decision.** The desktop bundle carries neither the Claude Code CLI nor the Claude Agent SDK (both under Anthropic's all-rights-reserved terms); `check-bundle.mjs` refuses their paths, their licence line and any unlisted executable. With the user's own supported `claude`, the shell fetches the pinned SDK tarball from the npm registry once, checks its sha512 and assembles the claude-code tree under app-data; the user's CLI runs through the gateway with a session home.

---

## 7. Workspaces (git, GitHub, Dolt, containers)

A **workspace** is where an agent's changes live. Agents never assume
"worktree"; they get a workspace from a provider behind one interface:

```
create(base) · fork(ws) · checkpoint(ws, msg) · diff(a, b)
merge(ws → target) · discard(ws) · describe(ws)
```

| Provider | What it isolates | Notes |
|---|---|---|
| `git-worktree` | Files, per agent branch | Default for code. |
| `github` | Remote branches, PRs, issues | Also a **Source**: issues and PR comments can open work; results come back as PRs. Uses the user's `gh` login on the node. |
| `dolt` | Versioned SQL data with branches and merges | For agents that change data. Runs as a service on a node; Dolt cannot run inside a DO. |
| `container` | Whole environment: container + worktree + credentials per agent (the pattern of Google's open-source Scion testbed) | Docker/Podman/Apple containers. |
| `vm` | Whole desktop (cua) | For computer use. |
| `delta` [verify] | Zed's DeltaDB: CRDT history where every edit is tied to the conversation that produced it | Beta; licence and embeddability not stated. Candidate provider, not a dependency. |
| `repo` | A standard git remote hosted **in the control plane** ("baby Pando", §7.2) | Any git client works. Shared by all nodes; survives a sleeping laptop; replicates. |

**The seam that keeps us ready.** Every git-based provider talks to *a git
remote URL*. Whether that remote is our `repo`, GitHub, or a future hosted
Pando/Scion-class service is configuration, not code. When those systems
become available, adopting one means pointing the URL elsewhere.

**Where the state lives.** Working copies and databases live on execution
nodes. Shared git history lives in the `repo` remote (and optionally mirrors to
GitHub). The control plane stores **metadata as events** in `WorkspaceDO`:
provider, branch, commit SHA, Dolt commit, diffstat, checkpoints, PR URL.

**M4 decision.** The workspace interface has `prepare`, `checkpoint` and `discard`, and four providers: `git-worktree`, `repo` (a clone of a `RepoDO` repo through the node's `/git` proxy), `container` (one container of the pinned node image per agent: its own mount and pid namespaces, host network, the worktree and home mounted, the harness tree read-only, no Docker socket) and `dolt` (the pinned image's `dolt` binary, checked by SHA-256 and run on the host, with `DOLT_ROOT_PATH` inside the clone because a harness sandbox lets the agent write only its workspace). No agent gets Docker; a container is a filesystem and process boundary, not a network one.

### 7.1 Lessons from source control built for agents

Three systems redesign source control for agent workloads:

- **Anthropic's Scion** (in-house, not open source; not to be confused with
  Google's Scion above). Anthropic replaced git for its monorepo: ~30,000
  merges/day, history ~100 GB.
- **Zed's DeltaDB** (beta). Records every edit as a delta tied to the
  conversation behind it, built on CRDTs; git stays for commits, branches
  and remotes.
- **OpenAI's Pando** (Nov 2026, internal; OpenAI says it is exploring ways to
  share it). A new **backend** for git that keeps the git protocol and client
  unchanged. Each push's packfile is stored as an immutable blob; each branch
  move records a *ref version* (new tip, the pack, the earlier ref versions it
  depends on); the ref pointer is updated with compare-and-swap. Consistency
  is per-ref (causal), not repository-wide, so pushes to unrelated branches
  never wait on each other. The server advertises only trunk on push, so a
  branch's pack can be reused verbatim for later fetches; fetches are planned
  by selecting stored packs and served via `packfile-uri`; background
  compaction groups packs into levels (L0…L4) like an LSM tree. ~5x lower
  median push latency, ~1 PB/day served. Built in 10 weeks with agents, using
  a git conformance suite, deterministic simulation testing and TLA+/Lean.

What we take from them:

1. **The server is the source of truth for agent work** (Scion). Agents should
   not need a full checkout; where an API can answer (read a file, apply an
   edit, query history), use the API. Our MCP hub exposes `workspace.read`,
   `workspace.edit`, `workspace.history` for this.
2. **No global ordering; no global merge lock** (Pando, Scion). Each branch is
   updated by its own compare-and-swap; unrelated branches never wait on each
   other. Conflicts are caught by tests after merge and fixed by agents, not
   prevented by a human-scale queue.
3. **Content-addressed immutable blobs + a minimal primary log, everything
   else derived lazily** (Scion, Pando). This is the same shape as our event
   log (§3.1), applied to code.
4. **Change the backend, keep the protocol** (Pando). Agents and humans keep
   using plain `git`; we do not invent a new client format. (This reverses
   v0.3's `changeset-log`.)
5. **Provenance at edit granularity** (DeltaDB). Every file change links to the
   event (model message / tool call) that produced it.
6. **Rewind** (DeltaDB). Rewinding a session to an earlier event restores the
   workspace to match.
7. **Review intent, not every line** (Scion). Validators and the high-level
   mode present *what was intended and whether it was achieved*; line diffs are
   one click down.

### 7.2 `repo`: a baby Pando in the control plane

**Why we need it at all.** Not for scale: one person with 10–20 agents does
not stress plain git. We need it because agent trees span nodes (§2): a
sub-agent on EC2 and the main agent on the laptop need a **shared remote that
is always up**. A bare repo on the laptop disappears when the laptop sleeps;
GitHub works but puts every agent checkpoint on a third-party service. A
remote inside the control plane is always reachable, replicates with
everything else, and runs on all three backends.

**What we copy from Pando, scaled down:**

| Pando | Baby version |
|---|---|
| Packfile stored as an immutable blob per push | Same. Blob store = R2 binding (Cloudflare, Celld); local workerd [verify R2 or a disk service; fallback: chunked rows in a `BlobDO`, as Cloudflare Artifacts does]. |
| Ref version = new tip + pack + dependencies, in a metadata store | `RepoDO` (`repo:<user>:<name>`) SQLite tables `refs`, `ref_versions`, `commit_index`. |
| Ref pointer updated by compare-and-swap | Free: a DO handles one request at a time. One `RepoDO` per repo is plenty at our scale; shard to one DO per ref later if needed. |
| Per-ref causal consistency | Same. No repository-wide snapshot. |
| Advertise only trunk on push, reuse packs on fetch | Same; it is what keeps the Worker cheap. |
| Fetch = select stored packs, send `packfile-uri` links | Same when the client enables `fetch.uriProtocols`; otherwise repack on the server with a git library [verify CPU/memory limits]. Agents' git config is ours to set. |
| LSM-style compaction of packs into levels | A DO alarm compacts L0 packs into covers. |
| Ran first as a read/write-through proxy to the old system | `repo` can mirror trunk (and accepted branches) to GitHub, so GitHub stays the human-facing remote. |

**Provenance and rewind in plain git** (replaces v0.3's `changeset-log`):

- Agents checkpoint as **ordinary commits** on their own branch, at least once
  per turn that changed files.
- Each commit carries trailers linking it to our event log:
  `Agent-Session: <id>`, `Causation-Id: <event>`, `Harness:`, `Model:`.
- **Provenance** = read the trailers. **Rewind to event N** = reset the
  workspace to the last commit whose `Causation-Id` ≤ N.
- *Accept* squashes or merges into trunk; the per-turn history stays in
  `repo` for audit.

**Conflicts are resolved later, by a model, with the logs as evidence.**
Agents never coordinate on git. Merges into trunk are optimistic; when a merge
conflicts, or the merge succeeds but post-merge tests fail, a **resolver**
agent is spawned (its own profile; may be a different model from the
authors). Its brief includes, for each side, the commit trailers → events →
the authoring agent's brief and messages, so it resolves by *intent*, not
just by text. This is the payoff of provenance.

- The resolver's result goes through the response validator and the tests.
- The real risk is the **semantic** conflict: both sides merge cleanly and
  compile, but behaviour is wrong. Only tests catch it. If the repository has
  no meaningful tests for the touched area, the merge is not auto-accepted; it
  is shown to the human as "needs your review", with the two intents side by
  side.

**Engineering practice borrowed from Pando** (applies beyond `repo`):

- A **conformance suite** run against real `git` (clone, fetch, push,
  force-with-lease, shallow) so agents can change `repo` safely.
- **Deterministic simulation tests** for `repo`, log replication and lease
  fencing (§3.1), and the swarm limits (§8.4).
- A TLA+ model of replication + leases before M4.

**Risk:** implementing git's smart-HTTP protocol and pack validation inside a
Worker is the hard part. It is spike M0.5; if it fails, `repo` runs as a
small service on a node (with the same DO metadata), and loses only the
"always up" property when that node is down.

**High-level presentation** (no git vocabulary unless asked):

- checkpoint → **version** on a timeline, with a readable diff
- branch/fork → **attempt** (several attempts can run side by side)
- merge → **accept**; discard → **drop**
- PR → **ready for review** with a link

**M4 decision.** Packs live in `RepoDO`'s own SQLite as immutable chunks on every target, because R2 is not enabled on the account (P0: `GET r2/buckets` code 10042, "Please enable R2 through the Cloudflare Dashboard"). `PACK_MAX_BYTES` is 32 MiB and `OBJECT_MAX_BYTES` 16 MiB, measured by indexing 4 to 64 MiB packs in a DO on Cloudflare (P0 row 13); `alethio-node repo push` imports larger histories in batches under the limit.

**M4 decision.** Agents reach git only through their node: `/git/<repo>/a/<pusher>` with the node's bearer, the pusher segment fixed by the session token, so an agent pushes only `alethio/<its ulid>` and `alethio/snap/<its ulid>/...` and sees trunk plus its own refs. Refs move by compare-and-swap with the pack in the same transaction; a compaction alarm splices packs.

**Remote machines decision (docs/REMOTE-MACHINES-PLAN.md §1.3).** The control plane checks every git request: a session pusher is served only to the node that session is on, only for its repo, and until 24 h after its first terminal status. Such a node reads the whole repo. `import` (whole-repo push and clone, and the mirror job) is for the home node: the first one enrolled, or the first one enrolled after the last home was removed. Only `import` moves trunk, and a cross-node fork stays on the spawner's repo.

**Remote machines decision (docs/REMOTE-MACHINES-PLAN.md §1.1).** The checkpoint stays at session end. In a `repo` clone a clean tree whose HEAD moved gets an empty checkpoint commit, so commits the agent made itself are pushed, and `alethio/<ulid>` is moved to the agent's HEAD when that loses nothing. A push that still fails is an `error` event (`where: "workspace"`). Sessions in the user's own repository keep the M1 rule: a clean tree gives only `status`.

**M4 decision.** TLA+ stays open: M4 checks the M0-4 invariants with a seeded simulation over the pure role machine (2000 seeds, nine invariants) instead.

---

## 8. Agents and swarms

### 8.1 Three layers of information

| Layer | What | Who sees it |
|---|---|---|
| **Record** | Every event from every agent | The human, always. |
| **Coordination state** | Task board, decisions, interface contracts, artifacts, topics | Agents **pull** what they need. |
| **Context** | What a model actually reads | Small and curated: brief, relevant contracts, inbox digest. |

"Nothing hidden" applies to the human, not to every agent's context. All-to-all
messaging between 100 agents is ~4,950 pairs and floods every context; the
design avoids it.

### 8.2 Sub-agents: native and cross-harness

Both are supported:

- **Native**: the harness's own sub-agents, e.g. Claude Code on Opus spawning a
  Sonnet sub-agent, or `dsh` spawning its own children. Fast; visibility is
  partial (ACP updates plus harness hooks where available, e.g. Claude Code's
  sub-agent hooks). Shown in the UI and marked as partially visible.
- **Cross-harness**: through our MCP hub, so any harness can start a child in
  any other harness, model and effort, on any node:

```
agents.spawn({ profile?, harness, model, effort?, node?, brief,
               workspace?: "fork" | "share" | <ws id>, budget? }) -> { sessionId }
agents.wait(id) · agents.status(id) · agents.cancel(id)
```

Example from the sketch: main agent = Claude Code / Opus; native sub-agent =
Sonnet; cross-harness sub-agent = Codex with an OpenAI model, possibly on
another node.

### 8.3 Initialising a sub-agent: profile + brief

`AGENTS.md` / a system prompt alone is not enough: they are static and
repository-wide, while a sub-agent needs a task-specific briefing. A spawn is
built from:

1. **Profile** (reusable, in `RegistryDO`): role/persona text, harness, model,
   effort, skills, MCP permissions, tool policy. Compiled into native files
   (`CLAUDE.md`/`AGENTS.md`/system-prompt append flags).
2. **Brief** (per spawn, written by the parent): goal, acceptance criteria,
   constraints, interface contracts it must respect, references (artifact IDs,
   files, decisions; references, not pasted content), budget, report format,
   and roster (who it may talk to).
3. **Workspace handle** (§7).
4. **Coordination primer**: a generated skill explaining `agents.*`, `board.*`,
   `topic.*`, the inbox and ping etiquette.

The brief is sent as the first prompt **and** written to `.agent/brief.md` in
the workspace so it survives context compaction. Quality depends mostly on the
brief; the parent's spawn tool requires the acceptance-criteria field.

### 8.4 Swarm protocol (sub-agent ↔ sub-agent)

How it stays manageable as it grows:

1. **Coordinate through shared state first.** Claim tasks on the board,
   publish artifacts and decisions; others read what they need. Messages are
   the exception.
2. **Hierarchy with bounded fan-out** (default ≤ 8 children per agent). Leads
   summarise their subtree upward.
3. **Contracts before workers.** A lead fixes interfaces, file ownership and
   schemas on the board before spawning workers, so workers rarely need to
   talk.
4. **Topics, not broadcast.** Agents subscribe to channels; direct messages go
   to a name or a role.
5. **Typed, small messages**: `request | inform | result | claim | ping`, with
   artifact references instead of content, `causation_id`, TTL.
6. **Inbox at turn boundaries**: batched; summarised once it exceeds a
   coordination budget (default 10% of the context window).
7. **Isolation for code**: workspace per agent, file leases on the board, an
   integrator merges.
8. **Hard limits enforced by `SwarmDO`, not trusted to harnesses**: budgets per
   tree and subtree (tokens, money, time); depth and fan-out caps; max rounds
   per agent pair; deadlock detection on the waits-for graph; stuck detection
   (no progress for N minutes); kill a subtree.

Scale (agreed for now): 10–20 agents in a hierarchy is the practical ceiling
for coding on one codebase; research-style fan-out goes wider. API rate limits
and money run out before CPU.

```
agents.send(to: name | role, msg) · agents.inbox(since?)
board.claim / release / update / list · topic.publish / subscribe
```

**Remote machines decision (docs/REMOTE-MACHINES-PLAN.md §1.1).** A `repo`-backed child's result reaches its parent when the child's session ends, or 120 s after its close with no news from its machine (and again if the machine then reports). It carries the branch, the commit and the command that gets them, or why the work was not returned. The verdict judges the brief; this line judges delivery. A cancelled child still counts as finished at once.

### 8.5 Ping: soft steering

`agents.ping(target, note)` adds a short message to the target's **next turn**
as a user-role message, e.g. "Suggestion: read your inbox; sub-agent X is
stuck." It steers without interrupting (`agents.interrupt` is the hard
version).

- The message is **always attributed** ("from agent X"), never presented as
  the human, so an agent cannot borrow the user's authority. A ping is a
  suggestion, not an instruction.
- By default only ancestors and the swarm supervisor may ping; peers may ping
  within their roster at a rate limit.
- `SwarmDO` pings automatically on stuck detection, e.g. it pings the lead
  when a worker has not progressed.
- Delivered at the next turn boundary (ACP cannot inject mid-turn).

### 8.6 Validators

Two hooks in the message path (from the topology sketch):

- **Communication validator** on every agent-to-agent message: schema, size,
  roster and permissions, loop detection, budget, secret/PII leakage, prompt
  injection heuristics. Deterministic; runs in the control plane.
- **Response validator** on results going up to a parent or to the human:
  checks the result against the brief's acceptance criteria. Can **send it
  back** with feedback ("push for more"), capped at N rounds, then escalates
  to the parent or human.

Deterministic checks always run. LLM-judged checks run on a cheap model and
are **tiered** (results going to the human; sampled for internal messages),
because judging every message at swarm scale would double cost. Every
verdict is a `validation` event.

### 8.7 A2A

- Internal payloads use **A2A's data model** (Task, Message, Artifact, task
  states), so external exposure is a thin HTTP binding.
- **Outbound**: external A2A agents are reachable as MCP tools
  (`a2a.call(agentCardUrl, msg)`), discovered via
  `/.well-known/agent-card.json`.
- **Inbound**: any agent profile can be published as an A2A endpoint with an
  Agent Card, behind auth; inbound messages pass the communication validator.
- Target A2A v1.0 [verify final status; some implementations are on 0.3].

**M3 decision.** Every session is the root of a tree; one `SwarmDO` per tree is the only writer of its coordination state and enforces every limit (budgets per subtree with spend charged once per `model_call` through a watermark, depth, fan-out, agents per tree, sessions per node, pair rounds, turns, wall time), the waits-for graph with deadlock detection, stuck detection on its alarm, and subtree kills. Each event it causes goes through a durable outbox to the `SessionDO`s. `TaskBoardDO` (compare-and-set claims, decisions, contracts) and `TopicDO` (subscribers) are per tree. Messages and the inbox live in `SwarmDO`.

**M3 decision.** Sessions in a tree are multi-turn: the harness process and its token live across turns; a turn ends with a `result` event and `status idle`; the control plane ends a session with a `close` job. The checkpoint commit stays at session end, so M1 and M2 sessions keep their shape; the brief's `file_*` checks read the worktree at each turn end and are node-reported (trusted, §10).

**M3 decision.** Native tools are named `agents__spawn`, `board__claim`, … (harness tool names allow no dots). `agents.wait`, `status` and `cancel` take agent names; `workspace` is `fork` (a snapshot of the spawner's worktree, uncommitted and untracked files included, generated and secret-looking files excluded, on branch `alethio/<child ulid>`) or `share` (the spawner's worktree; generated files go to the child's session home). The control plane owns each tool's schema and argument parser (`tools.ts`) and ships them to the node in the session's setup; the node lists them, applies the tool policy and forwards each call as a `coord` frame on its link.

**M3 decision.** Pings reach the target at its next turn (as an attributed coordination digest) and also at the head of its next native tool result, so a lead blocked in `agents__wait` still sees a stuck ping. The response validator is deterministic (`result_contains`, `file_exists`, `file_contains`) and checks child-to-parent results only: the root's answer to the human has no brief. A brief with no checked criterion is `accept_unchecked`, never `accept`. LLM-judged checks are left for later.

**M3 decision.** A2A v1.0 and v0.3 are served on one URL (disjoint method names, one card satisfies both SDK clients). An inbound message starts a root at floor `per_tool` with no native servers, `max_depth 0`, at most 2 live trees per endpoint and 10 sends a minute per token, unless the endpoint opts out; a rejected message becomes a failed session that never reaches a node. Outbound calls go only to registered agents, need an explicit registry allow rule, and the bearer is a node secret (`a2a/<name>/token`).

**M4 decision.** A tree's budget is split across nodes by leases: a node asks its tree's `SwarmDO` for part of the remaining budget, spends inside what it holds (a hard reservation per call), reports absolute spend, and returns the unused part when the tree's last session on that node ends. A reservation counts input at three request bytes a token plus the call's output limit, and a capped call's `max_tokens` is lowered to its room (down to 256), so a call that fits is not refused for output it would not use. A call the lease cannot hold waits while the node asks once for all of it; only when the tree grants less, or its earlier answers show that it would, is `max_tokens` lowered to what the lease holds, though not under 8192 (to half of its free room where that half still holds the call, so overlapping calls share it): asking on until a huge `max_tokens` fit would take the tree's whole cap from its other machines. A grant smaller than its ask is half of what was left, so the node also stops asking once that much again would not hold the call; the call then waits for the node's running calls to give back what they did not spend, asking again about once a second in case another machine has returned some, and is refused if none is running or the wait runs out. Accepted limits: a call waits at most 10 s for running calls to settle, so on a nearly spent budget a wide fan-out of longer model calls can still see a refusal; and a node keeps its lease while any session of the tree is open on it, so four or more busy sessions on one node can hold most of a small budget unspent and another node's call is then refused. Concurrent calls can no longer overshoot together; one call can still pass its estimate (input that tokenizes denser than three bytes a token), so `SwarmDO` stops an agent when its spend reaches a cap, as in M3, and also when the node refuses one of its calls for budget. The inbound A2A tree's default budget rises from a cent to five cents: under the reservation a cent admits no Claude Code call.

---

## 9. High-level mode

For anyone who wants results fast: non-technical users and technical users in
a hurry.

- **Intent in, outcome out.** The user describes the outcome; a **recipe**
  (saved swarm shape + profiles + validators) picks harness, model, effort and
  workspace. Recipes are editable in low level.
- **What it shows**: the task board as progress, versions and attempts (§7),
  approvals waiting for you, cost so far, and the final result with a diff or
  preview. Nothing else unless asked.
- **Attention budget**: notifications only when a person must act or can use
  a result.
- **One click down** to the raw events of any step.

**M4 decision.** A GitHub source opens work items only: a signed `issue_comment` or `pull_request_review_comment` whose body starts with the source's trigger, from an allowed author, becomes an Inbox item, deduplicated by delivery id; starting a session from it is the user's tap. The webhook secret is stored sealed.

---

## 10. Security model

- Devices and nodes are enrolled into a `UserDO` with keypairs.
- Secrets (API keys, harness logins, brokered OAuth) never leave the node.
- Approval policy per action class (shell, writes outside the workspace,
  network, CUA host control, A2A inbound, cross-node spawn); approvals can come
  from the phone.
- The MCP hub enforces tool permissions for every harness; the communication
  validator enforces agent-to-agent rules.
- Pings and agent messages are attributed and never carry user authority.
- Celld peer traffic stays on a private network; local workerd binds to
  localhost.

**M2 decision.** Pairing codes are `<4-digit id>-<12-digit secret>`, the secret stored as salted PBKDF2. A wrong secret changes no stored state, so sweeping ids cannot close a code (the bootstrap code included). Guessing is bounded by one PBKDF2 at a time, at least 50 ms apart, per `UserDO`: under 10⁻⁷ odds per code lifetime. A flood slows a claim; it cannot refuse one.

**M3 decision.** Session tokens now carry authority (spawn, cancel, ping, claim), so the loopback server accepts a token only from a process in its own session's process group (peer binding through `/proc`, Linux only; a macOS node will not advertise trees until M4). `--unsafe-trust-peer-pid` admits one pid, for tests. Every event is scrubbed on the node for registered secret values and the patterns in `packages/protocol/data/secret-patterns.json` before it is stored or sent; a native call carrying a secret value is refused before it leaves the node. A session token reaches only its own session's model.

**Remote machines decision.** Each harness leads a kernel session of its own (`setsid`), because a process sharing the node's session could join another harness's process group with `setpgid` and pass peer binding. The loopback git endpoint also accepts a process that the token's own harness started, found by walking parents to the session's leader. The model gateway and the MCP hub still require the group itself, so a shell command cannot act past the harness's approvals. An orphan of a detached shell is refused, with a sentence git prints. A shell whose sandbox has no sockets (Codex in `workspace-write`, which the node sets whenever Alethio's own sandbox is not on) must be let run its `git fetch` outside that sandbox.

**Remote machines decision (docs/REMOTE-MACHINES-PLAN.md §1.4).** A machine is removed with `DELETE /api/nodes/<ulid>`, which needs `act`, not `grant`, because it only lowers power. The token is refused at once, the link closes and the name is free. Every live session on the machine ends `failed`, queued ones included, its later events are refused, the parents are told and those sessions' unjudged children elsewhere are stopped. A control plane with no deployment id refuses to remove the home node. Removal erases nothing on the machine. A compromised machine that still runs an agent can start agents on the other machines the user allowed for that task, at the tree's approval floor; limiting that is separate work.

**M3 decision.** Each tree has an approval floor (`per_tool`, `escalation`, `none`), fixed at the root and enforced by every child's launch config; a spawn of a harness that cannot enforce it is refused, and profile tool rules can only deny, inherited down the tree. Measured in M3 P0: Claude Code enforces all three, Codex `escalation` and `none`, `dsh` and Pi only `none` (`dsh` has no network sandbox), so a tree with a `dsh` or Pi child is created with floor `none` explicitly.

**M3 decision.** The pairing hash gate keeps one PBKDF2 at a time but bounds who waits: per source at most 2 queued, 32 in all, one per (code id, source), served round-robin. A source is only what the runtime vouches for: on local workerd the injected listener plus the socket peer from `request.cf.clientIp` (IPv6 by /64); on Cloudflare `cf-connecting-ip` when `cf.colo` is set; else the listener or `unknown`. A client header never mints a source. When 32 wait, a claim from a new source takes the newest slot of a source holding two, so it is refused only while 32 distinct sources wait. A flood cannot grow memory or push a claim from another source back by more than one round. A typed claim from the same address as a flood can be refused while it lasts; a pairing link with a ticket that skips the queue is left for later. Celld's `request.cf` is unverified; there every claim shares the listener or `unknown` source.

**M3 decision.** Outbound `a2a.call` sends the bearer only to the registered card URL's origin: the card's JSON-RPC URL must share that origin, and redirects are not followed.

**M5 decision.** The desktop's device is a `viewer`, whose scope `view` the control plane derives from the credential's kind. The route table is the only dispatch and every device route names a scope; a view credential gets `403 view_only` outside GET reads and the stream. The desktop does not start sessions: a session's floor is chosen at creation and Pi and `dsh` run at floor `none`, so any agent holding the desktop's cookie (readable in the webview store under app-data) could run commands no human approves. Approvals, new tasks and pairing stay on a paired phone until harnesses run isolated.

**M5 decision.** workerd in the desktop starts with a closed environment: `ALETHIO_ORIGINS`, `ALETHIO_BOOTSTRAP_CODES` (salted PBKDF2 hashes), `ALETHIO_PAIRING_EPOCH`, `PATH`, `HOME`, `LANG`, `TMPDIR`. No seal key, replication secret or deployment id, so login links, the stateless cookie and source secrets are off there, and an agent reading workerd's environment finds nothing that signs or mints. The node's environment is closed the same way.

**M5 decision.** A `viewer` bootstrap code works at every launch (no first-claim kill), while the `device` code is minted only by Pair a phone, shown only in the setup window, and dies at the first phone claim. LAN listening starts only at Pair a phone, `GET /api/pair/state` answers on loopback only, and the device cookie is `Secure` only over https (WebKit drops a `Secure` cookie set over http, M5 P0 row 3).

**M5 decision.** Reset pairing raises `ALETHIO_PAIRING_EPOCH` (stored in `desktop.json`, the shell its only writer); the next `UserDO` call revokes every phone and viewer, revives the phone bootstrap code and keeps sessions and nodes. An agent that does the same is doing an approved write or an exec and gets a denial of service, not a credential.

**M5 decision.** On macOS peer binding finds a socket's holder with `proc_pidfdinfo` among the members of the session groups only, and a failed self-test at `serve` start refuses every session token and stops advertising `agents` and `leases` (closed, never open). What `hello` advertises is one table of features with what each needs.

**M5 decision.** Provider keys stay in `node.sqlite` (mode 0600, directories 0700), readable by any agent of the same OS user without an approval, as since M2; environments, command lines and logs never hold them (scanned by e2e-m5). This holds until harness isolation.

---

## 11. Repository layout (planned)

```
apps/
  desktop/        Tauri app (UI + embedded node)
  node/           Execution node (Rust; headless binary + library)
  control-plane/  Workers bundle (DOs, API, PWA hosting) + wrangler.jsonc
  web/            Shared UI (desktop webview + phone PWA)
packages/
  protocol/       Events, messages, briefs, snapshots, A2A types (TS + Rust)
  agentctl/       CLI: deploy, replicate, promote, migrate, inspect
docs/
```

**M2 decision.** The node gained `gateway/`, `hub/`, `compiler.rs`, `local_http.rs`, `tokens.rs`, `secrets.rs` and `auth.rs`; harness packages live under `apps/node/harness/<id>/` with exact pins checked by `scripts/check-pins.mjs`.

**M5 decision.** The product's display name and identifier live only in `product.json`; the PWA build and the desktop build read it, and `test-all.sh` fails on the literal name in the UI sources.

---

## 12. Milestones

- **M0, spikes:**
  1. workerd sidecar: SQLite DO + alarms + restart survival on macOS, Windows,
     Linux.
  2. Same bundle unchanged on Celld (`celld dev`) and Cloudflare.
  3. Drive Claude Code (with DeepSeek via `ANTHROPIC_BASE_URL`) and `dsh` over
     ACP from Rust.
  4. Log replication between two local workerd instances with lease fencing.
  5. Baby Pando: `git push` and `git clone` against a `RepoDO` on workerd,
     packs in blob storage, ref CAS; same bundle on Cloudflare.
  Results (all re-run independently; details in `spikes/*/README.md`):

  | Spike | Verdict | What it changed |
  |---|---|---|
  | 1 workerd local | PASS (Linux) | §3 constraints; alarms in `metadata.sqlite`. |
  | 2 portability | PASS: identical output on workerd, Celld 0.6.3 and real Cloudflare | Minimal shared config; permanent class and Worker names. |
  | 3 ACP | PASS for Claude Code on DeepSeek and `dsh` | Per-harness launch profiles with allowlisted env; event schema gains `usage`, a thought channel and create-then-patch tool calls; the gateway computes cost (Claude Code mis-prices DeepSeek and reports the model as `opus`); native sub-agents are not visible over stable ACP. |
  | 4 replication | PASS, 26/26 checks | §3.1: explicit promote, epoch marker, node-tagged epochs, park-and-resend. |
  | 5 baby Pando | PASS on clone, concurrent branches, same-branch race, fetch, force-with-lease | §7.2: hand-written pack indexer (no git library); packs in R2; advertise trunk plus the pusher's branches; big first imports from a node; periodic repack. |

- **M1, vertical slice:** start a session from the phone PWA, it runs on the
  laptop, events stream live; the git-worktree workspace with versions.
- **M2, one config, every harness:** Codex, Pi, `dsh`; model gateway, auth
  broker, MCP hub, skills compiler.
  **M2 decision.** Done when `scripts/e2e-m2.sh` passed twice in a row on all four harnesses (Claude Code, Codex, `dsh`, Pi): every model call priced by the gateway, every tool call through the hub, generated skills in each native path.

  **M3 decision.** Done when `scripts/e2e-m3.sh` passes on real harnesses: a Claude Code parent spawns Codex and `dsh` children that coordinate through the board and a message, one result is sent back once and then accepted, caps, a deadlock, a budget kill, stuck and wall-time limits, stolen tokens and secrets are exercised through the hub, an external A2A client calls a published agent, and the tree is checked in the PWA. The protocol version stays 1; trees ride an optional `agent` field on `start_session`, gated by the node's `agents` feature in `hello`.
- **M3, agent graph:** cross-harness spawn with profiles and briefs, task
  board, topics, ping, validators, budgets; A2A in and out.
- **M4, run anywhere:** second node (EC2), cross-node trees, replication to
  cloud, promote/migrate; `repo` remote shared by nodes (with GitHub mirror);
  GitHub as a Source; Dolt and container workspaces.
- **M5, desktop app:** a Tauri shell for macOS (DMG), Linux and later
  Windows that bundles workerd, the node, Node.js and the harness adapters,
  so one install runs the whole local stack. The desktop is view-only at
  first; approvals stay on a paired phone (see `apps/desktop/README.md`).
  The node builds and runs on macOS. Moved ahead of computer use on the
  user's request (2026-11-06) so the product can be tested on their machine.
- **M5.1, every device a full client:** the desktop starts, messages, stops
  and approves; the phone keeps full control. The desktop's credential lives
  in the OS secret store (macOS Keychain, Linux Secret Service), never in the
  web view, which reaches the control plane through the shell's `cp://`
  scheme; no secret store means view-only with the reason shown. A per-user
  "approvals only from the phone" setting, on by default, is enforced by the
  control plane (`docs/M5.1-PLAN.md`).
- **M5.2, your own logins:** one ChatGPT sign-in, kept by the node's broker,
  serves Codex, Pi and dsh through the gateway; Claude Code on the user's
  Claude login and OpenCode follow in later phases (`docs/M5.2-PLAN.md`).
- **M5.3, light and ARM:** a headless install of the node and workerd as a
  service (systemd, launchd); linux-arm64 builds; a client-only desktop mode
  that connects to a remote control plane instead of running sidecars;
  memory-based session limits per machine; ARM acceptance under emulation and
  on real hardware. workerd has no 32-bit ARM build, so a Raspberry Pi needs a
  64-bit OS.
- **M6, CUA** in a VM, host opt-in (`docs/M6-PLAN.md`, revision 2; it was
  numbered M5 before the desktop app moved ahead of it).
- **M7, high-level mode** with recipes.

Device test order (the user's): a Mac Pro as the full local desktop first,
then an AMD Evo X2 (128 GB, Linux) as the always-on home node and second
machine, then a MacBook Air (8 GB) as the light client and low-memory local
run. No ARM Linux hardware yet.

**M5 decision.** The desktop ships as a `.deb` built and tested in the Linux container and as per-arch DMGs, ad hoc signed, built by the `desktop` workflow on macOS runners and kept as run artifacts; `scripts/ci-mac.sh` is the only trigger and holds the milestone to 8 runs and 2,000 billed minutes. A universal app would need both Codex binaries.

---

## 13. Open questions

1. (Revisit after M3) whether any gap justifies our own agent loop (§6.1).
2. Memory of push-time pack indexing on Cloudflare's 128 MB isolates: needs a
   streaming indexer before large imports go through `repo` (§7.2, M0-5).
3. Pi ACP adapter: which fork, or our own over `pi --mode rpc`.
4. OpenAI terms for ChatGPT login in third-party harnesses: confirm before
   shipping the broker (§6.2).
5. Commit granularity for checkpoints: per turn (default) or per tool call
   (finer rewind, noisier history).
6. Phone reachability in local-only mode: Tailscale vs Cloudflare Tunnel vs
   cloud replica as the default.
7. Multi-user: single-user only, or design `UserDO` for teams now.
8. Ideas kept for later, not yet scheduled, live in [`IDEAS.md`](IDEAS.md)
   (first: a small drift model that triggers steering, §8).
