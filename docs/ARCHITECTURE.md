# Architecture (draft v0.1)

Status: proposal. Nothing here is implemented yet. Items marked **[verify]** are
assumptions to be confirmed by a spike before we build on them.

## 1. What this is

A desktop app (Tauri; macOS, Windows, Linux) plus a durable control plane that
lets one person run **any coding/agent harness with any model**, from desktop or
phone, with **one** set of skills, MCP servers and instructions shared across all
of them — and with every prompt, tool call and decision visible and replayable.

Two layers of UX over the same engine:

- **Low level** — pick harness × model, inspect raw event logs, edit skills/MCP,
  permissions, budgets.
- **High level** — task-oriented UI for non-technical users; the same events,
  progressively disclosed.

### The promise (what we are judged on)

1. **One config, every harness.** Skills, MCP servers, instructions and
   permissions are defined once and compiled into each harness's native format.
2. **Nothing hidden.** Every session is an append-only event log. Every model
   call, tool call, sub-agent spawn and approval is in it.
3. **Nothing lost.** State lives in Durable Objects; the app crashing, the laptop
   sleeping or moving from local to a server does not lose work.
4. **Runs where you want.** The same control-plane code runs locally, on your
   own server (Celld) or on Cloudflare, and you can migrate between them.

### Non-goals

- Extracting or reusing subscription tokens outside their official harness.
  **Harnesses own their auth.** We launch the official binary; it uses the
  login the user already has. Our gateway only uses API keys.
- Bundling proprietary harness binaries (e.g. Claude Code). Users install them;
  we detect and drive them.

## 2. Topology

```
 ┌──────────── Clients ────────────┐
 │  Desktop UI (Tauri webview)     │
 │  Phone (PWA served by Worker)   │
 └───────────────┬─────────────────┘
                 │ HTTPS + WebSocket
 ┌───────────────▼─────────────────────────────────────────┐
 │ CONTROL PLANE  — one Workers bundle, three targets:      │
 │   local: workerd sidecar inside the Tauri app            │
 │   self-host: Celld (fleet on your VPS / home server)     │
 │   cloud: Cloudflare Workers + Durable Objects            │
 │                                                          │
 │   UserDO · SessionDO · DeviceDO · RegistryDO             │
 └───────────────▲─────────────────────────────────────────┘
                 │ outbound WebSocket (no inbound ports)
 ┌───────────────┴─────────────────────────────────────────┐
 │ DESKTOP NODE  (Rust, inside the Tauri app)               │
 │   Harness supervisor (ACP)  · Model gateway              │
 │   MCP hub                   · Skills compiler            │
 │   CUA manager (VM by default)                            │
 │   Secrets: API keys + harness logins NEVER leave here    │
 └──────────────────────────────────────────────────────────┘
```

The control plane is the **only** thing clients talk to. The desktop node is the
**only** thing that executes code, touches files or controls a screen. Durable
Objects cannot spawn processes, so this split is forced, not stylistic.

## 3. Control plane: one bundle, three targets

All control-plane code is written against the **standard Workers + Durable
Objects API** (SQLite-backed storage, alarms, hibernatable WebSockets, RPC) and
configured with `wrangler.jsonc`. No target-specific code paths in DO classes.

| Target | Runtime | Storage | Use |
|---|---|---|---|
| **Local** | `workerd` binary shipped as a Tauri sidecar | `durableObjectStorage: localDisk` in app data dir | Default. Offline, single machine. |
| **Self-host** | Celld (Deno, Apache-2.0, beta) | Per-cell SQLite replicated to your bucket (S3/R2/GCS/Azure) | Your server; phone access without Cloudflare. |
| **Cloud** | Cloudflare Workers + DOs | Cloudflare | Zero-ops remote. |

Constraints that shape the design:

- **workerd `localDisk` DO storage is marked experimental** [verify: durability,
  alarms firing after restart, behaviour on Windows]. This is the riskiest
  dependency of the "run locally" requirement and is spike #1.
- **Celld**: beta (v0.6.x), no Windows, peer traffic is plaintext (private
  network / Tailscale only), transactions capped at 30 s, no DO jurisdiction
  support. Fine for a single-user self-host node.
- **Object IDs differ per backend** (Celld derives IDs via HMAC over script and
  class name). **Rule: address every DO by name (`idFromName`/`getByName`) and
  never persist raw IDs.** Names are what make migration possible.
- Local mode + phone requires the phone to reach the laptop: Tailscale or a
  Cloudflare Tunnel in front of the local workerd. Pure local without either =
  desktop only.

### Migration (local → server, server → cloud, and back)

DOs cannot be enumerated and their storage is backend-specific, so migration is
an explicit, designed-in protocol, not an afterthought:

1. **Registry.** `UserDO` records the name of every DO it creates (sessions,
   devices, registries). This is the enumeration source.
2. **Export/import contract.** Every DO class implements RPC methods
   `exportSnapshot(): Snapshot` and `importSnapshot(s: Snapshot)`. A snapshot is
   versioned JSONL of the DO's SQLite tables plus its pending alarm.
3. **Schema versions.** Each DO keeps a `schema_version` row and runs forward
   migrations on wake, so snapshots from older versions import cleanly.
4. **`agentctl migrate --from <url> --to <url>`**: puts the source in read-only
   mode, walks the registry, copies each object, verifies counts/hashes,
   flips the desktop node and clients to the new URL, then (optionally) wipes
   the source.

Migration is tested in CI from M1 onward (local workerd → second local workerd).

## 4. Durable Objects

| DO | Key (name) | Holds |
|---|---|---|
| `UserDO` | `user:<id>` | Profile, device list, object registry, global budgets. |
| `SessionDO` | `session:<ulid>` | Append-only event log; A2A task state; mailbox; parent/children links; budget counters. One per agent run, including sub-agents. |
| `DeviceDO` | `device:<id>` | Live WebSocket to a desktop node; job queue; heartbeat. Jobs for a sleeping laptop **queue here until it reconnects** (v0 decision; cloud sandboxes later). |
| `RegistryDO` | `registry:<user>` | Versioned skills, MCP server definitions, instructions, permission policies, harness/model profiles. Single source of truth. |

Event log entries are the product's backbone: `{seq, ts, session, actor,
type, payload}` where `type` ∈ `prompt | model_call | message_chunk |
tool_call | tool_result | approval_request | approval | spawn | a2a_message |
status | error`. UIs (desktop, phone, high-level) are all projections of it.

## 5. Desktop node

Rust crate inside the Tauri app; long-lived, survives window close (tray).

- **Connector** — outbound WebSocket to the control plane; device keypair;
  resumes from last acked event seq.
- **Harness supervisor** — launches harnesses as subprocesses speaking **ACP**
  (Agent Client Protocol) over stdio and translates ACP updates into our
  event log. Also answers ACP permission requests by routing them to the user
  (desktop or phone).
- **Model gateway** — local HTTP server exposing Anthropic-compatible and
  OpenAI-compatible endpoints, routing to any provider by profile. Harnesses
  are pointed at it (`ANTHROPIC_BASE_URL`, Codex custom provider, Pi
  provider config). Every model call is logged.
- **MCP hub** — the app is itself an MCP server. Each harness is configured with
  exactly one MCP entry: the hub. The hub proxies to the user's real MCP
  servers, enforces permission policy and logs every call. It also provides
  our own tools (`agents.*`, see §7).
- **Skills compiler** — renders `RegistryDO` skills/instructions into each
  harness's native layout (`.claude/skills`, `AGENTS.md`, Pi config, …) in a
  per-session working dir. Generated files are marked and never hand-edited.
- **CUA manager** — wraps cua. Default target is a sandboxed VM; controlling the
  host desktop is an explicit, per-session opt-in with phone approval.

## 6. Harness × model matrix (v0)

| Harness | Adapter | Models |
|---|---|---|
| Claude Code | Zed's Claude Code ACP adapter | Claude via user's own login; **or** any model via gateway |
| Codex | `codex-acp` | OpenAI via user's own login; or gateway (OpenAI-compatible) |
| Pi | community `pi-acp` (wraps `pi --mode rpc`) — MVP-quality, pin version [verify which fork] | Any; Pi is multi-provider natively |
| DeepSeek | *model, not a harness* | Native Anthropic-format API at `api.deepseek.com/anthropic` → plugs into Claude Code directly; OpenAI-format for Codex/Pi |

DeepSeek-in-Claude-Code is the first real test of "any harness × any model".
Known caveats: DeepSeek ignores `anthropic-beta`/`anthropic-version` headers and
maps Claude model names to its own; harnesses tuned for Claude will behave
worse with other models. The UI states this instead of pretending parity.

## 7. Agents talking to agents

### 7.1 Cross-harness sub-agents

Sub-agents are spawned through **our MCP hub**, so they work identically from
every harness without per-harness hacks:

```
agents.spawn({ harness, model, task, skills?, budget?, wait? }) -> { sessionId }
agents.wait(sessionId) -> result
agents.status(sessionId)
agents.cancel(sessionId)
```

`spawn` creates a child `SessionDO` linked to its parent, and the desktop node
launches the requested harness. A Claude Code session can spawn a Pi sub-agent
on DeepSeek and a Codex sub-agent on GPT, and the full tree is visible in one
view.

**Harness-native sub-agents** (e.g. Claude Code's built-in task tool) are only
partly visible through ACP. Policy option per profile: *allow native* (faster,
less visible) or *route through `agents.spawn`* (fully logged). Default: route
through ours — "nothing hidden" wins.

### 7.2 A2A

- **Internal model = A2A's data model** (Task, Message, Artifact, task states).
  Sessions talk to each other via DO RPC carrying A2A-shaped payloads, so
  exposing them externally is a thin HTTP binding, not a translation layer.
- **Outbound:** external A2A agents are reachable as MCP tools
  (`a2a.call(agentCardUrl, message)`), discovered via
  `/.well-known/agent-card.json`.
- **Inbound:** any session or saved "agent profile" can be published as an A2A
  endpoint with its own Agent Card, behind auth.
- Spec version: target A2A **v1.0** [verify final status; some implementations
  still on 0.3].

### 7.3 Sub-agent ↔ sub-agent ("SA2SA") [definition to confirm]

Interpreted as sibling/peer messaging without routing through the parent:

```
agents.send(to: sessionId | role, message)
agents.inbox(since?)
```

Each `SessionDO` has a mailbox. Peer messaging is where multi-agent systems go
chaotic, so it is constrained by default:

- Messages are only allowed within one **task tree** (same root session) unless
  explicitly granted.
- Every tree has a **budget** (tokens, $, wall time) and **max depth/fan-out**,
  enforced in `SessionDO`, not trusted to the harness.
- Loop detection: a cap on message rounds between the same pair.
- Every message is an event in both sessions' logs.

## 8. Security model

- Device keypairs; phone and desktop are enrolled devices of a `UserDO`.
- Secrets (API keys, harness logins) stay on the desktop node; the control
  plane never sees them.
- Approval policy per action class (shell, file write outside workspace,
  network, CUA host control, A2A inbound) — approvals can come from the phone.
- MCP hub is the enforcement point for tool permissions across all harnesses.
- Celld peer traffic over a private network only; local workerd bound to
  localhost (tunnel for phone).

## 9. Repository layout (planned)

```
apps/
  desktop/        Tauri app (Rust node + webview UI)
  control-plane/  Workers bundle (DOs, API, PWA hosting) + wrangler.jsonc
  web/            Shared UI (desktop webview + phone PWA)
packages/
  protocol/       Event log schema, snapshot format, A2A types (TS + Rust codegen)
  agentctl/       CLI: deploy, migrate, inspect
docs/
```

## 10. Milestones

- **M0 — spikes (de-risk before building):**
  1. workerd sidecar with SQLite DO + alarms + restart survival on macOS,
     Windows, Linux.
  2. Same bundle deployed unchanged to Celld (`celld dev`) and Cloudflare.
  3. Drive Claude Code over ACP from Rust, with DeepSeek through
     `ANTHROPIC_BASE_URL`.
- **M1 — vertical slice:** start a Claude Code session from the phone PWA, it
  runs on the desktop, every event streams live; snapshot export/import works.
- **M2 — one config, every harness:** Codex + Pi, model gateway, MCP hub,
  skills compiler.
- **M3 — agent graph:** `agents.spawn` across harnesses, budgets, mailbox,
  A2A in/out.
- **M4 — run anywhere:** `agentctl deploy` + `migrate` between local, Celld,
  Cloudflare.
- **M5 — CUA** in VM, host opt-in.
- **M6 — high-level UI** for non-technical users.

## 11. Open questions

1. "SA2SA" — confirm the meaning (§7.3).
2. Pi ACP adapter: which fork to adopt, or write our own over `pi --mode rpc`.
3. Phone reachability in local mode: Tailscale vs Cloudflare Tunnel as the
   default recommendation.
4. Multi-user: single-user only for now, or design `UserDO` for teams?
