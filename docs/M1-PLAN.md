# M1 plan: phone to laptop vertical slice

Status: plan, revision 2. Nothing in this document is built yet. It extends
[`ARCHITECTURE.md`](ARCHITECTURE.md) and does not change it. Section numbers
like §4 point at that document. Revision 2 applies a review critique. The
points it rejects, with reasons, are in **Decisions** at the end.

## Goal

From the phone PWA, you start a session. It runs on the laptop (the execution
node) through Claude Code over ACP. Every event streams live to the PWA, and
you answer the approval from the PWA. The workspace is a git worktree. Each
version is a commit with the trailers `Agent-Session`, `Causation-Id`,
`Harness` and `Model` (§7.2).

M1 is done when `scripts/e2e-m1.sh` prints `VERDICT: PASS` on two consecutive
runs (retry policy in §6) and `scripts/test-all.sh` prints `ALL GREEN`. Then
the M1 paths are pushed to `main` (§5, U15).

Out of scope for M1:

- a second node, replication, the MCP hub, the model gateway, the skills compiler, sub-agents;
- harnesses other than Claude Code, and follow-up prompts in a session;
- push notifications, and Celld and Cloudflare runs of this bundle (M0-2 already proved the bundle shape);
- device revocation (the column and the auth check are reserved now, see §1.6);
- the Tauri desktop shell and a service worker (both deferred, see §9);
- OS-level isolation of the harness from the node's user (see §3, threat model);
- reaching a real phone over the internet (§13 question 6). A non-loopback leg on the LAN address is in scope.

## What M1 reuses from M0

| Spike | Reused as |
|---|---|
| M0-1 | The `workerd.capnp` shape (`localDisk`, `enableSql`, data dir created before start), workerd `1.20261104.1`, kill and restart in tests, reading DO SQLite files with `python3`, and the persisted-but-unacked count as the proof that a kill landed inside the append-to-ack window. |
| M0-2 | Minimal shared config. No Cloudflare-only keys. DO class names and the Worker name are permanent. One bundle for every target. |
| M0-3 | The Rust ACP client on `agent-client-protocol =5.0.0`, the Claude Code launch profile (env built from empty, temp `HOME` and `CLAUDE_CONFIG_DIR`), the update mapping table, the permission handler, and cancel. The known facts that the adapter's `model` label is wrong (`opus`) and that the crate has no cwd field. |
| M0-4 | Idempotent appends keyed by a client event id (`eid`), the `epoch` marker as the first event of an epoch, epoch numbers `16 * k + nodeIndex`, and "outcome unknown means retry with the same `eid`". |

Spikes stay untouched. Code moves into `apps/` by copy and then gets rewritten
to the shapes below.

## 1. Data shapes

These shapes come first. Every later unit codes against them.

`packages/protocol/rust` (crate `alethio-protocol`) is the source of truth.
`ts-rs` generates the TypeScript types in `packages/protocol/ts/src/generated/`.
`scripts/protocol-gen.sh` regenerates them and turns each newtype alias into a
branded type. `scripts/protocol-check.sh` fails on drift and on any
disagreement between the Rust and TypeScript parsers (unit U1). The shapes
below are written in TypeScript because that is what the generated files look
like.

### 1.1 Identifiers and base types

```ts
type SessionId = string & { __brand: "SessionId" }   // "session:<ulid>", also the SessionDO name
type NodeId    = string & { __brand: "NodeId" }      // "node:<ulid>", also the NodeDO name
type DeviceId  = string & { __brand: "DeviceId" }    // "device:<ulid>"
type EventId   = string & { __brand: "EventId" }     // "<origin>/<rest>", see below
type ToolCallId = string & { __brand: "ToolCallId" } // from ACP, opaque
type RequestId = string & { __brand: "RequestId" }   // one approval request, "apr_<ulid>", minted by the node
type HarnessId = string & { __brand: "HarnessId" }   // open set; M1 knows "claude-code"
type Seq   = number & { __brand: "Seq" }    // log position in one SessionDO, 1..N, dense
type Epoch = number & { __brand: "Epoch" }  // 16 * k + nodeIndex (M0-4); M1 uses 16
type NodeSeq = number & { __brand: "NodeSeq" } // dense per (node, session), 1..N

type Json = null | boolean | number | string | Json[] | { [k: string]: Json }

type SessionState =
  | "queued" | "starting" | "running" | "awaiting_approval"
  | "done" | "failed" | "cancelled"

interface NodeCapabilities {
  os: string                                   // "linux-x86_64"
  harnesses: { id: HarnessId; version: string; adapter_version: string; models: string[] }[]
}

type RepoRef =
  | { provider: "node_local"; node: NodeId; name: string }   // M1: name "scratch"
  // M4 adds { provider: "repo"; ... } and { provider: "github"; ... } (§7)
```

Rust has a newtype per id. `Seq`, `Epoch` and `NodeSeq` are `u64` in Rust and
carry `#[ts(type = "number")]`, so TypeScript never sees `bigint`. `HarnessId`
is a branded string, not a union, so M2 adds harnesses without a protocol
change.

**`eid` is namespaced by origin.** A node mints `node:<ulid>/ev_<ulid>`, with
its own node id as the prefix. The control plane mints `cp/...`. The
SessionDO rejects a node-sent `eid` whose prefix is not the authenticated
node. Control-plane `eid`s are deterministic where a retry must be idempotent:
`cp/<session ulid>/epoch/<epoch>`, `cp/<session ulid>/prompt`,
`cp/<session ulid>/queued`, `cp/<session ulid>/approval/<request_id>`,
`cp/<session ulid>/cancel/<client_request_id>`. A node cannot pre-claim any of
them.

Two ids per event, on purpose. `eid` is the event's identity. The creator mints
it before the log has seen the event, so the node can name an event while the
control plane is down. `seq` is the event's position, and only the SessionDO
assigns it. `causation_id` and the `Causation-Id` commit trailer hold an `eid`.
Rewind (§7.2) looks up the `seq` of that `eid` through
`GET /api/sessions/:ulid/events/by-eid/:eid`.

### 1.2 Event envelope

```ts
interface Event {
  v: 1                         // envelope version; readers tolerate higher (see below)
  seq: Seq
  eid: EventId                 // idempotency key; UNIQUE in the log
  ts: string                   // RFC 3339, set by the creator
  epoch: Epoch                 // stamped by the SessionDO on append
  session: SessionId
  actor: Actor
  causation_id: EventId | null
  node_seq: NodeSeq | null     // set on node events only; gaps are rejected
  body: EventBody              // serialized as adjacent "type" + "payload"
}

type Actor =
  | { kind: "user"; device: DeviceId }
  | { kind: "agent"; harness: HarnessId }
  | { kind: "node"; node: NodeId }                   // supervisor, workspace
  | { kind: "control_plane" }

type EventBody =
  | { type: "epoch";            payload: { epoch: Epoch; primary: string } }
  | { type: "prompt";           payload: { text: string } }
  | { type: "cancel_request";   payload: {} }
  | { type: "message_chunk";    payload: MessageChunk }
  | { type: "tool_call";        payload: ToolCallPatch }   // create, then patches, keyed by tool_call_id
  | { type: "tool_result";      payload: ToolCallPatch & { status: "completed" | "failed" } }
  | { type: "usage";            payload: Usage }
  | { type: "approval_request"; payload: ApprovalRequest }
  | { type: "approval";         payload: ApprovalDecision }
  | { type: "workspace";        payload: Checkpoint }
  | { type: "status";           payload: StatusChange }
  | { type: "harness_update";   payload: { acp_kind: string; raw: Json } }
  | { type: "error";            payload: { where: string; message: string; raw: Json | null } }
  | { type: "unknown";          payload: { original_type: string; original_payload: Json } }

interface MessageChunk {
  channel: "answer" | "thought"
  text: string                 // concatenated text of the coalesced ACP updates
  parts: number                // how many ACP updates were coalesced (>= 1)
  meta: Json[]                 // each update's _meta (null when absent), in order; text is not repeated here
}

interface ToolCallPatch {
  tool_call_id: ToolCallId
  op: "create" | "patch"
  title?: string
  kind?: string                // ACP ToolKind; dsh always sends "other"
  status?: "pending" | "in_progress" | "completed" | "failed"
  raw_input?: Json             // strings over 64 KiB become { "$truncated": bytes, "sha256": hex }
  content?: Json               // ACP content blocks, diffs included; same truncation
  raw: Json                    // the whole ACP update, _meta included; same truncation
}

interface Usage {
  used: number                 // tokens in context
  size: number                 // context window as the harness reports it
  served_model: string | null  // Claude: usage_update._meta["_claude/model"]
  harness_cost: { amount: number; currency: string } | null  // shown as untrusted
  raw: Json
}

interface ApprovalRequest {
  request_id: RequestId
  tool_call_id: ToolCallId     // the UI joins this to the earlier tool_call
  options: { option_id: string; kind: "allow_once" | "allow_always" | "reject_once" | "reject_always"; name: string }[]
  raw: Json
}

type ApprovalDecision = { request_id: RequestId; outcome: "selected"; option_id: string }

interface Checkpoint {
  op: "checkpoint"
  node: NodeId                 // the worktree path is node-local and is not replicated
  repo: RepoRef
  branch: string               // "alethio/<session ulid>"
  commit: string               // full sha
  parent: string
  files_changed: number
  agent_commits: number        // commits the agent made itself since the previous checkpoint (§1.8)
  trailers: { agent_session: SessionId; causation_id: EventId; harness: HarnessId; model: string }
}

type StatusChange = {
  state: "queued" | "starting" | "running" | "done" | "failed" | "cancelled"
  stop_reason?: string         // ACP stopReason on the end-of-turn transition
  detail?: string
}
```

The M0-3 additions land like this:

- `usage` is its own type. The harness cost is kept but marked untrusted, because Claude Code priced DeepSeek tokens at Claude rates in M0-3.
- `message_chunk.channel` separates `thought` from `answer`.
- `tool_call` is a create followed by patches, keyed by `tool_call_id`. A patch with a terminal status is a `tool_result`.
- Every payload mapped from ACP keeps the update's `_meta`. Claude's Write result lives only in `_meta.claudeCode.toolResponse`.
- ACP kinds with no typed home (`available_commands_update`, `session_info_update`, `_auth/status_update`, unknown kinds) become `harness_update`, not `status`. `status` carries only state changes, so the reducer reads one type for state.

**Chunk coalescing, decided now.** The node coalesces consecutive
`agent_message_chunk` or `agent_thought_chunk` updates of one channel into one
`message_chunk` event. It flushes after 75 ms, at 8 KiB of text, on a channel
change, or on any other update. Text is stored once, and `meta` keeps each
update's `_meta`. Replay and the reducer see coalesced events only.

**Forward compatibility.** Every reader (Rust parser, `parse.ts`, the reducer,
the PWA) accepts an event whose `type` it does not know. It is stored verbatim
in the log. A parser surfaces it as `unknown` with `original_type`, the Raw view
shows it, and the reducer ignores it. An event with `v` above the reader's
version is handled the same way. This lets an M1 replica (M4) hold M3 events
(`spawn`, `agent_message`, `ping`, `validation`, `model_call`). Tolerance is
for reading only. Writers accept only the allow-list in §1.4.

`approval_request` and `approval` drive the waiting state. `status` never says
"awaiting approval", so the two cannot disagree.

### 1.3 Session state machine

One reducer, `reduceSession(view, event)`, in `packages/protocol/ts/src/session.ts`.
The SessionDO uses it for the session summary. The PWA uses the same function
to render. Each transition below is one row in a table, not an `if` chain.

| From | Event | To |
|---|---|---|
| (none) | `epoch` | `queued` |
| `queued` | `status starting` | `starting` |
| `starting` | `status running` | `running` |
| `running` | `approval_request` | `awaiting_approval` |
| `awaiting_approval` | `approval`, and no request left pending | `running` |
| `queued`, `starting`, `running`, `awaiting_approval` | `status done`, `failed` or `cancelled` | that state; every pending approval becomes `closed: "session_ended"` |
| terminal | anything | unchanged; counted in `view.late_events` |
| any | `unknown`, or `v` above 1 | unchanged; counted in `view.unknown_events` |

The reducer ignores an event whose `seq` is at or below `view.last_seq`. A
replay after a reconnect is therefore a no-op. `pending_approvals` counts
approvals with no decision and no `closed`, so the badge clears on terminal.

```ts
interface SessionView {
  session: SessionId
  state: SessionState
  title: string                         // first line of the prompt, 80 chars
  last_seq: Seq
  blocks: Block[]                       // render order
  tool_calls: Record<ToolCallId, ToolCallState>   // folded create + patches
  approvals: Record<RequestId, { request: ApprovalRequest; decision: ApprovalDecision | null;
                                 closed: "session_ended" | null; seq: Seq }>
  cancel_requested: boolean
  usage: Usage | null                   // latest
  checkpoints: Checkpoint[]
  late_events: number
  unknown_events: number
}

type Block =
  | { kind: "prompt"; seq: Seq; text: string }
  | { kind: "message"; channel: "answer" | "thought"; seqs: [Seq, Seq]; text: string }  // consecutive chunks of one channel coalesce
  | { kind: "tool"; tool_call_id: ToolCallId; first_seq: Seq }
  | { kind: "approval"; request_id: RequestId; seq: Seq }
  | { kind: "checkpoint"; seq: Seq; commit: string }
  | { kind: "error"; seq: Seq; message: string }
```

Status colors follow the state: `running` uses the running token,
`awaiting_approval` waiting, `done` done, `failed` failed, and `queued`,
`starting` and `cancelled` use `ink-muted`.

### 1.4 Node and control plane WebSocket

The node dials `GET /node/connect` with `Authorization: Bearer <node token>`.
A node token authenticates this route and no other. The Worker routes the
upgrade to the node's `NodeDO`, which accepts it as a hibernatable WebSocket.
One socket per node. A new socket from the same node closes the old one with
`4003`. Frames are JSON, tagged by `t`, at most 1 MiB each (the Cloudflare
message limit).

```ts
type NodeToCp =
  | { t: "hello"; protocol: 1; node: NodeId; name: string; version: string;
      capabilities: NodeCapabilities; pending_events: number }
  | { t: "events"; session: SessionId; events: NodeEvent[] }          // at most 256 events and 1 MiB
  | { t: "job_ack"; session: SessionId; seq: Seq; result: { ok: true } | { ok: false; reason: string } }

type NodeEvent = Omit<Event, "seq" | "epoch" | "session">   // node_seq set, eid prefixed by the node id

type CpToNode =
  | { t: "welcome"; protocol: 1; node: NodeId; server_time: string }
  | { t: "ack"; session: SessionId; acks: { eid: EventId; seq: Seq }[] }
  | { t: "reject"; session: SessionId; reason: "gap"; expected_node_seq: NodeSeq }
  | { t: "reject"; session: SessionId; reason: "forbidden" | "eid_conflict" | "too_large" | "malformed"; eid: EventId | null }
  | { t: "job"; session: SessionId; seq: Seq; eid: EventId; body: Job }

type Job =
  | { kind: "start_session"; prompt: string; harness: HarnessId; model: string; repo: RepoRef }
  | { kind: "approval_decision"; decision: ApprovalDecision }
  | { kind: "cancel" }
```

Liveness uses no frame type. The node sends the literal text `ping` every 15 s.
The `NodeDO` registers `setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))`,
so the runtime answers without waking the object. A node is online when a
socket is attached and `getWebSocketAutoResponseTimestamp(ws)` is under 45 s
old (the threshold comes from a binding, so tests can shorten it). No alarm
runs while a node is idle, so the object can hibernate on every target.

**Per-source allow-list.** The SessionDO accepts a node batch only when the
authenticated node equals the session's `node` in `meta`. Each event must then
match this table, or the whole batch gets `reject forbidden`:

| Source | Event types | Actors |
|---|---|---|
| node | `message_chunk`, `tool_call`, `tool_result`, `usage`, `approval_request`, `workspace`, `status` (`starting`, `running`, `done`, `failed`, `cancelled`), `harness_update`, `error` | `agent` with the session's harness, or `node` with the authenticated node |
| control plane | `epoch`, `prompt`, `status queued`, `approval`, `cancel_request`, `error` | `control_plane`, or `user` with the device taken from the request's cookie |

A node can never write `approval`, `prompt`, `cancel_request`, `epoch` or an
actor `user` or `control_plane`. The `approval` event is appended only by
`SessionDO.decide`, with its actor built from the authenticated device. The
wire body of an API call never carries an actor.

Rules:

1. **Delivery is at least once in both directions, and both ends dedupe.** The SessionDO dedupes events by `eid`. It stores `body_sha256` for each event. A repeated `eid` with the same hash returns the existing `seq`. A repeated `eid` with a different hash gets `reject eid_conflict`, and the control plane appends an `error` event that names the `eid`. The node dedupes jobs by `eid` in its `jobs_seen` table.
2. **One batch in flight per session.** The node sends the next `events` frame for a session only after the `ack` or `reject` for the previous one. A DO's input gate does not hold back new WebSocket messages while the NodeDO awaits the SessionDO call, so two batches in flight could append out of order.
3. **The ack follows the commit.** The NodeDO sends `ack` only after `SessionDO.append` returns, and that call returns only after its SQLite transaction commits. M0-1 showed that workerd fsyncs the WAL before such a return.
4. **The node resends on reconnect.** After `welcome`, the node resends every outbox row without an ack, in `node_seq` order per session.
5. **Gaps are rejected.** The SessionDO computes the node's last `node_seq` as `max(node_seq)` over its own `events` rows from that node. There is no separate cursor table, so a promoted replica knows it from the log alone. A batch that starts above it plus one gets `reject gap` with the expected value.
6. **Size caps.** One event is at most 256 KiB of JSON. The node truncates large strings before that (§1.2). An oversize event gets `reject too_large`. An unparsable frame gets `reject malformed` and is logged.
7. **Close codes.** `4001` means the token is bad or revoked. `4002` means the protocol version is not supported. `4003` means a newer socket replaced this one. The node does not retry `4001` or `4002`.

**Jobs are derived from the log.** The SessionDO log is the only authority for
commands. A command is an event of type `prompt` (with the session's `harness`,
`model` and `repo` from `meta`, it becomes `start_session`), `approval` or
`cancel_request`. A job is a command plus its `seq`, and its id is the command's
`eid`.

- The `NodeDO` keeps `delivery(session, acked_seq)`. This table is a cache. If it is lost, `acked_seq` is 0, every command is resent, and the node dedupes.
- Per session, the `NodeDO` sends one job at a time, in `seq` order, and sends the next only after `job_ack`. Approval and cancel therefore reach the node in log order.
- On `hello`, the `NodeDO` asks the `UserDO` for the node's non-terminal sessions. It then calls `SessionDO.commandsAfter(acked_seq)` for each one and resumes delivery.
- When the SessionDO appends a command, it also sets `kick_pending = 1` in `meta` and an alarm, in the same transaction. The alarm calls `NodeDO.kick(session)`, which is idempotent, and clears the flag on success. On failure it retries with backoff (1 s doubling to 60 s). A lost kick is therefore recovered by the alarm or by the next `hello`.
- A `job_ack` with `ok: false` is recorded in the `NodeDO` log line and counts as delivered. The node answers `ok: false` for a decision about a request its supervisor no longer has pending.

**Cross-DO crash windows.**

| Window | Outcome | Recovery |
|---|---|---|
| `SessionDO` appended a command, then `NodeDO.kick` failed or workerd died | Command is in the log, node has not seen it | The kick alarm (it survives restarts, M0-1), or the next node `hello` |
| `UserDO` wrote `create_requests`, then `SessionDO.init` failed | Mapping exists, session log is empty | `init` is idempotent (deterministic `eid`s). A client retry with the same `client_request_id` calls it again. A `UserDO` alarm retries rows with `init_done = 0` |
| `SessionDO.init` succeeded, then the summary push to `UserDO` failed | List lacks the session | The summary push is idempotent and retried by the same kick alarm |
| Node got a job, then crashed before `job_ack` | Redelivered on reconnect | Node dedupes by `eid` in `jobs_seen` |

### 1.5 Client and control plane API

The PWA is served by the same Worker, so the device token is an `HttpOnly`,
`SameSite=Strict` cookie, `alethio_device`. It is `Secure` when the request is
HTTPS or the host is loopback. On plain HTTP to a LAN or Tailscale address the
cookie cannot be `Secure`, and the script that opens such a bind prints a
warning. The cookie also authenticates the stream WebSocket, which a browser
cannot give an `Authorization` header.

Every cookie-authenticated `POST` and the stream upgrade must carry an
`Origin` header in the allowed list (binding `ALETHIO_ORIGINS`, which the
start script fills with each bound `http://host:port`). Anything else gets 403.

| Method and path | Auth | Body | Returns |
|---|---|---|---|
| `POST /api/pair/claim` | a pairing code | `{ code, kind, name }` | for `kind: "device"`, `{ device }` and `Set-Cookie`; for `kind: "node"`, `{ node, token }` |
| `POST /api/pair/codes` | cookie | `{ kind: "device" \| "node" }` | `{ code, expires_at }` |
| `GET /api/me` | cookie | none | `{ device, name }`, or 401 |
| `GET /api/nodes` | cookie | none | `NodeSummary[]` |
| `GET /api/sessions` | cookie | none | `SessionSummary[]`, newest first |
| `POST /api/sessions` | cookie | `{ client_request_id, prompt, node, harness, model, repo: RepoRef }` | `{ session }`; the same `client_request_id` returns the same session |
| `GET /api/sessions/:ulid/events?after=<seq>&limit=<n>` | cookie | none | `{ events: Event[], last_seq }` |
| `GET /api/sessions/:ulid/events/by-eid/:eid` | cookie | none | `{ seq }`, or 404 |
| `GET /api/sessions/:ulid/stream?after=<seq>` (WebSocket) | cookie | none | frames `{ t: "events", events: Event[] }` |
| `POST /api/sessions/:ulid/approvals` | cookie | `{ request_id, option_id }` | `{ seq }`; 409 `already_decided` with the first decision, `unknown_request`, or `session_ended`; 400 `bad_option` |
| `POST /api/sessions/:ulid/cancel` | cookie | `{ client_request_id }` | `{ seq }`; 409 `session_ended` |
| `GET /healthz` | none | none | `ok` |

There is no bootstrap route. First enrollment uses the bootstrap codes in §3.

```ts
interface SessionSummary {
  session: SessionId; title: string; state: SessionState; node: NodeId
  harness: HarnessId; model: string; created_at: string; updated_at: string
  last_seq: Seq; pending_approvals: number
}
interface NodeSummary { node: NodeId; name: string; online: boolean; last_seen: string; capabilities: NodeCapabilities }
```

On stream connect, the SessionDO sends every event after `after`, then live
events. On reconnect, the PWA passes its `last_seq`. The reducer drops
anything already applied, so overlap is harmless. The PWA reads a session only
through the stream. It never calls `GET .../events`.

`SessionDO.init`, called by the `UserDO` on create, appends three events in one
transaction: `epoch` (actor `control_plane`, `eid` `cp/<ulid>/epoch/16`),
`prompt` (actor `user` with the creating device, `eid` `cp/<ulid>/prompt`) and
`status queued` (actor `control_plane`, `eid` `cp/<ulid>/queued`). The
`prompt` is the `start_session` command.

### 1.6 Durable Object tables

All three classes keep `meta(key TEXT PRIMARY KEY, value TEXT)` with
`schema_version = 1` and migrate forward on wake (§3.1). DOs are addressed by
name only. The Worker name is `control-plane` and the class names are
`UserDO`, `SessionDO` and `NodeDO`. These names are permanent (M0-2), so the
product's working name stays out of them.

**`UserDO`**, named `user:default` (one user in M1):

```sql
devices(device_id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('node','device')),
        name TEXT, credential_kind TEXT CHECK (credential_kind IN ('token_sha256','ed25519')),
        credential TEXT UNIQUE,            -- token sha256 hex today; a public key later (§10)
        created_at TEXT, last_seen TEXT, revoked_at TEXT)   -- auth rejects revoked_at IS NOT NULL now
pairing_codes(code_sha256 TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('node','device')),
              created_by TEXT,             -- a device id, or 'bootstrap'
              expires_at INTEGER, claimed_by TEXT)
claim_attempts(bucket TEXT PRIMARY KEY, window_start INTEGER, failures INTEGER)  -- 'global' and 'ip:<addr>'
sessions(session TEXT PRIMARY KEY, title TEXT, state TEXT, node TEXT, harness TEXT, model TEXT,
         created_at TEXT, updated_at TEXT, last_seq INTEGER, pending_approvals INTEGER)
create_requests(client_request_id TEXT PRIMARY KEY, session TEXT, init_done INTEGER)
objects(name TEXT PRIMARY KEY, class TEXT, created_at TEXT)     -- §3.1 registry
```

`sessions` is a projection. The SessionDO pushes a summary to the UserDO after
each append that changes the summary. An alarm deletes expired codes and
retries `create_requests` rows with `init_done = 0`.

**`SessionDO`**, named `session:<ulid>`:

```sql
events(seq INTEGER PRIMARY KEY, eid TEXT NOT NULL UNIQUE, v INTEGER, ts TEXT, epoch INTEGER,
       actor TEXT, origin TEXT,          -- 'cp' or the node id, from the eid prefix
       type TEXT, payload TEXT, body_sha256 TEXT, causation_id TEXT, node_seq INTEGER)
CREATE INDEX events_origin_node_seq ON events(origin, node_seq);
```

`meta` also holds `session`, `node`, `harness`, `model`, `repo`, `epoch`,
`kick_pending` and the serialized `SessionView`. Every other projection is
rebuilt by folding `events` through `reduceSession`, so the M1 `SessionDO` has
no other tables. The node's last `node_seq` is
`SELECT max(node_seq) FROM events WHERE origin = ?`. Stream subscribers are
hibernatable WebSockets with an attachment `{ device, after }`.

**`NodeDO`**, named `node:<ulid>`:

```sql
delivery(session TEXT PRIMARY KEY, acked_seq INTEGER, in_flight_seq INTEGER)  -- cache, rebuildable
```

`meta` also holds `node`, `name` and `capabilities`. Whether the node is online
comes from `ctx.getWebSockets()` and the auto-response timestamp, never from a
stored flag.

### 1.7 Node local state

`<node data>/node.sqlite`, through `rusqlite` with bundled SQLite, file mode 0600:

```sql
identity(key TEXT PRIMARY KEY, value TEXT)            -- node id, token, control plane URL, node_bin, harness_dir, claude_bin
outbox(eid TEXT PRIMARY KEY, session TEXT, node_seq INTEGER, body TEXT,
       created_at TEXT, acked_seq INTEGER, UNIQUE(session, node_seq))
jobs_seen(eid TEXT PRIMARY KEY, session TEXT, seq INTEGER, done_at TEXT)
sessions(session TEXT PRIMARY KEY, acp_session_id TEXT, worktree TEXT, branch TEXT,
         harness TEXT, model TEXT, state TEXT, adapter_pgid INTEGER, adapter_start_time TEXT,
         last_checkpoint TEXT)
pending_checkpoint(session TEXT PRIMARY KEY, status_eid TEXT, stop_reason TEXT, state TEXT)
```

An event goes into `outbox` before it is sent, inside the same transaction
that assigns its `node_seq`. A node crash mid-turn marks the session `failed`
on restart. Resuming a harness turn is not in M1.

The node token lives only in `identity`. It is never written to the work root,
to a worktree, to the harness's temp `HOME` or `CLAUDE_CONFIG_DIR`, or to the
harness env. The node data dir and the work root are separate directories
(`--data` and `--work-root`).

### 1.8 Workspace

- The repo comes from the job's `repo` field. M1 offers one, `{ provider: "node_local", node, name: "scratch" }`, at `<work root>/repos/scratch`. The node creates it with `git init` and an empty initial commit if it is missing.
- On `start_session` the node runs `git worktree add -b alethio/<ulid> <work root>/worktrees/<ulid> HEAD`. A retry that finds the worktree on that branch reuses it.

**Every git command the node runs** uses a hardened invocation, because the
repo, its config and its hooks sit where the agent can write:

- env built from empty: `PATH`, `LANG`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_TERMINAL_PROMPT=0`, `HOME` set to an empty temp dir, and no node secrets;
- `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c diff.external= -c core.attributesFile=/dev/null`;
- `git commit --no-verify --no-gpg-sign`;
- a config audit first. The node reads `git config --list --show-scope` for the repo and the worktree. If any key matches `filter.*`, `include.*`, `includeIf.*`, `diff.*`, `core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, `core.editor`, `core.pager`, `gpg.*` or `alias.*`, it commits nothing and emits an `error` event. Filters only run when a config defines them, so the audit also covers `.gitattributes`.

**Checkpoint order at the end of a turn**, when `git status --porcelain` is not empty:

1. Mint `status_eid` for the end-of-turn `status` event. Write `pending_checkpoint(session, status_eid, stop_reason, state)`.
2. Check that `HEAD` is `refs/heads/alethio/<ulid>`. If the agent switched branches or detached `HEAD`, emit `error` and skip the commit. Count commits between `last_checkpoint` and `HEAD` as `agent_commits`.
3. `git add -A` and `git commit` with four `--trailer` flags (git 2.43 has `--trailer`). The author is `Alethio Agent <agent@localhost>`.
4. In one outbox transaction, append `workspace` (with `causation_id = status_eid`), then `status` (with `eid = status_eid` and the `stop_reason`), and delete the `pending_checkpoint` row.

With a clean tree, the node skips steps 1 to 3 and emits only the `status`.
The log therefore reads `..., workspace, status done`. The reducer applies the
`workspace` event while the session is still running.

Crash recovery. On start, for each `pending_checkpoint` row, the node reads the
branch head. If that commit's `Causation-Id` equals `status_eid`, it runs step
4 with the recorded `stop_reason` and `state`. If not, it emits `status failed`
with `eid = status_eid` and `detail: "node restarted before checkpoint"`. In
both cases the `Causation-Id` of every commit on the branch resolves to an
event in the log.

Trailers:

- `Agent-Session` is the session id. `Causation-Id` is `status_eid`. `Harness` is `claude-code`.
- `Model` is the latest `usage.served_model`. When Claude reported none, the value is `unreported:<configured model>`, so a check for `deepseek-flash` fails.

Provenance trusts the log, not git. A checkpoint is a commit named in a
`workspace` event. Commits the agent makes itself can carry any trailers, so
they are counted in `agent_commits` and never treated as checkpoints.

## 2. Repository layout

```
package.json  pnpm-workspace.yaml  pnpm-lock.yaml  tsconfig.json   pnpm 10 workspace, root typecheck
Cargo.toml  Cargo.lock                                    workspace members: apps/node, packages/protocol/rust
apps/
  control-plane/
    wrangler.jsonc        name "control-plane", main "dist/worker.js", no_bundle, 3 sqlite classes; deploy-only in M1
    workerd.capnp         the one local config: sockets from env, localDisk, constant uniqueKeys, bindings fromEnvironment
    build.mjs             esbuild: src + generated web assets -> dist/worker.js; fails over the size budget
    src/index.ts          router: /healthz, /api/*, /node/connect, static assets, Origin check
    src/user-do.ts  src/session-do.ts  src/node-do.ts  src/auth.ts  src/allow.ts (per-source allow-list)
    src/generated/web-assets.ts   (gitignored; built from apps/web/dist)
    test/*.test.ts        node --test against a real workerd
  node/                   crate alethio-node (lib + bin)
    Cargo.toml
    harness/claude-code/package.json   workspace package pinning @agentclientprotocol/claude-agent-acp 0.100.0
    src/main.rs           subcommands: serve, enroll; run-once only with feature "test-auto-allow"
    src/connector.rs      WebSocket, hello, resend, backoff, job dispatch, ping text
    src/outbox.rs         node.sqlite
    src/supervisor.rs     ACP client, permission wait, cancel (from M0-3)
    src/process.rs        spawn with current_dir, process group, PDEATHSIG, orphan reaping
    src/mapping.rs        ACP update -> EventBody, one table, chunk coalescing
    src/launch.rs         per-harness launch profile, env from empty
    src/workspace.rs      worktree, hardened git, checkpoint with trailers
    tests/                mapping fixtures, workspace, reconnect against workerd
  web/                    PWA (Preact + esbuild), served by the Worker
    src/main.tsx  src/store.ts  src/views/{Pair,SessionList,NewTask,Session,RawEvents}.tsx
    src/tokens.css  src/app.css  public/manifest.webmanifest
    build.mjs
  desktop/
    README.md             deferred to after M1 (§9); not a workspace member
packages/
  protocol/
    rust/                 crate alethio-protocol (source of truth, ts-rs derives, bin list-variants)
    ts/                   @alethio/protocol: generated/, index.ts, session.ts (reducer), parse.ts
    fixtures/valid/<variant>/*.json  fixtures/invalid/<variant>/*.json  fixtures/acp/
scripts/
  check-pins.mjs  protocol-gen.sh  protocol-check.sh  dev-local.sh  fake-node.mjs
  smoke-acp.sh  smoke-m1-api.sh  test-all.sh  e2e-m1.sh
  e2e/m1.mjs  e2e/view.mjs  e2e/lib.mjs
```

Choices, with the alternatives considered:

| Decision | Chosen | Rejected, and why |
|---|---|---|
| Where the protocol types live | Rust with `ts-rs` derives; generated TypeScript is committed; `protocol-check.sh` regenerates and diffs | TS to JSON Schema to `typify`: three tools and weaker Rust enums. Hand-written twins: drift shows up only where a fixture covers it. |
| How untrusted frames are validated | Hand-written `parse.ts`, held to the Rust parser by a differential corpus: every variant has valid and invalid fixtures, and both parsers must agree on every file | `schemars` plus a JSON Schema validator in the Worker: Ajv compiles with `new Function`, which Workers forbid, and a precompiled validator is one more generator to keep in sync. |
| How the Worker serves the PWA | `build.mjs` turns `apps/web/dist` into a module of `path -> bytes` | The wrangler `assets` key: M0-2 showed Celld rejects Cloudflare-only keys, and bare workerd support for it is unverified. |
| Local config | `workerd.capnp` only, with constant `uniqueKey`s `control-plane-UserDO`, `control-plane-SessionDO`, `control-plane-NodeDO` | Also serving locally from `wrangler.jsonc`: M0-1 found it generates its own disk service with dev defaults, which gives a second storage identity. |
| Node to control plane topology | One socket per node, ending in `NodeDO`, which calls `SessionDO.append` | One socket per session to `SessionDO`: more sockets, and job delivery for a session that does not exist yet has nowhere to go. |
| Job authority | Commands are log events in `SessionDO`; `NodeDO` holds a delivery cursor cache | A job queue in `NodeDO`: lost on hand-off or migration (M4). |
| `Causation-Id` value | `eid` | `seq`: the node would have to wait for an ack before committing, which ties git to control plane uptime. |
| TypeScript tests | `node --test` (Node 22 strips types) against a real workerd | vitest with the Workers pool: it runs Miniflare, not the workerd binary M1 ships. |
| PWA framework | Preact with a store around the shared reducer | Plain DOM: the streaming session view re-renders often and would end up as a hand-written diff. |

TypeScript files import each other with explicit `.ts` extensions, because
Node's type stripping does not resolve extensionless paths. `protocol-gen.sh`
writes `index.ts` with `export * from "./X.ts"`, and the generated files use
`import type` only. The root `tsconfig.json` sets
`allowImportingTsExtensions` and `noEmit`.

Pinned versions, read from the registries on 2026-11-05. U0 pins them exactly
and `check-pins.mjs` enforces it.

| Thing | Version |
|---|---|
| workerd | `1.20261104.1` (same as M0-1) |
| `agent-client-protocol` crate | `=5.0.0` |
| `@agentclientprotocol/claude-agent-acp` | `0.100.0` (its SDK `0.3.316` was built for CLI 2.1.316), with `/opt/node22/bin/claude` 2.1.318 via `CLAUDE_CODE_EXECUTABLE`. M0-3 ran exactly this skew and passed. U9 re-checks it. |
| `ts-rs` / `tokio-tungstenite` / `rusqlite` (bundled) / `ulid` / `nix` | `12.0.1` / `0.30.0` / `0.41.1` / `3.0.0` / read at U0 and pinned with `=` |
| `preact` / `esbuild` / `typescript` / npm `ulid` | `11.1.1` / `0.28.2` / `7.0.2` / `3.0.2` |
| `@fontsource/instrument-sans` / `@fontsource/ibm-plex-mono` | `5.3.0` / `5.3.0`, latin subset woff2 only |
| `wrangler` | read at U0 and pinned, used only to lint `wrangler.jsonc` |
| Playwright | `1.63.0` (preinstalled, with Chromium) |
| Toolchain | node 22.23.4, pnpm 10.28.0, cargo 1.97.0, git 2.43.0 |

**Runtime packaging in M1.** The node runs from the repo checkout. `alethio-node
enroll` records three paths in `identity`: `node_bin` (from `--node-bin`, or
`node` on `PATH`), `harness_dir` (default `<repo>/apps/node/harness`, installed
by `pnpm install --frozen-lockfile`) and `claude_bin` (from `--claude-bin`, or
`claude` on `PATH`). `hello` reports the adapter and CLI versions it found. An
installer that bundles Node.js and the adapter comes with the desktop shell (§9).

## 3. Pairing, one user, no accounts

**Threat model.** The harness runs as the same OS user as the node and the
control plane. In Claude's `default` mode, writes and shell commands need an
approval, but Read, Grep and Glob run with no prompt. So the agent can read any
file the user can read, and `/proc/<pid>/environ` of the user's processes.

M1 defends against these:

- **Credential confusion.** Nothing the agent can read without an approval yields a credential that can approve, create sessions or mint codes. The node token is readable in `node.sqlite`, but it authenticates `/node/connect` only. The workerd environ holds only code hashes. No bootstrap file exists.
- **Forged user actions from the node link.** The allow-list in §1.4 keeps a node, or anyone with its token, from writing `approval`, `prompt` or `cancel_request`, from using actor `user`, and from touching another node's sessions.
- **Code execution through the node's git.** §1.8 hardens every git call.
- **Cross-site requests to the local control plane.** `Origin` is checked, and the cookie is `SameSite=Strict`.

M1 does not defend against these:

- An agent with the token impersonating the node for that node's own sessions. Agent and node events in those logs are only as trustworthy as the node's user account.
- An approved write or shell command that edits control-plane storage, the node database or another process. Approval is the only gate there. Running the harness as a separate user or in a sandbox is later work.
- A device credential stored on the same machine as the agent. The e2e "phone" is a Chromium profile on the same host, so its cookie is readable in tests. A real phone's is not. This is why desktop approvals wait for harness isolation (§9).

**Flow.**

1. On a fresh control-plane data dir, `scripts/dev-local.sh` generates two one-time codes in memory: a node code and a device code. Each is 10 digits from a CSPRNG, shown as `48291-30571`. It starts workerd with `ALETHIO_BOOTSTRAP_CODES="<sha256(node code)>:node,<sha256(device code)>:device"`. Only hashes reach workerd. No file holds a code.
2. It pipes the node code to `alethio-node enroll --code-stdin`, which calls `POST /api/pair/claim { kind: "node" }` and stores the returned token in `identity`.
3. It prints the device code once: `PAIRING_CODE 48291-30571 kind=device expires_in=3600s`.
4. On the phone, the PWA has no cookie, so it shows the pairing screen. You type the code. `POST /api/pair/claim { kind: "device" }` enrolls the phone and sets the cookie.
5. A bootstrap code of a kind is honored only while no unrevoked credential of that kind exists, and for at most one hour after the `UserDO` first sees its hash. After the first claim of each kind, bootstrap codes of that kind are dead for good, even if workerd restarts with the same env. `dev-local.sh` passes `ALETHIO_BOOTSTRAP_CODES` only when it created the data dir.
6. After that, only a paired device mints codes, through `POST /api/pair/codes { kind }`. A second phone uses a `device` code, and a second node (M4) uses a `node` code. Codes minted this way expire after 10 minutes and are single use.
7. Bad claims are rate limited, not burned. Each client address (`CF-Connecting-IP` when present, otherwise `local`) gets 5 failures per 10 minutes, and the whole `UserDO` gets 20. Over the limit, claims get 429 with `Retry-After` and live codes stay valid. Twenty guesses at a 10-digit code succeed with probability 2e-9.
8. Workerd binds `127.0.0.1` by default. `--listen <addr>` adds a second socket on a LAN or Tailscale address for a manual phone test, adds its origin to `ALETHIO_ORIGINS`, and prints that the cookie is not `Secure` on plain HTTP.

## 4. UI scope

Phone first, at 390x844.

Screens:

1. **Pair.** One 10-digit input with a numeric keypad, a **Pair** button and an inline error.
2. **Sessions.** One row per session with the title, a state pill in the status color, the node name and relative time. A count badge shows pending approvals. A **New task** button sits in the thumb zone. The list polls `GET /api/sessions` every 3 s while visible.
3. **New task.** A sheet with a prompt textarea, then node, harness and model as read-only chips (one choice each in M1), then repo (`scratch`) and **Start**. A double tap sends the same `client_request_id`, so it cannot start two sessions.
4. **Session.** The header has the title, the state pill and the model. Below it is the timeline:
   - the prompt bubble;
   - assistant text in Instrument Sans;
   - thoughts collapsed by default, in IBM Plex Mono at `ink-muted`;
   - tool cards that update in place as patches arrive (title, kind, status, input summary);
   - a checkpoint card with the short sha, branch and files changed;
   - a usage line with tokens used out of the window. No cost is shown, because the harness figure is untrusted.

   While an approval is pending, the approval card is pinned above the safe area. It shows the tool title and the input it was joined to (for Write, the path and the first lines of the content). The allow option uses `accent` on `on-accent`, and reject is a secondary button. A **Stop** button cancels the session. While the stream reconnects, a thin bar shows "Reconnecting". A **Raw events** toggle lists one row per event with `seq`, `type` and `actor` (the "one click down" of §9). Unknown types show here with their original type.

   Test hooks: raw rows carry `data-testid="raw-event"`, `data-seq`, `data-eid` and `data-type`. Tool cards carry `data-testid="tool-card"` and `data-tool-call-id`. Approval cards carry `data-testid="approval-card"` and `data-request-id`.

Design tokens live in `apps/web/src/tokens.css` as custom properties. The app is
dark only in M1.

```css
:root {
  --bg: #091010; --surface: #0f1616; --raised: #161e1f; --sunken: #060b0b;
  --line: #262e2f; --line-strong: #677373;
  --ink: #e4ebeb; --ink-muted: #a6b2b3;
  --accent: #e2b25c; --on-accent: #201504;
  --status-running: #6accfd; --status-waiting: #f8d264;
  --status-done: #5fc995; --status-failed: #ef635d;
  --radius-sm: 4px; --radius-md: 8px; --radius-lg: 12px;
  --font-sans: "Instrument Sans", system-ui, sans-serif;
  --font-mono: "IBM Plex Mono", ui-monospace, monospace;
  color-scheme: dark;
}
* { scrollbar-width: thin; scrollbar-color: var(--line-strong) transparent; }
::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--line-strong); border-radius: 999px; }
```

The fonts come from the `@fontsource` packages and are served by the Worker as
latin-subset woff2. The PWA loads nothing from a third-party host. There is no
service worker in M1, so the PWA is online only.

## 5. Units

Each unit ends in a check command and the output that counts as green. Commit
after each green unit.

**Throughput checkpoint.**

- **Blocking first steps.** U0 to U2 (scaffold with every dependency pinned, protocol, reducer). One owner, in order. Every package codes against them.
- **Independent workstreams.** After U2, three builders work in parallel. Inside a workstream, a unit starts only after the previous unit of that workstream is green. Across workstreams, a unit starts when the units in its **Needs** column are green.
- **Shared mutable state.** Separated before work starts. Directory ownership is in the table below. Every dependency is pinned in U0, so builders never edit `package.json` at the root, `pnpm-lock.yaml`, `Cargo.toml` at the root or `Cargo.lock`. A builder that needs a dependency or a protocol change asks the coordinator, who edits it and reruns `protocol-check.sh`. `test-all.sh` discovers suites (`pnpm -r test`, `cargo test --workspace`), so builders do not edit it either. Ports are split per suite: 8790 dev, 8791 to 8793 control-plane tests, 8794 view test, 8795 and 8796 e2e (loopback and non-loopback), 8797 `smoke-m1-api.sh`.
- **Smallest safe decomposition.** One coordinator for U0 to U2, three builders, then the coordinator again for U11, U14 and U15.

Directory ownership after U2:

| Owner | Writes | Reads only |
|---|---|---|
| control-plane builder | `apps/control-plane/**`, `scripts/dev-local.sh`, `scripts/fake-node.mjs` | `packages/protocol/**` |
| node builder | `apps/node/**`, `apps/desktop/**` (the deferral README only), `scripts/smoke-acp.sh` | `packages/protocol/**`, `apps/control-plane/workerd.capnp` and `scripts/dev-local.sh` (to start workerd in tests) |
| web builder | `apps/web/**`, `scripts/e2e/view.mjs` | `packages/protocol/**`, `scripts/fake-node.mjs`, `scripts/dev-local.sh` |
| coordinator | root `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.json`, `Cargo.toml`, `Cargo.lock`, `.gitignore`, `packages/protocol/**`, `scripts/check-pins.mjs`, `scripts/protocol-*.sh`, `scripts/test-all.sh`, `scripts/smoke-m1-api.sh`, `scripts/e2e-m1.sh`, `scripts/e2e/m1.mjs`, `scripts/e2e/lib.mjs`, `docs/M1-PLAN.md` | everything |

| # | Owner | Needs | Unit | Check command | Green when the output shows |
|---|---|---|---|---|---|
| U0 | coordinator | | Workspace scaffold. Root `package.json`, `pnpm-workspace.yaml`, root `tsconfig.json`, Cargo workspace (`apps/node`, `packages/protocol/rust`), `.gitignore` (`dist/`, `target/`, `node_modules/`, `.e2e/`, `src/generated/web-assets.ts`), every dependency of every unit pinned per §2, `scripts/check-pins.mjs`, and `scripts/test-all.sh`. | `node scripts/check-pins.mjs && pnpm install --frozen-lockfile && cargo build --workspace --locked -q && pnpm -r --if-present typecheck && scripts/test-all.sh` | `OK pins: <n> npm exact, <m> cargo "=", 0 ranges, packageManager pnpm@10.28.0`, exit 0. `check-pins.mjs` fails on any `^`, `~`, `*`, `x`, `latest` or tag in a `package.json`, on any Cargo dependency without `=`, and on a missing lockfile. Planting a `^` in a scratch copy prints `RANGE <file> <dep>` and exits 1. |
| U1 | coordinator | U0 | Protocol crate with every shape in §1, `ts-rs` export, brand post-processing, `parse.ts`, the `list-variants` bin, and fixtures. Each event variant, frame variant and API body has at least one valid and one invalid fixture. Invalid ones include a node-only frame carrying `approval`, an unknown actor kind, a missing field, a wrong type and an oversize event. M0-3 `wire.log` lines go into `fixtures/acp/`. | `scripts/protocol-check.sh` | `OK protocol: generated TS matches Rust`; `OK fixtures: <n> valid, <m> invalid, rust and ts agree on all`; `OK coverage: every variant has valid and invalid fixtures`; `OK brands: <k> @ts-expect-error assignments rejected by tsc`; `OK unknown: future event type parses as unknown in rust and ts`; `OK import: apps/control-plane imported @alethio/protocol under node --test`. A Rust field rename without a regenerate prints `DRIFT packages/protocol/ts/src/generated/<File>.ts` and exits 1. |
| U2 | coordinator | U1 | `reduceSession` with the §1.3 table, tool-call folding, chunk coalescing, seq dedupe, and unknown tolerance. | `pnpm --filter @alethio/protocol test` | `ℹ fail 0`. Named tests include `replaying a prefix is a no-op`, `patch before create is kept and folded when create arrives`, `thought and answer chunks coalesce separately`, `approval clears waiting only when none pending`, `terminal closes pending approvals`, `workspace before status done is applied`, `unknown type is counted and ignored`, and `envelope v2 is counted and ignored`. |
| U3 | control-plane | U2 | Control-plane skeleton. Router, `/healthz`, the three empty DO classes, `workerd.capnp` with constant `uniqueKey`s, `wrangler.jsonc` (deploy only), `build.mjs` with the size budget, and `dev-local.sh` (makes the data dir and bootstrap codes, starts workerd, waits for listen). | `scripts/dev-local.sh --check` | `OBSERVE healthz: ok`, `OBSERVE workerd: workerd 2026-11-04`, `OBSERVE bundle_gzip_bytes: <n> budget 1048576`, `OBSERVE wrangler_lint: ok, same classes, no cloudflare-only keys`, and `OBSERVE restart_same_storage: ok` |
| U4 | control-plane | U3 | Pairing in `UserDO`: bootstrap codes from hashes, claim for both kinds, codes minted by a paired device, rate limits, `revoked_at` and `credential_kind` checked in auth, `Origin` check, `/api/me`, and the expiry alarm (TTL injectable). | `pnpm --filter @alethio/control-plane test -- --test-name-pattern=pairing` | `ℹ fail 0`, covering `bootstrap node code works once`, `bootstrap device code dead after first device`, `bootstrap codes dead after restart with same env`, `node token cannot mint codes`, `device mints node and device codes`, `claim sets HttpOnly SameSite=Strict cookie`, `code is single use`, `code expires by alarm`, `bad claims get 429 and live codes still work`, `revoked device gets 401`, and `post with foreign Origin gets 403` |
| U5 | control-plane | U4 | `SessionDO` log. `init` (epoch, prompt, queued, idempotent), `append(batch)` with node authority, the per-source allow-list, origin-namespaced `eid`, `body_sha256` conflict detection, size caps, `node_seq` derived from `events`, the summary push, `GET events`, `by-eid`, and the stream with `after`. The kill test runs 16 sessions with concurrent appenders, sends `kill -9` during appends, restarts, and resends. It repeats rounds (at most 10) until at least one event was persisted but not acked at the kill. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern=session-log` | `ℹ fail 0`, covering `init twice is one epoch, prompt and queued`, `foreign node batch rejected`, `node approval event rejected`, `node actor user rejected`, `node eid with cp prefix rejected`, `same eid different body rejected and logged`, `oversize event rejected`, and `gap check survives restart`. Plus `OBSERVE resend_after_kill: sent=<n> logged=<n> duplicates=0 gaps=0 persisted_unacked_at_kill=<k>` with `k >= 1` |
| U6 | control-plane | U5 | `NodeDO`. Node socket auth (node token on this route only), `hello`/`welcome`, event forwarding with ack after commit, one batch in flight, delivery derived from `commandsAfter`, the kick alarm, auto-response liveness. Tested with `scripts/fake-node.mjs`. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern=node-link` | `ℹ fail 0`, covering `job redelivered after reconnect until acked`, `jobs for one session arrive in seq order`, `delivery cache wiped still delivers every command once after dedupe`, `kick alarm delivers after a failed kick`, `second batch waits for ack`, `ping answered without waking the object`, and `offline after liveness window without ping` |
| U7 | control-plane | U6 | Client API. Idempotent create through `UserDO` and `SessionDO.init` (with the init-failure window), list, approvals appended by `SessionDO.decide` with the cookie's device as actor, cancel as `cancel_request`, and every 409. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern=client-api` | `ℹ fail 0`, covering `same client_request_id returns same session`, `init failure is retried by alarm`, `second approval gets 409 with first decision`, `option_id must be one offered`, `unknown request gets 409`, `decision after terminal gets 409`, `approval actor is the cookie device`, `node token on approvals gets 401`, and `node token on sessions gets 401` |
| U8 | node | U2 (code), U6 (check) | Node connector and outbox. `serve`, `enroll`, resend in order, backoff (250 ms doubling to 5 s), job dedupe by `eid`, ping text. The integration test runs a real workerd and a scripted ACP stand-in that emits 200 events over 4 s, kills workerd at event 50, and restarts it 2 s later. | `cargo test -p alethio-node --test reconnect -- --nocapture` | `OBSERVE emitted=200 logged=200 duplicates=0 gaps=0 buffered_while_down>=1` and `test result: ok`. This is the deterministic buffering proof. |
| U9 | node | U8 | Supervisor and mapping. The M0-3 launch profile, env from empty, temp `HOME`. Spawn through `process.rs`: `Command::current_dir(worktree)`, `env_clear`, `process_group(0)`, `PR_SET_PDEATHSIG` SIGKILL, and the child's stdio handed to the ACP connection. Kill the group on terminal state. On start, reap groups recorded in `sessions` whose `/proc` start time still matches. Set the Claude `mode` config option to `default` explicitly. Mapping table with chunk coalescing. A per-session ACP wire log (`<node data>/wire/<ulid>.jsonl`) that records each inbound `session/update` with the `eid` it mapped into. `run-once` exists only with feature `test-auto-allow`. | `cargo test -p alethio-node mapping process`, then `scripts/smoke-acp.sh` (one `deepseek-flash` turn) | `test result: ok` (covering `coalesced chunks keep every _meta`, `child dies with parent`, `group killed on terminal`, `orphan reaped on start`, `serve build has no run-once`). Then `OBSERVE versions: claude=2.1.318 adapter=0.100.0`, `OBSERVE mode: default`, `OBSERVE hello_txt: hi`, `OBSERVE approvals: >=1`, `OBSERVE served_model: deepseek-flash`, `OBSERVE wire_updates_mapped: all`, and `RESULT PASS` |
| U10 | node | U8 | Workspace. Worktree per session, hardened git, the config audit, the checkpoint order with `pending_checkpoint`, crash recovery, `agent_commits`, branch check, reuse on retry. No model call. | `cargo test -p alethio-node workspace` | `test result: ok`, covering `checkpoint has four trailers`, `workspace precedes status in outbox`, `causation id is the status eid`, `no commit when tree clean`, `start twice reuses worktree`, `planted hook does not run`, `planted fsmonitor does not run`, `filter in config blocks commit with error`, `switched branch emits error and no commit`, `agent commits counted`, `crash after commit completes checkpoint on restart`, `crash before commit emits failed`, and `node env has no token` |
| U11 | coordinator | U7, U9, U10 | Headless wiring. Real workerd, real node, real Claude Code, driven through the HTTP API with no browser, plus the security negatives against the live stack. | `scripts/smoke-m1-api.sh` | `OBSERVE file_absent_while_pending: true`, `OBSERVE state: done`, `OBSERVE hello_txt: hi`, `OBSERVE trailers: Agent-Session Causation-Id Harness Model`, `OBSERVE causation_is_status_eid: true`, `OBSERVE node_token_approvals: 401`, `OBSERVE node_token_pair_codes: 401`, `OBSERVE harness_env_has_token: false`, and `RESULT PASS` |
| U12 | web | U2 (code), U4 (check) | PWA shell. Tokens, fonts, Pair, Sessions and New task screens, manifest, and serving from the Worker. | `node scripts/e2e/view.mjs --screens` | `OBSERVE body_bg: rgb(9, 16, 16)`, `OBSERVE fonts_loaded: Instrument Sans, IBM Plex Mono`, `OBSERVE horizontal_overflow: none`, `OBSERVE third_party_requests: 0`, `OBSERVE service_workers: 0`, and PNGs in `.e2e/screens/` |
| U13 | web | U12, U7 (check) | PWA session view. Store around `reduceSession`, the timeline, the approval card, Stop, Raw events, and reconnect with `after`. Driven by `fake-node.mjs` replaying a fixture with two approval requests and an unknown event type, with a workerd kill in the middle. | `node scripts/e2e/view.mjs --session` | `OBSERVE approval_cards: one per request_id`, `OBSERVE rendered_equals_log: true` (raw rows, tool cards and approval cards), `OBSERVE unknown_event_rendered_raw: true`, `OBSERVE events_get_requests: 0`, `OBSERVE reconnects: 1`, and `RESULT PASS` |
| U14 | coordinator | U11, U13 | Acceptance script, §6. | `scripts/e2e-m1.sh`, run until two consecutive runs pass under the §6 retry policy | `VERDICT: PASS` on two consecutive runs |
| U15 | coordinator | U14 | Full suite, then push. | `scripts/test-all.sh`, then the push steps below | Every suite green, last line `ALL GREEN <n> suites`, then `git push origin main` exits 0 |

**U15 push steps.** The user asked for a push to `main` after each milestone
is done and tested. That instruction governs here, over the harness default of
not pushing. The push is a plain fast-forward `git push origin main`. No force,
no `--force-with-lease`, no branch deletion. If `main` moved on the remote, the
coordinator stops and reports instead of rebasing. Staging names M1 paths
explicitly: `git add package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.json Cargo.toml Cargo.lock .gitignore apps packages scripts docs/M1-PLAN.md`.
`git add -A` and `git add .` are never used, because `ph.html` is untracked and
unrelated and the `docs/architecture-v0.2` branch is not part of M1. Before the
commit, `git diff --cached --stat` must list no path outside those.

Each unit stays small. If one grows past about 400 changed lines, split it
before writing more.

## 6. Acceptance evidence: `scripts/e2e-m1.sh`

One rerunnable script. It prints `OBSERVE` lines and ends with
`VERDICT: PASS|FAIL|INCONCLUSIVE <one line>`. It exits non-zero unless PASS.
It is safe to run twice in a row.

"Phone" here means Chromium with mobile emulation. Scenario A runs on loopback,
and one leg loads the PWA from the container's non-loopback address. Neither is
a real phone on a real network.

**Retry policy.** A failure of a model-behavior precondition is
`INCONCLUSIVE`, not `FAIL`. The preconditions are: no `tool_call` within 120 s
of `running`, no `approval_request` before the turn ends, or the model ended
the turn without writing `hello.txt` after an allow. The script retries an
`INCONCLUSIVE` scenario up to twice with a fresh session and prints each try.
Every other failure (product, protocol, UI, infra) is `FAIL` and is never
retried. "Two consecutive runs pass" counts runs, not tries, and every try's
`OBSERVE` lines stay in the log.

Setup:

1. Build. Run `pnpm install --frozen-lockfile`, `pnpm -r build`, and `cargo build --release -p alethio-node` (default features, so no `run-once`).
2. Make a fresh run dir, `.e2e/run-<timestamp>/` with `cp/`, `node/`, `work/` and `home/`. Kill leftover processes on ports 8795 and 8796. A `trap` stops everything on exit.
3. Start workerd from `apps/control-plane/workerd.capnp` on `127.0.0.1:8795` and on `<non-loopback address>:8796` (the first address of `hostname -I`), with storage in `cp/` and both origins in `ALETHIO_ORIGINS`. `dev-local.sh` makes the bootstrap codes.
4. Enroll and start `alethio-node serve` under `env -i` and the M0-3 allowlist (`PATH`, `LANG`, proxy variables, CA variables). The node gets `ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic`, `ANTHROPIC_AUTH_TOKEN=proxy-injected`, model `deepseek-flash`, and a temp `HOME` and `CLAUDE_CONFIG_DIR` under `home/`.
5. Read `PAIRING_CODE` from `dev-local.sh`.
6. Launch Chromium through Playwright with viewport 390x844, `deviceScaleFactor: 3`, `isMobile: true` and `hasTouch: true`. An init script installs a `MutationObserver` that records the wall-clock time each `raw-event` row first appears. The script listens to `page.on('websocket')` and records every `framereceived` on the stream socket, and counts requests to `/events`.

Scenario A, the happy path, on loopback:

1. Pair with the code. Tap **New task**, type `create hello.txt containing hi`, and tap **Start**.
2. Wait up to 120 s for an approval card. While it is shown, assert `hello.txt` is absent from the worktree. Tap allow on every approval card as it appears, recording each `request_id`.
3. Wait up to 180 s for the state pill to read `done`.
4. Assert each of these:
   - **gate**: `hello.txt` was absent at every approval card and is present after the last tap. Each `approval` event has actor `{ kind: "user", device }` where `device` is the id `GET /api/me` returns in the page.
   - **file**: `<work>/worktrees/<ulid>/hello.txt` holds `hi`, with or without a trailing newline.
   - **commit**: read the four trailers with `git -C <worktree> log -1 --format='%(trailers:key=...,valueonly)'`. `Agent-Session` equals the session id. `Harness` is `claude-code`. The branch is `alethio/<ulid>`.
   - **causation**: `Causation-Id` equals the `eid` of the last event, which is `status done` with a `stop_reason`. The `workspace` event right before it has `causation_id` equal to the same `eid` and `commit` equal to `HEAD`. `GET .../events/by-eid/<Causation-Id>` returns that status event's `seq`.
   - **model**: the last `usage.served_model` is non-null and is `deepseek-flash`, and the `Model` trailer equals it.
   - **streamed**: the page made 0 requests to `/events`. Every event with `seq` above the page's first render arrived in a stream WebSocket frame. The latency from the node's `ts` to the row's first DOM appearance has p95 under 1000 ms, over events after `running`.
   - **one card per request**: the PWA rendered exactly one approval card per `request_id`, and every request has a decision.
   - **log equals render**: the list of `(seq, eid, type)` is identical in three places. The first is the PWA's Raw events DOM. The second is `GET /api/sessions/<ulid>/events?after=0`. The third is the SessionDO's `events` table, read with `python3` from the `.sqlite` file under `cp/` after a clean workerd stop and restart. Seqs run `1..N` with no gap, and `eid`s are unique. The rendered tool cards equal the distinct `tool_call_id`s in the log, and the rendered approval cards equal the distinct `request_id`s.
   - **wire equals log**: every `session/update` line in the node's wire log names exactly one `eid`, and that `eid` is in the log. Coalesced chunks account for every update in order (`parts` sums to the update count, and `meta` holds each update's `_meta`). Any update without an `eid` must be one the mapping table marks as dropped, and the script prints the count per kind.

Scenario A2, non-loopback leg:

1. A fresh browser context loads `http://<non-loopback address>:8796/`, pairs with a `device` code that the first device mints through `POST /api/pair/codes`, and opens the Scenario A session.
2. Assert the cookie is set without `Secure`, `/api/me` works, the stream connects, and the Raw rows equal the log. A `POST` with an `Origin` of another host gets 403.

Scenario R, reject:

1. Start a session with the same prompt. Tap reject on every approval card.
2. Wait for a terminal state. Assert `hello.txt` is absent from that worktree and no `workspace` event names a commit that contains it.

Scenario S, Stop while an approval is pending:

1. Start a session with the same prompt. When the approval card shows, tap **Stop**.
2. Assert the log holds `cancel_request` with the device as actor, then `status cancelled` with `stop_reason` `cancelled` (ACP `Cancelled`), that the approval shows `closed: session_ended`, that `hello.txt` is absent, and that no adapter process from that session's group is alive.

Scenario B, workerd restart:

1. Start a session with the same prompt. When the first `message_chunk` row renders, `kill -9` workerd. Keep it down for 3 s, then start it again on the same `cp/` dir.
2. When an approval card shows, `kill -9` workerd again, keep it down for 3 s, and restart it. Tap allow only after the PWA shows it reconnected. The decision must reach the node over its new socket.
3. Wait for `done`. Assert the Scenario A checks again (the latency check skips the two downtime windows), plus these:
   - **no loss**: every `eid` in the node's `outbox` (read from `node.sqlite` with `python3`) is in the log exactly once.
   - **no duplicate**: `eid` is unique in the log, and `node_seq` runs `1..M` with no gap.
   - **reconnected**: the PWA showed "Reconnecting" and recovered both times, and the node reconnected both times.

Buffering while the control plane is down is reported here
(`events_buffered_while_down`) but not asserted, because the agent may be idle
or waiting on the approval during the kill. U8 proves buffering
deterministically.

Observations printed: `OBSERVE scenario_a.events`,
`OBSERVE scenario_a.first_event_to_done_ms`, `OBSERVE scenario_a.latency_p95_ms`,
`OBSERVE scenario_b.downtime_ms`, `OBSERVE scenario_b.events_buffered_while_down`,
`OBSERVE scenario_b.node_reconnect_ms`, `OBSERVE scenario_b.pwa_reconnect_ms`,
`OBSERVE tries` (per scenario), and `OBSERVE tokens_used` (sum of the last
`usage.used` per session). The model spend is four `deepseek-flash` turns per
run (A, R, S, B), plus any `INCONCLUSIVE` retries.

Per-package tests, all run by `scripts/test-all.sh`:

| Package | Command | Covers |
|---|---|---|
| root | `node scripts/check-pins.mjs`, `pnpm -r --if-present typecheck` | pins, `tsc --noEmit` on every package |
| `packages/protocol` | `scripts/protocol-check.sh`, `cargo test -p alethio-protocol`, `pnpm --filter @alethio/protocol test` | drift, differential fixtures, brands, reducer |
| `apps/control-plane` | `pnpm --filter @alethio/control-plane test`, `scripts/dev-local.sh --check` | pairing, session log, node link, client API, security negatives, size budget, all on real workerd |
| `apps/node` | `cargo test -p alethio-node` | mapping, process lifecycle, workspace hardening, outbox, reconnect against real workerd |
| `apps/web` | `pnpm --filter @alethio/web test` and `node scripts/e2e/view.mjs` | store, screens, session view with the fake node |

`test-all.sh` makes no model calls. `smoke-acp.sh`, `smoke-m1-api.sh` and
`e2e-m1.sh` are the only scripts that spend tokens.

## 7. Feature playbook trail

| Step | Status for M1 |
|---|---|
| 1. `how` over the affected subsystem | Done in this plan, from §2 to §5, §7.2, §10 and §12 of the architecture doc and the M0-1, M0-3 and M0-4 READMEs and code. Revision 2 adds the threat model and the review critique. |
| 2. `architect` for parallel design exploration | Alternatives are recorded in the table in §2. A parallel exploration is still open for the PWA session view (U13), because it has several valid layouts. Run it there. |
| 3. Throughput checkpoint | §5, with directory ownership. |
| 4. Delegate code-writing | Per §5: coordinator for U0 to U2, three builders, then the coordinator for U11, U14 and U15. |
| 5. Verify on the matching surface | §6. The PWA in Chromium at phone size, once from a non-loopback address. The node with real Claude Code on DeepSeek. |
| 6. Small, ordered commits | One commit per green unit, staged by explicit path. |
| 7. `interrogate` if contested | Candidates are the `eid` versus `seq` choice for `Causation-Id`, the forward-pointing `Causation-Id`, and jobs derived from the log. |
| 8. Opening a PR | The user asked for a push to `main` after M1 is tested, so U15 replaces the PR. |

## 8. Proposed follow-ups to the architecture doc

These are not applied. The coordinator decides whether to fold them into §4
after M1.

- §4 event: add `v`, `eid` (namespaced by origin) and `node_seq` to the envelope. Add the types `epoch`, `usage`, `harness_update`, `workspace`, `cancel_request` and `unknown` with the payloads in §1.2. `message_chunk` gains `channel`, `parts` and `meta`. `tool_call` becomes create-then-patch. Readers tolerate unknown types.
- §4 `NodeDO`: "job queue" becomes "delivery cursor over commands in each `SessionDO` log".
- §5 connector: "resumes from the last acknowledged `seq`" becomes "resends unacknowledged `eid`s in `node_seq` order, one batch in flight per session".
- §7.2: `Causation-Id` holds the `eid` of the turn's end `status` event, and rewind maps it to a `seq`. Provenance trusts commits named in `workspace` events, not trailers alone.
- §10: add the M1 threat model from §3, and the rule that a node credential authenticates only the node link.

## 9. Open decisions

- **Follow-up prompts.** M1 sessions are one turn. Adding turns needs a `prompt` command after the first and a composer. It is the first item after M1.
- **Desktop shell (Tauri).** Deferred out of the M1 gate. It needs system packages (`libwebkit2gtk-4.1-dev` and others), a workerd sidecar, an embedded node lifecycle and an installer that bundles Node.js and the adapter. Its webview must not approve with a credential stored on the same machine as an unsandboxed harness (§3). So it either enrolls as a device only once the harness runs isolated, or it ships view-only first. `apps/desktop/README.md` records this.
- **Service worker and offline shell.** Cut from M1. It returns with a cache-versioning test.
- **Harness isolation.** Running the harness as a separate user or in a sandbox, so reads of node and control-plane files stop working. Needed before desktop approvals.
- **Real phone reach.** M1 proves the flow on loopback and once from the LAN address. A real phone needs Tailscale, a tunnel or a cloud replica (§13 question 6). `--listen` allows a manual test.
- **Approval timeout.** M1 waits forever for an answer. A default of deny-after-N-minutes is a product call.
- **Auto-response on Celld.** `setWebSocketAutoResponse` is verified on workerd in U6. Celld is checked at the next portability run.

## Decisions

Review critique of revision 1. Every point not listed here was applied as
written, in the section named in parentheses: 1 (§3, §1.4, §1.7), 2 (§1.4,
§1.6, U5, U7), 3 (§1.8, U10), 4 (§2, U9, §6), 5 (§1.5, §3, §6), 6 (§1.8, §6),
7 (§1.4), 8 (§1.4, §1.5, §1.6), 10 (§1.1, §1.2, §1.6), 12 (§1.2), 13 (§6),
14 (§6, U9), 15 (§6), 17 (§2, U0, U1), 20 (§1.4), 21 (§2, U9), 22 (§5).

Rejected or changed, one line each:

- **1, "codes minted only by a paired device or a one-time code never stored".** Applied, except that workerd receives the code's SHA-256 in its env, because the `UserDO` must verify the first claim and a hash gives a reader nothing to claim with.
- **9, "emit a `cancelled` decision event on terminal".** Changed to a reducer rule (`closed: session_ended`), because the terminal `status` arrives inside a node batch and the reducer ignores anything after it, so a derived close gives the same view on every replica with no control-plane write spliced into the node's batch.
- **9, `approval` outcome `cancelled`.** Dropped from `ApprovalDecision`, because nothing appends it any more; the ACP `Cancelled` permission outcome stays a node-to-harness detail.
- **11, "generate schemas (`schemars`)".** Rejected in favor of the negative-fixture option the critique offered, because a JSON Schema validator in the Worker needs Ajv's `new Function` (forbidden in Workers) or another generator; the differential corpus makes the Rust parser the oracle for `parse.ts`.
- **13, "exactly one `GET /events` in scenario A".** Changed to zero, because the stream sends the backlog on connect and the PWA has no reason to call `GET`; any call is then a sign of polling.
- **15, "kill workerd while an approval is pending, to test job redelivery".** Applied as a second kill in Scenario B, but it proves delivery over a new socket, not redelivery of an unacked job, which only a fake node can hit on purpose; that stays in U6.
- **16, "add a test-only fault hook".** Rejected, because the bundle is identical on every target (M0-2) and a hook would ship to Cloudflare; U5 instead repeats kill rounds until `persisted_unacked_at_kill >= 1`.
- **17, "U3's wrangler leg leaves the secret binding and storage identity untested".** Resolved by removing the wrangler leg (see 18); there is no bootstrap secret binding any more.
- **18, "test data written under one config is read under the other".** Rejected in favor of the critique's other option, dropping local wrangler serving, because M1 ships only the capnp sidecar; `wrangler.jsonc` stays for deploys and is linted.
- **19, "say how the desktop webview gets its own device credential".** Answered as a constraint in §9 rather than a mechanism, because under the §3 threat model no credential on the agent's machine is safe until the harness is isolated.
- **19, "service worker: cut or add a versioning test".** Cut.
