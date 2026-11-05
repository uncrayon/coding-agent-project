# M2 plan: one config, every harness

Status: plan, revision 2. Nothing in this document is built yet. It extends
[`ARCHITECTURE.md`](ARCHITECTURE.md) and [`M1-PLAN.md`](M1-PLAN.md). Section
numbers like §6.2 point at the architecture doc. "M1 §1.8" points at the M1
plan. Revision 2 answers the review of revision 1; §9 lists what it changed and
why, and what it rejected.

**[P0]** marks a fact that only running a harness can settle. Each one names
its allowed outcomes here. The probe unit P0 writes its findings to
`docs/M2-P0.md`, a separate file, and never edits this plan. U0 applies an
outcome that this plan allows as data (profile tables, pins). An outcome
outside the allowed set stops the run, and this plan is revised and reviewed
again before U0.

## Goal

The same task, with the same skill and the same MCP server, runs end to end on
Claude Code, Codex and DeepSeek Harness (`dsh`), and on Pi if its adapter
works. Every model call goes through the node's model gateway, which computes
the cost itself. Every MCP tool call goes through the node's MCP hub, and no
repo-local MCP config reaches a harness. The skill files the node generated
are in each harness's native place. From the phone you pick harness, model and
effort when you start a task, and a settings view shows which harnesses each
node has installed and connected.

M2 is done when `scripts/e2e-m2.sh` prints `VERDICT: PASS` on two consecutive
runs, with at most one retry per harness across both runs, `scripts/e2e-m1.sh`
still prints `VERDICT: PASS` once, and `scripts/test-all.sh` prints `ALL
GREEN`. Then the M2 paths are pushed to `main` (U17).

The invariant "every model call goes through the gateway" is stated for
sessions in auth mode `gateway_api_key`, the only mode M2 launches. A future
`harness_login` session (Claude Code on the user's own Claude login) calls its
provider directly by design. §1.2 defines how such a session reports spend so
that adding it later changes no event shape.

Out of scope for M2:

- OAuth logins and `harness_login` launches. M2 ships the policy table and the API-key path only (§6.2).
- Budgets and spend limits (M3). M2 records cost. The only limit is a test-mode guard in the gateway (§1.8).
- An `ask` verdict that reaches the phone, MCP servers over HTTP downstream of the hub, and hub-native tools (`agents.*`, `board.*`). The shapes already carry `ask` (§1.2, §1.4) so M3 adds behaviour, not fields.
- Editing skills, MCP servers or policies in the PWA. The registry is written through the API.
- Follow-up prompts, sub-agents, a second node, the Tauri shell.
- Calling OpenRouter. Its route is configured and unit-tested without a call, because no OpenRouter key is available in this session.

Carried over from the M1 review, all in scope: (a) sanitize the `Model`
trailer, (b) a panicking session task still ends the session, (c) the pairing
rate limit cannot be exhausted by a stranger, (d) pairing codes stored with a
salted slow hash, (e) the PWA stops reconnecting on permanent errors, (f) e2e
runs keep screenshots on pass, (g) one esbuild setup for the Worker bundle.

## What M2 reuses

| From | Reused as |
|---|---|
| M0-3 | The `dsh` launch (`node …/dsh/lib/bin.js --profile acp`, `DSH_HOME` under a temp home), its config options (`model` with opaque ids like `["deepseek-official","deepseek-flash"]`, `reasoning_effort`), and the fact that `dsh` asks only on sandbox escalation and offers no `allow_always`. The ACP `mcpCapabilities` it saw: Claude adapter `http` and `sse`, `dsh` `http`. |
| M1 | The supervisor, outbox (`Store::append`), protocol crate with the TS/Rust drift check, reducer, allow-list, approval flow, PWA store, `dev-local.sh`, `e2e/lib.mjs`, and the M1 e2e as a regression. |
| Measured on 2026-11-05 for this plan | DeepSeek serves the OpenAI **Responses** API at `https://api.deepseek.com/responses` (a 47-token call returned `status: completed` with `usage.input_tokens_details.cached_tokens`). Codex 0.165.0 rejects `wire_api = "chat"` ("no longer supported", from the binary's strings). The egress proxy injects the DeepSeek key into any request to `api.deepseek.com`, with or without an `Authorization` header, and a direct request that bypasses the proxy gets 401. Codex and Pi 1.5.0 read project skills from `.agents/skills`; Pi also reads `.pi/skills` and has its own MCP client (`~/.pi/agent/mcp.json`). `dsh` reads `.agents/skills` and `.dsh/skills`, instructions from `AGENTS.md` or `CLAUDE.md`, and its endpoint from `DEEPSEEK_BASE_URL` (Anthropic Messages format), and it accepts ACP `mcpServers` of type `stdio` (absolute command) and `http`. |
| Read in `@agentclientprotocol/claude-agent-acp` 0.100.0 `dist/acp-agent.js` for revision 2 | The adapter passes `_meta.claudeCode.options` keys through an allowlist that includes `strictMcpConfig`, `settingSources`, `effort` and `mcpServers`. It defaults `settingSources` to `["user", "project", "local"]`, so without `strictMcpConfig` a repo's `.mcp.json` and `.claude/settings.json` reach Claude Code. |

Prices, read on 2026-11-05 from `https://api-docs.deepseek.com/quick_start/pricing`,
per 1M tokens, USD. This table is the only pricing M2 ships:

| Model | Input, cache hit | Input, cache miss | Output | Peak windows (UTC, Mon to Fri) |
|---|---|---|---|---|
| `deepseek-flash` | 0.003 off-peak, 0.006 peak | 0.15 off-peak, 0.30 peak | 0.60 off-peak, 1.20 peak | 01:00 to 04:00 and 06:00 to 10:00 |

Assumptions about billing, recorded rather than verified:

- A request is priced by the tier at its `started_at` (when the gateway sent it upstream). DeepSeek does not document how it bills a request that straddles a window edge. A mismatch costs at most one request's difference per edge.
- Chinese public holidays are off-peak at DeepSeek. The table does not model them, so the gateway over-estimates on those days.
- A stream cut short (client abort, upstream failure) is priced from the usage the gateway saw, flagged `partial`. DeepSeek may bill tokens the gateway never received, so a partial call can under-estimate.

## 1. Data shapes

These come first. Every later unit codes against them. New wire shapes go in
`packages/protocol/rust` (the source of truth) and are generated into
`packages/protocol/ts/src/generated/` by `scripts/protocol-gen.sh`.
`scripts/protocol-check.sh` fails on drift and on any disagreement between the
Rust and TypeScript parsers, as in M1 U1. Shapes are written in TypeScript
because that is what the generated files look like. Node-local shapes that
never cross the wire are Rust only and are marked so.

### 1.1 New identifiers and enums

```ts
type ModelCallId = string & { __brand: "ModelCallId" }   // "mc_<ulid>", minted by the gateway
type HubCallId   = string & { __brand: "HubCallId" }     // "hc_<ulid>", minted by the hub
type ProviderId  = string & { __brand: "ProviderId" }    // ^[a-z][a-z0-9-]{0,31}$, open set: "deepseek", "openrouter"
type SkillName   = string & { __brand: "SkillName" }     // ^[a-z0-9][a-z0-9-]{0,63}$ (Agent Skills rule)
type McpServerName = string & { __brand: "McpServerName" } // ^[a-z][a-z0-9_]{0,15}$, no "__"
type EnvName     = string & { __brand: "EnvName" }       // ^[A-Z][A-Z0-9_]{0,63}$
type RuleId      = string & { __brand: "RuleId" }        // ^[a-z0-9][a-z0-9-]{0,31}$, unique within a tool_policy
type RegistryVersion = number & { __brand: "RegistryVersion" } // 0 = empty; +1 per write

type Effort = "low" | "medium" | "high" | "max"
type Wire = "anthropic_messages" | "openai_responses" | "openai_chat"   // openai_chat only if P0 keeps it (§1.8)
type ApprovalModel = "per_tool" | "escalation_only" | "none"
type HarnessState = "ready" | "not_installed" | "broken"
type AuthMode = "gateway_api_key" | "harness_login"       // M2 launches gateway_api_key only
type Verdict = "allow" | "deny" | "ask"                   // "ask" parses; M2 refuses to store or apply it
```

`Effort` is ours, not a harness's. §1.7 maps it per harness. `null` means the
harness default.

`McpServerName` is capped at 16 characters so that an exposed tool name fits
Claude's 64-character limit with its `mcp__alethio__` prefix (§1.8).

### 1.2 Events

Three new node-sourced event types join `EventBody`, so `TYPE_NAMES` grows
from 14 to 17. Readers that predate them already store them as `unknown` (M1
§1.2), so an M1 replica keeps working.

```ts
type EventBody = /* M1 variants */
  | { type: "model_call"; payload: ModelCall }   // one per request that reached the gateway with a known session
  | { type: "mcp_call";   payload: McpCall }     // one per tools/call, from the hub
  | { type: "compiled";   payload: Compiled }    // once per session start, from the supervisor

interface ModelCall {
  call_id: ModelCallId
  wire: Wire
  provider: ProviderId
  requested_model: string            // the "model" the harness sent
  upstream_model: string             // after the profile's mapping
  served_model: string | null        // read from the upstream response
  stream: boolean
  request_effort: string | null      // the wire's effort field, as text (table in §1.7)
  request_tools: string[]            // names from the request's tools array, at most 256; the harness's real tool list
  status: number                     // HTTP status the harness got; 0 when the gateway closed the connection
  outcome: "ok" | "upstream_error" | "client_aborted" | "gateway_error"
         | "rejected_revoked" | "rejected_limit"   // rejected_*: never sent upstream, so never billed
  partial: boolean                   // the stream ended before its final usage
  tokens: TokenCounts | null         // null when nothing upstream reported usage
  cost: Cost | null                  // null when tokens is null, the model has no price, or the usage invariant failed
  usage_raw: UsageRaw | null
  started_at: string                 // RFC 3339; selects the price tier
  ttfb_ms: number | null
  duration_ms: number
  request_bytes: number
  response_bytes: number
  error: string | null               // e.g. "usage_invariant: hit 10 + miss 5 + write 0 != total 20"
}

interface UsageRaw {
  source: "body" | "sse"
  objects: { at: string; usage: Json }[]   // at = JSON path or SSE event type, e.g. "message_start.message.usage"; verbatim
}

interface TokenCounts {
  input_total: number                // as the wire reports total input
  input_cache_hit: number
  input_cache_miss: number
  input_cache_write: number          // Anthropic cache_creation_input_tokens; 0 elsewhere
  output: number                     // reasoning included, as billed
  reasoning: number | null           // informational
}

interface Cost {
  nanousd: number                    // integer nano-USD, rounding rule in §1.8
  price_id: string                   // key into pricing.json
  tier: "peak" | "off_peak" | "flat"
}

interface McpCall {
  call_id: HubCallId
  server: McpServerName
  tool: string                       // the downstream tool name
  exposed_as: string                 // the name the harness saw
  arguments: Json                    // truncated as in M1 §1.2
  verdict: Verdict
  policy: { registry_version: RegistryVersion; rule_id: RuleId | null }   // null rule_id = default_verdict
  outcome: "ok" | "tool_error" | "denied" | "declined" | "server_error" | "unknown_tool"
         | "timeout" | "cancelled" | "result_too_large"           // "declined" is for ask in M3; M2 never emits it
  result: Json | null                // MCP CallToolResult, verbatim, truncated
  server_pid: number | null          // the downstream process that answered
  duration_ms: number
}

interface Compiled {
  harness: HarnessId
  registry_version: RegistryVersion
  registry_sha256: string
  files: { path: string; sha256: string; item: string }[]   // worktree-relative; item = "skill:stamp"
  home_files: { path: string; sha256: string }[]            // home-relative harness config the profile wrote
  skipped: { path: string; reason: "exists_not_generated" | "symlink_in_path" }[]
  mcp: { name: "alethio"; transport: "http" | "stdio_bridge"; tools: string[];
         untrusted: { server: McpServerName; launch_sha256: string }[];
         dropped: { server: McpServerName; tool: string; reason: "name_too_long" | "bad_name" }[] }
}
```

**Usage mapping, one table, one invariant.** Every wire maps its usage to
`TokenCounts` here and nowhere else (the `USAGE` column of `WIRES`, §1.8). The
invariant is `input_cache_hit + input_cache_miss + input_cache_write ==
input_total`. When it fails, `tokens` keeps what was read, `cost` is `null`,
and `error` names the mismatch, so a mapping bug is visible instead of
mis-priced.

| Wire | `input_total` | `input_cache_hit` | `input_cache_miss` | `input_cache_write` | `output` | `reasoning` |
|---|---|---|---|---|---|---|
| `anthropic_messages` | `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` (Anthropic's `input_tokens` excludes both) | `cache_read_input_tokens` | `input_tokens` | `cache_creation_input_tokens` | `output_tokens` | null |
| `openai_responses` | `input_tokens` | `input_tokens_details.cached_tokens` | `input_tokens - cached_tokens` | 0 | `output_tokens` | `output_tokens_details.reasoning_tokens` |
| `openai_chat` | `prompt_tokens` (includes cached) | `prompt_cache_hit_tokens` if present (DeepSeek), else `prompt_tokens_details.cached_tokens`, else 0 | `prompt_cache_miss_tokens` if present, else `prompt_tokens - hit` | 0 | `completion_tokens` | `completion_tokens_details.reasoning_tokens` |

Streams: Anthropic sends usage twice. Input fields come from the last object
that has them (`message_delta.usage` if it repeats them, else
`message_start.message.usage`), and `output_tokens` comes from the last
`message_delta` (it is cumulative). Responses takes `response.completed`.
Chat takes the chunk with `usage`. A missing field reads as 0, and every
object read is kept in `usage_raw`. P0 captures one stream and one body per
wire from DeepSeek, and U3 has one test per wire and mode built on them.

**Spend coverage.** `model_call` is gateway truth. The M1 `usage` event stays,
because it carries the harness's own view of the context window, but its
`harness_cost` stays untrusted and the PWA never shows it as spend. A future
`harness_login` session has no `model_call` events. Its `SessionView.spend`
will carry `source: "harness_reported"` and be shown as such. M2 sessions all
have `source: "gateway"`.

**Bypass detection.** At the end of a turn the supervisor compares the two
sources. If any `usage` event has `used > 0` and the session has no `ok`
`model_call`, it appends `error { where: "gateway", message:
"gateway_bypass_suspected" }`. This covers harnesses that emit ACP usage
(Claude Code today; P0 records which others do). For the rest the guarantee
rests on key custody (§3).

The allow-list (M1 §1.4) grows by three rows: a node may write `model_call`,
`mcp_call` and `compiled` with actor `node`. The control plane may not write
them. A node batch carrying any of them for another node's session is still
`reject forbidden`.

### 1.3 Reducer additions

`reduceSession` folds the new events with no state change:

```ts
interface SessionView {
  /* M1 fields */
  spend: { source: "gateway" | "harness_reported"; calls: number; priced_calls: number; partial_calls: number;
           nanousd: number; input_tokens: number; output_tokens: number }   // folded from model_call
  mcp_calls: { ok: number; denied: number; failed: number }                // folded from mcp_call
  compiled: Compiled | null
}
```

A `model_call` or `mcp_call` that arrives after the terminal `status` is counted
in `spend` or `mcp_calls` and in `late_events`, never dropped, because cost is
real even when it is late. The end-of-turn order in §1.8 makes this impossible
for a harness that stays inside its process group, and the e2e asserts zero.

### 1.4 Registry

`RegistryDO`, named `registry:default`, is event-sourced like the rest: a
`revisions` table is the log and the snapshot is a fold.

```ts
type RegistryItem =
  | { kind: "skill"; name: SkillName; description: string; body: string; files: SkillFile[] }
  | { kind: "instruction"; name: string; body: string; harnesses: HarnessId[] | null }   // null = all
  | { kind: "mcp_server"; name: McpServerName; command: string;      // absolute path
      args: string[]; env: [EnvName, string][]; secret_env: EnvName[] }
  | { kind: "tool_policy"; name: "default"; rules: ToolRule[]; default_verdict: "allow" | "deny" }

interface SkillFile { path: string; content: string }   // rules in §1.9; <= 64 KiB
interface ToolRule {
  id: RuleId
  server: McpServerName | "*"; tool: string             // tool exact or "*"; first match wins
  harnesses: HarnessId[] | null                         // null = every harness
  verdict: Verdict                                      // "ask" is refused at PUT in M2 (400 unsupported_verdict)
}

interface RegistrySnapshot {
  version: RegistryVersion
  sha256: string                    // of the canonical JSON (sorted keys, no whitespace) of items
  items: RegistryItem[]             // sorted by (kind, name)
}
```

A snapshot is at most 512 KiB, so a `start_session` job stays under the 1 MiB
frame cap. A missing `tool_policy` means `default_verdict: "deny"` with no
rules: an MCP server the user added is unreachable until a rule allows it.
That is the secure default and it stays.

**`secret_env` names a variable, never a secret.** Each entry is an `EnvName`.
The node resolves `X` for server `s` from the secret named `mcp/s/X` and from
nothing else (§1.6). A PUT whose `secret_env` holds anything that is not an
`EnvName` (`"deepseek"`, `"provider/deepseek"`, `"../x"`) gets 400 `bad_item`.
The node re-checks at resolve time, because a snapshot reaches it through a
job and the node does not trust the control plane's validation.

**A command needs node-side trust (§1.6).** The registry can name any command,
so a stolen phone cookie could otherwise run code on every node. The node runs
an `mcp_server` only when its launch hash is in the node's own trust table,
which only the node's local user writes.

```sql
-- RegistryDO
revisions(version INTEGER PRIMARY KEY, kind TEXT, name TEXT, op TEXT CHECK (op IN ('put','delete')),
          body TEXT, sha256 TEXT, ts TEXT, device TEXT)
```

### 1.5 Wire and API changes

```ts
interface HarnessInfo {               // M1 had id, version, adapter_version, models
  id: HarnessId
  version: string                     // "missing" when not installed
  adapter_version: string
  models: string[]                    // gateway models whose wire this harness speaks
  efforts: Effort[]                   // efforts whose wire field P0 observed (§1.7)
  state: HarnessState                 // ready = installed and an ACP initialize succeeded at node start
  detail: string | null               // why not ready
  approval_model: ApprovalModel
  auth: AuthMode
}

interface NodeCapabilities { os: string; harnesses: HarnessInfo[]; gateway: { models: GatewayModel[] } }

interface GatewayModel {
  id: string; provider: ProviderId
  available: boolean                  // the provider's key is in the node's secrets
  price: { input_cache_miss_nanousd_per_mtok: number; output_nanousd_per_mtok: number; tiered: boolean } | null
}

type Job = /* M1 */ | { kind: "start_session"; prompt: string; harness: HarnessId; model: string;
                       effort: Effort | null; repo: RepoRef; registry: RegistrySnapshot }

interface CreateSessionRequest { /* M1 */ effort?: Effort | null }        // absent parses as null
interface SessionSummary { /* M1 */ effort: Effort | null; registry_version: RegistryVersion; spend_nanousd: number }
```

New routes, all cookie-authenticated with the M1 `Origin` check on writes. A
node token gets 401 on every one.

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/registry` | none | `RegistrySnapshot` (current) |
| `GET /api/registry/versions/:v` | none | `RegistrySnapshot` at `v`, or 404 |
| `PUT /api/registry/items/:kind/:name` | `RegistryItem` (its `kind` and `name` must match the path) | `{ version }`; 400 `bad_item`; 400 `unsupported_verdict`; 413 `too_large` |
| `DELETE /api/registry/items/:kind/:name` | none | `{ version }`; 404 |

`UserDO.createSession` reads the current registry version, and
`SessionDO.init` stores that snapshot and the effort in `meta`
(`schema_version` 2). The job built from the `prompt` command carries the
snapshot. A replica or a redelivery therefore sends the same snapshot, and a
registry edit during a session changes nothing for it.

**Stream close codes (carry-over e).** The stream route answers a request it
will never serve by accepting the upgrade and closing at once, because a
browser cannot read the status of a failed upgrade. `4401` means no valid
cookie, `4403` a bad `Origin`, `4404` an unknown session. Workers on
Cloudflare accept application close codes 4000 to 4999 on an accepted socket;
M2 tests this on workerd only and the Cloudflare deploy milestone re-runs the
same check. The PWA stream state machine gains terminal states and a capped
backoff:

```ts
type Conn = "connecting" | "live" | "reconnecting" | "closed"
          | { ended: "unauthorized" | "forbidden" | "not_found" | "unreachable" }
// 4401 -> unauthorized: the app drops its device state and routes to the pairing screen.
// 4403 | 4404 -> forbidden | not_found: a banner, no retry.
// Anything else -> reconnect with backoff 1 s, 2 s, 4 s ... capped at 30 s, with +-20 % jitter.
//   10 consecutive attempts that never reach "live" -> unreachable: a banner with a Retry button.
```

### 1.6 Node-local shapes (Rust only)

```rust
/// Per-session bearer for the loopback server. 32 random bytes, base64url, prefix "alt_".
pub struct SessionToken(String);
pub struct Grant { pub session: SessionId, pub harness: HarnessId, pub model: String }
/// Lifetime = the harness process group's lifetime (§1.8), not one turn, so follow-up prompts
/// in M3 reuse it. Revoked tokens stay known (state Revoked) until the session is deleted, so a
/// late call is attributed and logged rather than lost.
pub enum TokenState { Live(Grant), Revoked(Grant) }
pub struct Tokens { /* std Mutex<HashMap<String, TokenState>>, locked only through lock_recover() */ }

/// apps/node/data/gateway-profile.json, compiled in with include_str!.
pub struct GatewayProfile { pub providers: Vec<ProviderRoute>, pub models: Vec<ModelRoute>,
                            pub helper_models: Vec<HelperRule> }
pub struct ProviderRoute { pub id: ProviderId, pub base: BTreeMap<Wire, Url>, pub auth: KeyHeader }
pub enum KeyHeader { Bearer, XApiKey }
pub struct ModelRoute { pub id: String, pub provider: ProviderId, pub upstream_model: String,
                        pub price_id: Option<String> }
/// A model name a harness sends on its own (P0 records them). Mapped to the session's model.
pub struct HelperRule { pub harness: HarnessId, pub pattern: String /* glob */ }

/// apps/node/data/pricing.json. Prices in integer nano-USD per 1M tokens: $0.003/Mtok is 3_000_000,
/// and an OpenRouter per-token price of $0.0000001234567 is 123_456_700. The loader rejects any price
/// that is not an integer in these units instead of rounding it.
pub struct PriceEntry { pub price_id: String, pub source: String, pub as_of: String,
                        pub tiers: Vec<PriceTier> }        // tiers with windows first; the windowless tier last
pub struct PriceTier { pub tier: Tier, pub windows_utc: Vec<Window>,   // Window { weekdays: "mon-fri", from: "01:00", to: "04:00" }
                       pub input_cache_hit: u64, pub input_cache_miss: u64, pub input_cache_write: u64, pub output: u64 }

/// The auth broker's table (§6.2). One row per provider.
pub struct ProviderPolicy { pub provider: ProviderId, pub subscription: SubscriptionUse,
                            pub login_owner: Option<HarnessId>, pub api_key: SecretName }
pub enum SubscriptionUse { Forbidden, BrokerOnly, NotOffered }

/// Secrets, split by capability. Secrets::open returns both halves once, in main.
pub struct ProviderSecrets { /* reads only names "provider/<ProviderId>" */ }   // moved into Gateway::new
pub struct McpSecrets { /* reads only names "mcp/<McpServerName>/<EnvName>" */ } // moved into Hub::new
impl McpSecrets { pub fn get(&self, server: &McpServerName, var: &EnvName) -> Option<String>; }
```

`McpSecrets::get` takes two validated names and builds the key itself, so the
hub cannot form a `provider/` name. `ProviderSecrets` appears only in
`secrets.rs`, `gateway/` and `main.rs`, which a grep test enforces.

`lock_recover()` is a three-line helper that takes the lock and, if it is
poisoned, takes the inner value anyway. Every critical section is a single map
insert, remove or read, so a panic cannot leave the map half-written.

The broker table for M2:

| Provider | `subscription` | `login_owner` | `api_key` | M2 status |
|---|---|---|---|---|
| anthropic | `Forbidden` | `claude-code` (official binary only) | `provider/anthropic` | Policy enforced and unit-tested. API-key path untested end to end: no key exists. |
| openai | `BrokerOnly` | none | `provider/openai` | Policy enforced and unit-tested. API-key path untested end to end: no key exists. |
| deepseek | `NotOffered` | none | `provider/deepseek` | API key through the gateway. Tested end to end. |
| openrouter | `NotOffered` | none | `provider/openrouter` | Route unit-tested, no call. |

`LaunchInput` carries `auth: AuthMode` and `login_provider:
Option<ProviderId>`, and `launch` calls `broker::check(harness, auth,
login_provider)` first. So the refusal paths have a real input:
`harness_login` for `codex` with provider `anthropic` is `forbidden_by_policy`;
`harness_login` for `claude-code` with `anthropic` is `unsupported:
harness_login not built (M2)`; `harness_login` for `codex` with `openai` is
`unsupported: broker not built (M2)`.

Rules the code enforces, each with a test: only the gateway reads a provider
secret; the hub reads only `mcp/` secrets; a launch profile never receives a
secret; a session home starts empty and never gets a copy of a harness login
file.

Node tables in `node.sqlite` (file mode 0600):

```sql
secrets(name TEXT PRIMARY KEY CHECK (name GLOB 'provider/*' OR name GLOB 'mcp/*/*'), value TEXT, updated_at TEXT)
mcp_trust(server TEXT, launch_sha256 TEXT, trusted_at TEXT, PRIMARY KEY (server, launch_sha256))
```

`launch_sha256` is the SHA-256 of the canonical JSON of the `mcp_server` item
(`command`, `args`, `env`, `secret_env`, `name`). Any change to any of them
makes a new hash, which is untrusted until the user trusts it. Subcommands:

- `alethio-node secrets set <name> --stdin` writes one secret. The name must be `provider/<id>` or `mcp/<server>/<VAR>`.
- `alethio-node mcp trust <server> <launch_sha256>` adds a trust row. `alethio-node mcp list` prints the servers in the last snapshot the node saw, each with `trusted` or `untrusted <sha>`.

The node's env no longer supplies `ANTHROPIC_*`, `DEEPSEEK_API_KEY` or
`OPENROUTER_API_KEY`, so the README's M1 run steps change (U17).

### 1.7 Harness profiles

One row per harness. A cell marked [P0] lists its allowed outcomes; P0
records which one holds in `docs/M2-P0.md` and U0 encodes it.

| | `claude-code` | `codex` | `dsh` | `pi` |
|---|---|---|---|---|
| Launch | `node <claude-agent-acp>/dist/index.js`, `CLAUDE_CODE_EXECUTABLE` | `node <codex-acp>/dist/index.js` [P0: or the package's `bin`] | `node <dsh>/lib/bin.js --profile acp` | the adapter P0 picks (criteria in §5 P0), or excluded |
| Wire to the gateway | `anthropic_messages` | `openai_responses` over HTTP [P0: HTTP, or WebSocket, which stops the run] | `anthropic_messages` | [P0: `openai_responses` or `openai_chat`] |
| Points at the gateway with | `ANTHROPIC_BASE_URL=<gw>/anthropic`, `ANTHROPIC_AUTH_TOKEN=<token>` | `$CODEX_HOME/config.toml`: `model_provider = "alethio"`, `[model_providers.alethio] base_url = "<gw>/openai/v1"`, `env_key = "ALETHIO_GATEWAY_TOKEN"`, `wire_api = "responses"` | `DEEPSEEK_BASE_URL=<gw>/anthropic`, `DEEPSEEK_API_KEY=<token>` [P0: env wins over dsh's own config, or a `$DSH_HOME` config file is written] | `$HOME/.pi/agent/models.json` provider `alethio`, key read from an env var [P0: env reference, or literal in the file] |
| Model set by | `ANTHROPIC_MODEL` and the four default-model vars (M1) | `config.toml` `model` | ACP config option `model`, value `["deepseek-official","<model>"]` | `--provider alethio --model <model>` [P0] |
| Hub entry | ACP `session/new` `mcpServers`, type `http` | ACP `mcpServers` [P0: `http`, or `stdio`, which needs U6b] | ACP `mcpServers`, type `http` | ACP `mcpServers` [P0: `http`, `stdio` via U6b, or one entry in `~/.pi/agent/mcp.json`] |
| Repo MCP configs kept out by | `_meta.claudeCode.options.strictMcpConfig: true` (passthrough read in the adapter source) | [P0: Codex ignores `.codex/config.toml` in an untrusted project (the session's `CODEX_HOME` holds no trust entry), or a `-c`/config override disables it, or the refusal rule below] | [P0: ignored, or the refusal rule] | [P0: ignored, or the refusal rule] |
| Skills | `.claude/skills/<n>/SKILL.md` | `.agents/skills/<n>/SKILL.md` | `.agents/skills/<n>/SKILL.md` | [P0: `.agents/skills` if read without project trust, else `.pi/skills`] |
| Instructions | `CLAUDE.md` | `AGENTS.md` | `AGENTS.md` | `AGENTS.md` |
| Approval model | `per_tool` | [P0: `per_tool` with `approval_policy = "untrusted"` and the `sandbox_mode` that works, or `escalation_only` with `on-request`] | `escalation_only` | `none` |
| Home | `HOME`, `CLAUDE_CONFIG_DIR` under the session home (M1) | `HOME`, `CODEX_HOME` | `HOME`, `DSH_HOME`, `DSH_AGENTS_HOME`, `DSH_TELEMETRY_DISABLED=1` | `HOME` |
| Where the session token may appear | adapter env | adapter env | adapter env | adapter env, or `models.json` if P0 found no env reference |

**Refusal rule for repo MCP configs.** For a harness where P0 shows a planted
repo-local MCP config gets loaded and no option turns that off, the profile
lists those paths, and `launch` refuses a worktree containing any of them with
`error { where: "launch", message: "repo_mcp_config <path>" }`. The session
fails before the harness starts, visibly.

**Effort mapping.** A cell is the harness-side setting and, after `→`, the
wire field P0 must observe for it. A cell P0 cannot confirm on the wire is
removed, so that `Effort` is absent from the harness's `efforts`, the picker
does not offer it, and `launch` refuses it with `unmapped_effort`.

| `Effort` | `claude-code` | `codex` | `dsh` | `pi` |
|---|---|---|---|---|
| `low` | `_meta.claudeCode.options.effort: "low"` → [P0: `output_config.effort` or `thinking.budget_tokens`] | `model_reasoning_effort = "low"` → `reasoning.effort: "low"` | config `reasoning_effort` [P0 value id] → [P0 field] | `--thinking low` → [P0 field] |
| `medium` | `"medium"` | `"medium"` | [P0] | `medium` |
| `high` | `"high"` | `"high"` | [P0] | `high` |
| `max` | `"max"` | `"xhigh"` | [P0] | `xhigh` |

Every profile adds `127.0.0.1,localhost` to `NO_PROXY` and `no_proxy`, so a
harness that inherits proxy variables still reaches the gateway directly.
Proxy variables otherwise pass through to the harness as in M1, because an
agent's own tools (web fetch, package installs) need them on a proxied
network. The node flag `--harness-proxy-env drop` removes them; the e2e uses
it (§6). The `<token>` is the session token from §1.6. No provider key is in
any cell of this table.

### 1.8 Loopback server, gateway and hub

One HTTP/1.1 server per node process, bound to `127.0.0.1` on `--local-port`
(default 0, ephemeral). The bound port goes into each launch. Each connection
runs in its own tokio task, so a panic in a handler ends that connection and
nothing else; the accept loop logs it. Routes:

| Path | Handler | Upstream |
|---|---|---|
| `POST /anthropic/v1/messages` | gateway, wire `anthropic_messages` | provider `base[anthropic_messages]` + `/v1/messages` |
| `POST /openai/v1/responses` | gateway, wire `openai_responses` | provider `base[openai_responses]` + `/responses` |
| `POST /openai/v1/chat/completions` | gateway, wire `openai_chat`, only if P0 shows a kept harness uses it | provider `base[openai_chat]` + `/chat/completions` |
| `POST /anthropic/v1/messages/count_tokens` | only if P0 shows a harness calls it; forwarded, not a model call (unbilled) | provider |
| `GET /anthropic/v1/models` | `{ data: [{ type: "model", id, display_name: id, created_at: "1970-01-01T00:00:00Z" }], has_more: false, first_id, last_id }` | none |
| `GET /openai/v1/models` | `{ object: "list", data: [{ id, object: "model", created: 0, owned_by: provider }] }` | none |
| `POST /mcp`, `DELETE /mcp` | hub, MCP Streamable HTTP, JSON responses | per-session downstream stdio servers |
| `GET /mcp` | 405 (the hub opens no server-to-client stream) | none |
| anything else | 404 | none |

**Guard.** Every request must have a `Host` of `127.0.0.1:<port>` or
`localhost:<port>` (DNS rebinding) and no `Origin` header (a browser page),
else 403. It must carry `Authorization: Bearer <token>` or `x-api-key:
<token>`. An unknown token gets 401 and a tracing warning, and no event,
because it belongs to no session. A `Revoked` token gets 401 and a
`model_call` (or `mcp_call` with `outcome: "server_error"` and the error
`revoked`) on its own session with `outcome: "rejected_revoked"`, so a late
caller is visible.

**Gateway.** One table, `WIRES`, keyed by `Wire`, holding: the model field
path, the effort extractor, the tools extractor, the `USAGE` mapping (§1.2) for
a JSON body and for an SSE stream, and the served-model path. Per request:

- Request body at most 32 MiB, read into memory once (413 above that). If the requested model maps to itself, the bytes go upstream untouched. Otherwise the body is parsed into `serde_json::Value`, `model` is replaced, and it is re-serialized; that is the one place the gateway rewrites a request. For an `openai_chat` stream it also sets `stream_options.include_usage = true` when absent.
- Request headers forwarded only from this allowlist: `content-type`, `accept`, `anthropic-version`, `anthropic-beta`, `openai-beta`, `user-agent`, `idempotency-key`, `x-stainless-*`. Every other header is dropped (`authorization`, `x-api-key`, `cookie`, `proxy-*`, `forwarded`, `x-forwarded-*`). The gateway sets the provider's auth header from `ProviderSecrets` and `accept-encoding: identity`, so the tee never sees compressed bytes.
- Model resolution: a gateway model id maps by its `ModelRoute`. A name matching a `HelperRule` for this token's harness maps to the session's model (for example a harness's built-in small-model name; P0 lists them). Anything else gets 404 `model_not_found` and a `model_call` with outcome `gateway_error`.
- Response: upstream bytes stream to the harness unchanged. A tee parses SSE events (each at most 1 MiB, else usage is abandoned with `error: "usage_unparsed"`) or, for a JSON body, buffers at most 16 MiB to read usage.
- Mid-stream upstream failure: the harness's connection is closed, and the call is logged `upstream_error`, `partial: true`, priced from the usage seen. Client disconnect: the upstream request is dropped, and the call is logged `client_aborted`, `partial: true`, priced the same way.
- Cost: `nanousd = (Σ tokens_component × price_component_nanousd_per_mtok + 500_000) / 1_000_000` in `u128`, rounded half up once per call, never per component.
- Test-mode limits, off by default: `--gateway-test-limits max_calls=<n>,max_output_tokens=<n>`. Beyond `max_calls` per session the answer is 429 and a `model_call` with `rejected_limit`. `max_output_tokens` lowers `max_tokens` or `max_output_tokens` in the request when higher. The e2e and the smoke scripts set both; product use does not.

**End of a turn.** After the ACP prompt returns, the supervisor runs these
steps in order, and the panic path in U8 runs the same steps:

1. Stop the harness process group: SIGTERM, 5 s, SIGKILL. Background calls the harness made while alive (titles, summaries, helper models) were logged as they happened.
2. `gateway.drain(session, 30 s)`: wait for that session's in-flight calls to finish and log. A call still open at the ceiling is cut and logged `client_aborted`, `partial: true`.
3. Revoke the token (`Revoked`, not removed).
4. `hub.close(session)`: kill each downstream group.
5. Checkpoint (§1.9), then the terminal `status`.

So every `model_call` precedes `workspace` and the terminal `status`, the
`Model` trailer can use them, and nothing billed is dropped. M3's follow-up
prompts keep the process and the token alive between turns and run steps 1 to
5 only when the session ends.

**Hub.** One `HubSession` per session: the downstream processes, the exposed
tool map, and the policy. Protocol:

- `initialize`: the hub answers with the client's `protocolVersion` if it is one of `2025-03-26`, `2025-06-18`, `2025-11-25`, else `2025-11-25`, and sets an `Mcp-Session-Id` header bound to the caller's session token. Every later request must carry that id with the same token: missing is 400, unknown or bound to another token is 404 (the client then re-initializes). P0 records which version each harness sends.
- Methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`, `notifications/cancelled`. Any other method is JSON-RPC error -32601. A JSON array body (batch) is -32600: batching left the spec in `2025-06-18`, and P0 confirms no harness sends one.
- `DELETE /mcp` with the id ends that MCP session (204); the `HubSession` and its downstreams stay until the Alethio session ends.
- `notifications/cancelled` for an in-flight `tools/call` is forwarded to the downstream, and the call is logged `cancelled`.
- `tools/list` is fetched from each downstream once, at `open`. A downstream's `notifications/tools/list_changed` is logged and ignored for the rest of the session.
- Exposed names are `<server>__<tool>`, at most 50 characters (so `mcp__alethio__` plus the name fits 64) and matching `^[A-Za-z0-9_-]+$`. A tool that breaks either rule is not exposed and is listed in `Compiled.mcp.dropped`. A call resolves its name through the exposed tool map, never by splitting on `__`, so a downstream tool name containing `__` works.
- Limits: request body 1 MiB (413), downstream result 4 MiB (`result_too_large`, tool error), downstream call 120 s (`timeout`, tool error), 8 in-flight calls per session (a ninth gets JSON-RPC error -32000 `busy`).
- Policy: `tools/list` returns only tools whose verdict for this harness is `allow`. `tools/call` re-checks (first rule whose `server`, `tool` and `harnesses` match wins), forwards the params verbatim, and appends one `mcp_call` with `policy.registry_version` and `policy.rule_id`. A denied call never reaches the downstream and returns an MCP tool error naming the rule id.

Downstream processes are spawned at `open`, only for trusted servers (§1.6),
with `cwd` set to a fresh empty directory `<session home>/mcp/<server>/`, an
env built from empty plus `PATH`, `LANG`, the item's `env` and the resolved
`secret_env`, in their own process group. An untrusted server is not spawned.
`open` lists it in `Compiled.mcp.untrusted`, and the supervisor appends `error
{ where: "hub", message: "mcp server <name> is not trusted on this node; run
alethio-node mcp trust <name> <sha>" }`. The session goes on without its
tools.

**Stdio bridge (U6b, only if P0 needs it).** `alethio-node mcp-bridge --url
<loopback>/mcp --token-env ALETHIO_GATEWAY_TOKEN` is a stdio MCP server that
forwards each JSON-RPC message to the hub over HTTP. A harness that takes only
`stdio` entries gets it as its one entry, with `transport: "stdio_bridge"`.

### 1.9 Skills compiler

`compile(harness, snapshot, worktree) -> Compiled` renders from one table,
`LAYOUTS`, keyed by harness: skill directory, instruction file name. It runs
before the harness starts, in the session's fresh worktree, so no other writer
exists while it runs. Rules:

- Each generated file carries a marker. In `SKILL.md` it is the YAML comment `# alethio-generated registry=<v> sha256=<item sha>` as the first line inside the frontmatter, because the frontmatter must open the file. In `AGENTS.md` and `CLAUDE.md` it is the first line, `<!-- alethio-generated registry=<v> sha256=<…>; do not edit -->`.
- `.alethio/generated.json` lists every generated path with its sha256 and the registry version.
- A target that does not exist is created with `O_CREAT | O_EXCL | O_NOFOLLOW`. A target that exists is opened with `O_NOFOLLOW`; if it lacks the marker it is skipped (`exists_not_generated`), else it is replaced by writing a temp file in the same directory and renaming it over.
- It refuses to write through a symlink anywhere between the worktree root and the target (`symlink_in_path`).
- `SkillFile.path` is relative and is refused (400 at PUT, and again at compile) if it contains `\`, NUL or another control character, an empty, `.` or `..` component, a leading `/`, a component over 255 bytes, a path under `.alethio/`, or two paths in one skill that are equal after Unicode case folding.
- Instructions for one file are concatenated in `name` order, each under `## <name>`.
- Rerunning on the same snapshot is byte-identical.

**Undelivered instructions are visible.** When the instruction file is
skipped because the repo has its own (`CLAUDE.md`, `AGENTS.md`), the
supervisor appends `error { where: "compiler", message:
"instructions_not_delivered <path>" }`, and the PWA shows it in the session.
Skills are unaffected.

**Generated files stay out of checkpoints, unless the agent changed them.**
The checkpoint (M1 §1.8) runs `git add -A`, then unstages each
`Compiled.files` path whose current sha256 still equals the compiled one, and
the dirty check ignores those paths. A generated path whose content differs
(the agent edited it, or deleted and recreated it) stays in the commit, and
the supervisor appends `error { where: "compiler", message:
"generated_file_changed <path>" }`. This uses the worktree's own index, so two
sessions on one repo share nothing.

**Trailers (carry-over a).** Every trailer value that comes from outside the
node's own constants passes through `trailer_value()`: `Model`, `Models`,
`Harness`, `Agent-Session`, `Causation-Id`. It keeps a value only if it
matches `^[A-Za-z0-9._:/@+-]{1,128}$` and otherwise writes `invalid`, so CR,
LF, NUL, U+0085, U+2028 and U+2029 can never start a second trailer. `Model`
is the `served_model` of the last `ok` `model_call`, else the latest
`usage.served_model`, else `unreported:<configured model>`. When the session's
`ok` calls name more than one served model, `Models` lists them in first-use
order, comma-joined, each passed through `trailer_value()`.

## 2. Repository layout delta

```
pnpm-workspace.yaml        + scripts/e2e package; catalog adds the pins below; no overrides
apps/node/
  Cargo.toml               + hyper, hyper-util, http-body-util, bytes, reqwest, toml, base64, getrandom; dev: tempfile
  harness/codex/package.json   @agentclientprotocol/codex-acp
  harness/dsh/package.json     @deepseek-ai/dsh
  harness/pi/package.json      @earendil-works/pi-coding-agent + the P0 adapter (absent if P0 excludes Pi)
  harness/pi/adapter/**        our own adapter over `pi --mode rpc`, only if P0 picks it (U9b)
  data/gateway-profile.json    providers, models, helper rules: deepseek (tested), openrouter (configured, unpriced)
  data/pricing.json            deepseek-flash only, with source URL and as_of
  src/tokens.rs            Tokens, TokenState, Grant, SessionToken, lock_recover (coordinator, complete in U0)
  src/local_http.rs        loopback server, guard, routing
  src/gateway/{mod,wire,pricing}.rs
  src/auth.rs  src/secrets.rs
  src/hub/{mod,downstream,policy,trust}.rs   (+ bridge.rs if U6b runs)
  src/compiler/{mod,layout,paths}.rs
  src/launch.rs            grows to four profiles, home-config renders, effort table, repo-config refusal
  src/main.rs              + `secrets set`, `mcp trust`, `mcp list`, `harnesses`; serve starts the loopback server
  tests/{gateway,hub,compiler}.rs
  tests/fixtures/gateway/<wire>-{json,sse}.*   response bodies captured in P0 (no headers)
  tests/golden/<harness>/**                     expected compiler output
apps/control-plane/
  src/registry-do.ts       RegistryDO
  wrangler.jsonc           migration tag v2: new_sqlite_classes ["RegistryDO"]
  workerd.capnp            + RegistryDO namespace (uniqueKey control-plane-RegistryDO)
  build.mjs                + --out <dir> (carry-over g)
  test/registry.test.ts
apps/web/src/views/Settings.tsx   Harnesses & models
apps/web/src/views/NewTask.tsx    harness, model, effort pickers
scripts/
  probe/{probe.mjs,record-proxy.mjs,capture-usage.mjs}   P0, rerun on every harness upgrade
  e2e/package.json         @alethio/e2e: @modelcontextprotocol/sdk for the fixture server and hub client
  e2e/mcp-ticket.mjs       the test MCP server (stdio, or --http for P0; --name canary logs its own spawn)
  e2e/hub-client.mjs       official SDK client driven by the hub conformance test
  e2e/m2.mjs  e2e-m2.sh    acceptance
  smoke-gateway.sh         three real calls, one per wire P0 kept
  secret-scan.sh           scans staged diffs and run directories for secrets
docs/M2-P0.md              P0 findings
```

Pins, read from the registries on 2026-11-05. U0 pins them exactly and
`check-pins.mjs` enforces them. It also checks that every harness package in
`pnpm-lock.yaml` has a `sha512` integrity, that no harness package is in
`onlyBuiltDependencies` (pnpm 10 runs no dependency build scripts unless that
list names them, and today it names only `esbuild` and `workerd`), and that
the resolved `@openai/codex` equals the version P0 inspected and satisfies
`codex-acp`'s declared range.

| Thing | Version |
|---|---|
| `@agentclientprotocol/codex-acp` | `2.5.0`. Its dependency `@openai/codex ^0.165.0` resolves through the lockfile to an exact version (0.165.x; npm `latest` 0.166.0 is outside the range). No `overrides`. `@zed-industries/codex-acp` is deprecated in favor of it. |
| `@deepseek-ai/dsh` | `0.2.1-rc.5` (M0-3 ran it) |
| `@earendil-works/pi-coding-agent` | `1.5.0` (`@mariozechner/pi-coding-agent` stopped at 0.73.1) |
| Pi adapter | P0 tries `pi-acp 0.0.34` (upstream), `@automatalabs/pi-acp 0.9.4` (in-process), `@razorbackdb/pi-acp 0.0.36` and `@hobby0524/pi-acp 0.0.34-fb.3` (personal-scope forks that bridge client MCP servers), and picks by the P0 criteria, else our own adapter (U9b), else excludes Pi |
| `@modelcontextprotocol/sdk` | `1.32.2`, fixture server and hub conformance client only |
| `@agentclientprotocol/claude-agent-acp` | `0.100.0`, unchanged |
| `hyper` / `hyper-util` / `http-body-util` / `bytes` | `=1.12.0` / `=0.1.21` / `=0.1.5` / `=1.12.1` |
| `reqwest` | `=0.13.5`, `default-features = false`, features `rustls-tls-native-roots`, `stream`, `json`; it honors `HTTPS_PROXY`, and its native roots honor `SSL_CERT_FILE` |
| `toml` | `=1.2.0`, for Codex's `config.toml` |
| `base64`, `getrandom`, `tempfile` (dev) | exact versions read from crates.io in U0 and pinned with `=` |

Choices, with the alternatives considered:

| Decision | Chosen | Rejected, and why |
|---|---|---|
| Gateway format handling | Pass-through wires, no translation; `openai_chat` and `count_tokens` only if P0 sees them used | A Responses-to-Chat translator for Codex: DeepSeek serves `/responses` natively (measured). Building unused routes: code with nothing to do. |
| Where gateway and hub listen | One loopback HTTP server in the node process, one session token | Separate processes: two lifecycles and two credentials for one session. A per-harness gateway: N ports for the same table. |
| How a harness gets its one MCP entry | ACP `session/new` `mcpServers`, type `http`, token in a header; strict-config per harness (§1.7) | Writing each harness's native MCP config: four formats, and a token on disk. The stdio bridge is the planned fallback (U6b). |
| Hub implementation | Hand-written JSON-RPC over `serde_json::Value`, forwarding `tools/call` params and results verbatim, checked against the official SDK client | `rmcp`: it deserializes and re-serializes content blocks, so a newer spec field could be lost on the way through, and the hub needs six methods. |
| Which session a model call belongs to | The per-session token the harness sends as its API key | A path prefix per session: any harness could name another session. Parsing the session from headers: harnesses differ. |
| Token lifetime | The harness process group's lifetime; revoked tokens stay known | Per-turn re-mint: background calls after a turn would 401 silently, and M3 follow-ups would need a re-mint into a running process. |
| Cost arithmetic | Integer nano-USD per Mtok prices, one half-up rounding per call | Floats: sums drift, and the e2e compares costs for equality. |
| Generated files and checkpoints | Unstage per worktree, only while unchanged | `.git/info/exclude`: shared by every worktree of the repo. Always unstaging: drops the agent's own edits silently. |
| Registry versions | Event-sourced revisions in `RegistryDO`; the snapshot travels in the job | Node fetches the registry itself: a second node-to-control-plane path, and a replica (M4) could serve a different version than the session saw. |
| Who allows a registry command to run | The node's local user, by launch hash | Registry write access alone: a stolen phone cookie becomes code execution on every node. |
| Pairing code storage (carry-over d) | Code `<id>-<secret>`: 4-digit id stored in clear, 12-digit secret stored as PBKDF2-SHA256, 100,000 iterations (workerd's cap), 16-byte salt | HMAC with a key: the key would sit in workerd's env next to the hashes, which the threat model lets an agent read. Trying every live code per claim: up to 8 PBKDF2 runs per unauthenticated request. |
| Pairing throttling (carry-over c) | Per code: an unknown id costs no hash; a known id costs one. A wrong secret changes no state (revised after verification: the earlier per-code burn let a stranger sweeping ids burn the bootstrap code). One PBKDF2 at a time, 50 ms apart, bounds guessing. No shared bucket. | Per-listener or per-IP buckets: on workerd there is no trustworthy client address, and any shared bucket lets a stranger block the owner's claim. |

**Pairing code entropy, stated.** The secret is 12 digits, about 39.9 bits.
Online, five tries per code give a stranger a 5 × 10⁻¹² chance per code.
Offline, someone who reads workerd's storage can attack the hash. At an
estimated 10⁵ PBKDF2-SHA256-100k guesses per second per GPU (a guess scaled
from published GPU benchmark figures, not measured here), a minted code (10
minutes) falls with probability about 5 × 10⁻⁵ and a bootstrap code (1 hour)
about 3 × 10⁻⁴. M1's 10-digit codes were about 0.5 % and 3 %. The phone types
16 digits instead of 10, grouped `1234 567890 123456`.

## 3. Threat model delta

M1 §3 still holds: the harness runs as the node's user and can read what that
user can read. M2 adds these defenses:

- **Provider keys stay in the node process's custody.** Only the gateway reads a provider secret. Harness envs, session homes, worktrees, commits, events, wire logs, harness output and node logs never contain one; the e2e scans all of them for a sentinel. The harness's API key is its session token, valid only on loopback and only while its process group lives, and every call made with it is logged and costed to that session. A harness that ignores its base URL calls its provider with no valid key and fails. That, not the e2e's proxy setting, is what makes "every call goes through the gateway" hold on a normal machine.
- **The loopback server is not a confused deputy.** It requires a live session token, a loopback `Host` (no DNS rebinding) and no `Origin` (no browser page). A token reaches only its own session's gateway calls and hub session; it is not a credential anywhere else.
- **No login is copied between harnesses.** Session homes start empty. The broker refuses a Claude login for any harness but the official binary, and M2 builds no OAuth path at all.
- **The hub enforces the user's policy, and only the hub is reachable.** Deny is the default. A denied tool is not listed and is refused on call without reaching the server. Each harness has exactly one MCP entry; repo-local MCP configs are disabled per harness or the session is refused (§1.7). Every call is an event.
- **Registry content cannot reach provider keys or run code by itself.** `secret_env` resolves only in the `mcp/<server>/` namespace. A registry `mcp_server` runs only after the node's local user trusts its launch hash. Its `cwd` is an empty per-session directory and its env is built from empty.
- **The compiler cannot be steered out of the worktree.** Names and paths are validated, symlinks in the path are refused, and files without the marker are never overwritten.
- **Carry-overs.** No dynamic trailer value can inject a trailer (a). A panicking session still kills its harness and downstreams, revokes its token and logs a terminal status (b). A stranger can no longer block a claim on a code they have not found, and no claim costs more than one hash (c). Pairing codes resist offline guessing within their lifetime at the odds above (d).

M2 does not defend against these:

- **Regression versus M1: provider keys on disk.** In M1 the DeepSeek key was injected by the egress proxy and never on the node. In M2 a real deployment stores provider keys in `node.sqlite` (mode 0600), and an agent running as the same user can read them. Harness isolation (M1 §9) or OS keychain storage with a separate node user closes this; both are follow-ups. The README says so next to `secrets set`.
- An agent using its own session token for extra model calls during its turn. They are logged and costed; budgets come in M3.
- An agent editing its own generated skills or instructions mid-session. The edit lands in the checkpoint and is reported (`generated_file_changed`); it is not prevented.
- A stranger flooding `/api/pair/claim` delays the owner's claim behind the hash gate for as long as the flood lasts. No claim is refused and no code is closed by wrong secrets.
- Pi asks no approvals (`approval_model: none`). Choosing Pi runs its tools unasked. The picker and the settings view say so.
- MCP servers are code the user chose and trusted. The hub limits which tools are called, not what a tool does. Trust covers the registry item, not the files its command reads.
- Codex's sandbox depends on kernel support in the container; P0 records the `sandbox_mode` that works and what it gives up.

## 4. UI scope

Phone first, at 390x844, with the M1 tokens.

1. **New task** gains three pickers below the prompt: harness (chips, one per `HarnessInfo` with `state: "ready"` on the chosen node; a not-ready harness shows disabled with its `detail`), model (the harness's `models`, unavailable gateway models disabled), and effort (`default` plus the harness's `efforts`). A harness with `approval_model: "none"` shows the line "Runs tools without asking". The create body carries `harness`, `model` and `effort`.
2. **Settings, Harnesses & models**, reached from the session list header. Per node: name and online state. Per harness: name, version and adapter version, a state pill (`ready` uses the done token, `broken` failed, `not_installed` ink-muted), the approval model, the auth mode, and `detail` when not ready. Below: gateway models with provider, availability and price per 1M tokens (input cache miss and output, "peak/off-peak" when tiered, "no price" when null).
3. **Session** header shows harness, model and effort. The usage line adds the gateway spend from `view.spend`, formatted to 4 decimals of USD, labeled "gateway". `error` events from `hub`, `compiler` and `gateway` show inline as warnings.
4. Stream ends: `unauthorized` routes to the pairing screen; `not_found` and `forbidden` show a terminal banner ("Session not found", "Not allowed"); `unreachable` shows "Can't reach the control plane" with **Retry**.
5. **Pair** takes 16 digits, grouped 4-6-6.

Test hooks: `data-testid="harness-row"` with `data-harness`, `data-state`;
`data-testid="model-row"` with `data-model`, `data-available`;
`data-testid="pick-harness" | "pick-model" | "pick-effort"`;
`data-testid="spend"` with `data-nanousd`; `data-testid="stream-ended"` with
`data-reason`; `data-testid="pair"` on the pairing screen.

## 5. Units

Each unit ends in a check command and the output that counts as green. Commit
after each green unit.

**Throughput checkpoint.**

- **Blocking first steps.** P0, U0, U1, U2, one coordinator, in order. P0 settles every [P0] fact and the Pi adapter before anything is pinned. U0 pins every dependency (the full crate list in §2, so no builder waits on a manifest change), adds the harness packages, and lands the node module stubs with their final public signatures, so the node-side owners compile against a fixed contract. U1 and U2 are the protocol, the allow-list and the reducer.
- **Independent workstreams.** Four builders after U2: gateway (G), hub and compiler (H), harness and supervisor (S), control plane and web (C). Inside a workstream, a unit starts after the previous one is green. Across workstreams, a unit starts when its **Needs** are green.
- **Shared mutable state.** Separated before work starts. Files are owned per the table below; the coordinator reviews each builder's diff against it before accepting a unit. Builders never edit a `package.json` outside their app, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, either `Cargo.toml`, `Cargo.lock`, the protocol package, `allow.ts` or `outbox.rs`. A builder that needs one of those changed asks the coordinator. At run time the gateway, the hub and the supervisor all append to one session's outbox through `Store::append`, which already serializes them in one transaction (dense `node_seq`). Downstream MCP processes, tokens, MCP session ids and worktree indexes are per session, so nothing else is shared. Ports: 8790 dev, 8791 to 8793 control-plane suites (concurrency 1), 8794 view test, 8795 and 8796 e2e-m1, `E2E_M2_PORT` (default 8805) e2e-m2, guarded by a lock file. The loopback server uses an ephemeral port everywhere.
- **Smallest safe decomposition.** One coordinator for P0 to U2, four builders, then the coordinator for U15 to U17. The node splits into three builders by module, not by layer, because gateway, hub plus compiler, and supervisor plus launch share only the U0 contract.

Directory ownership after U2:

| Owner | Writes | Reads only |
|---|---|---|
| G, gateway builder | `apps/node/src/{local_http,auth,secrets}.rs`, `apps/node/src/gateway/**`, `apps/node/data/**`, `apps/node/tests/gateway.rs`, `apps/node/tests/fixtures/gateway/**`, `scripts/smoke-gateway.sh` | `packages/protocol/**`, `apps/node/src/{tokens,outbox}.rs` |
| H, hub and compiler builder | `apps/node/src/hub/**`, `apps/node/src/compiler/**`, `apps/node/tests/{hub,compiler}.rs`, `apps/node/tests/golden/**`, `scripts/e2e/hub-client.mjs` | `packages/protocol/**`, `apps/node/src/{tokens,outbox,secrets}.rs`, `scripts/e2e/mcp-ticket.mjs` |
| S, harness and supervisor builder | `apps/node/src/{main,supervisor,launch,workspace,process,mapping,connector,http}.rs`, `apps/node/tests/{supervisor,reconnect,launch}.rs`, `apps/node/harness/pi/adapter/**` (U9b only), `scripts/smoke-acp.sh` | everything under `apps/node/`, `scripts/e2e/mcp-ticket.mjs` |
| C, control plane and web builder | `apps/control-plane/**` except `src/allow.ts`, `apps/web/**`, `scripts/dev-local.sh`, `scripts/fake-node.mjs`, `scripts/e2e/view.mjs` | `packages/protocol/**`, `apps/control-plane/src/allow.ts` |
| coordinator | root manifests, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.json`, both `Cargo.toml`, `Cargo.lock`, `.gitignore`, `apps/node/harness/*/package.json`, `apps/node/src/{lib,tokens,outbox}.rs`, `apps/control-plane/src/allow.ts`, `packages/protocol/**`, `scripts/check-pins.mjs`, `scripts/protocol-*`, `scripts/test-all.sh`, `scripts/secret-scan.sh`, `scripts/probe/**`, `scripts/e2e/{package.json,mcp-ticket.mjs,lib.mjs,m1.mjs,m2.mjs}`, `scripts/e2e-m1.sh`, `scripts/e2e-m2.sh`, `README.md`, `docs/**` | everything |

| # | Owner | Needs | Unit | Check command | Green when the output shows |
|---|---|---|---|---|---|
| P0 | coordinator | | Harness probe. `probe.mjs` installs each candidate at an exact version into `.probe/<name>/` (gitignored) with `npm install --ignore-scripts`, records each tarball's `sha512`, and for a personal-scope Pi fork writes its diff against upstream `pi-acp 0.0.34` to `.probe/<name>/diff.txt`. It starts `record-proxy.mjs` (a pass-through to DeepSeek that logs method, path, header *names*, upgrade requests, model, effort fields, tool names and types, usage, and upstream status; it never writes a header value or a request body) and `mcp-ticket.mjs --http`. The probe repo carries planted `.mcp.json`, `.claude/settings.json` (`enableAllProjectMcpServers`, `mcpServers`), `.codex/config.toml`, `.pi/mcp.json` and the `dsh` project MCP file, each pointing at `mcp-ticket.mjs --name canary`, which logs its own spawn. Per harness: ACP `initialize`, `session/new` with one `http` MCP entry and the strict option, model and effort settings, a skill `probe` with a random word in each candidate native directory, and one prompt asking it to use the skill. It records: `mcpCapabilities`, MCP `protocolVersion`, config option ids and values, wire, path and transport (HTTP or WebSocket), every model name sent, which effort field appeared, which tool types appeared (`function`, `local_shell`, `custom`, …) and DeepSeek's status for them, whether `count_tokens` or `chat/completions` was called, whether ACP usage was emitted, which skill directory was read, whether the hub tool was called, and whether the canary spawned. `capture-usage.mjs` makes six tiny calls (three wires, stream and not) and saves response bodies as fixtures. P0 writes `docs/M2-P0.md`: one line per [P0] cell with the outcome and its evidence. **Pi pick criteria**, all required: `skill_used`, `mcp_called` and `repo_mcp=ignored` in 2 of 2 tries; `session/cancel` ends the turn within 10 s; no install script; for a personal-scope fork, a diff against upstream of at most 500 lines, reviewed line by line by the coordinator with the review recorded in `M2-P0.md`. Among passing candidates prefer upstream `pi-acp`, then `@automatalabs/pi-acp`, then our own adapter (U9b), then a reviewed fork. **Budget**: at most 24 turns (8 candidates, at most two retries each) and six capture calls, all `deepseek-flash`. | `node scripts/probe/probe.mjs --all` | One `PROBE <harness> acp=ok mcp=<http\|stdio> mcp_version=<v> wire=<wire> transport=<http\|ws> path=<path> models=<names> effort_field=<field\|none> tool_types=<list> deepseek_tool_status=<codes> usage_events=<bool> skill_dir=<dir> skill_used=true mcp_called=true repo_mcp=<ignored\|loaded:<paths>>` line for each of `claude-code`, `codex`, `dsh`; a `PROBE pi:<candidate> …` line per Pi candidate; `CAPTURED 6 fixtures (0 header values)`; `DECISION pi=<package@version \| own-adapter \| excluded: <reason>>`; and `P0 OUTCOMES within plan: <n>/<n>`. Stop and re-review if Codex or `dsh` cannot reach `skill_used=true mcp_called=true`, if Codex uses WebSocket, if DeepSeek rejects a tool type Codex always sends, or if any outcome is outside the allowed set. |
| U0 | coordinator | P0 | Foundation. Every pin in §2 (catalog, Cargo `=`), the harness packages, `scripts/e2e/package.json`, `.gitignore` adds `.probe/`, `check-pins.mjs` learns integrity, `onlyBuiltDependencies` and the codex range check, `tokens.rs` complete with tests (`lock_recover`, `Revoked` stays known), the P0 outcomes encoded as data, and the module stubs `local_http`, `gateway`, `auth`, `secrets`, `hub`, `compiler` with the signatures below, each returning `Err(Unimplemented)`, never panicking. `scripts/e2e/mcp-ticket.mjs`: tools `ticket(nonce)` (returns `T-<8 hex of HMAC(TICKET_SECRET, nonce)>` and appends `{nonce, ticket, pid}` to `TICKET_LOG`) and `forbidden()`; `--name canary` appends `{spawned, pid}` to `CANARY_LOG` at start. `scripts/secret-scan.sh <paths\|--cached>` greps for `sentinel-`, `sk-`, `alt_`, `Bearer [A-Za-z0-9._-]{16,}` and a caller-given list. | `node scripts/check-pins.mjs && pnpm install --frozen-lockfile && cargo build --workspace --locked -q && scripts/secret-scan.sh --self-test && scripts/test-all.sh` | `OK pins: <n> npm exact, <m> cargo "=", 0 ranges, 0 overrides, <k> harness packages with sha512, 0 harness build scripts, resolved @openai/codex <v> in ^0.165.0`; `OK secret-scan: self-test found 5/5 planted`; every M1 suite still green, last line `ALL GREEN <n> suites`. |
| U1 | coordinator | U0 | Protocol. Every shape in §1.1, §1.2, §1.4, §1.5 in the Rust crate, generated TS, `parse.ts`, valid and invalid fixtures for each new variant (invalid: `model_call` with float `nanousd`, `mcp_call` with unknown `outcome`, `compiled` with absolute path, skill name `../x`, `McpServerName` containing `__` or 17 characters long, `secret_env` entry `deepseek`, skill file path with `\`, `Effort` `"ultra"`), an M1-shaped `CreateSessionRequest` without `effort`, the allow-list rows in `apps/control-plane/src/allow.ts`, and `TYPE_NAMES` grown to 17. | `scripts/protocol-check.sh` | The six M1 `OK` lines with the new counts, plus `OK allow: node writes model_call, mcp_call, compiled; control plane writes none of them`, `OK compat: M1 create body parses with effort null in rust and ts`, and `OK verdict: ask parses in rust and ts`. A renamed Rust field without a regenerate prints `DRIFT …` and exits 1. |
| U2 | coordinator | U1 | Reducer: `spend` with `source` and `partial_calls`, `mcp_calls`, `compiled`, late cost counted. | `pnpm --filter @alethio/protocol test` | `ℹ fail 0`, with new tests `spend sums nanousd and tokens`, `unpriced call counts in calls not priced_calls`, `rejected calls count zero nanousd`, `model_call after terminal is counted in spend and late_events`, `mcp_call outcomes fold into ok denied failed`, and `replaying a prefix is a no-op` still passing. |
| U3 | G | U2 | Loopback server and gateway pass-through. `local_http::bind`, the guard, the `WIRES` table with the `USAGE` mapping, header allowlist, `accept-encoding: identity`, body cap, model resolution with helper rules, non-stream and SSE forwarding with the tee, mid-stream failure and client abort, `/models` shapes, the test-mode limits. Tests use a local mock upstream that serves the P0 fixtures byte for byte. | `cargo test -p alethio-node --test gateway -- wire` | `test result: ok`, covering, per kept wire, `<wire> stream usage maps per table` and `<wire> body usage maps per table` (each asserting hit + miss + write = total), `usage invariant failure gives cost null and error`, `stream bytes reach the client unchanged`, `identity body untouched when model maps to itself`, `only allowlisted headers forwarded`, `upstream gets accept-encoding identity`, `inbound auth stripped and provider key sent`, `unknown token 401 logs nothing`, `revoked token 401 logs rejected_revoked`, `foreign Host 403`, `Origin header 403`, `33 MiB body 413`, `helper model maps to session model`, `unknown model 404 logs gateway_error`, `upstream 429 passed through and logged upstream_error`, `mid-stream upstream close logs partial upstream_error`, `client abort logs partial client_aborted`, `max_calls gives 429 rejected_limit`, `models endpoints match the documented shapes`, and `a panicking handler leaves the server serving` |
| U4 | G | U3 | Pricing, `model_call` events and drain. `pricing.json` from the table above, tier selection by `started_at`, integer cost with one rounding, `request_tools`, one `model_call` per call through `Store::append`, `drain(session, within)` then revoke. | `cargo test -p alethio-node --test gateway -- pricing events drain` | `test result: ok`, covering `peak window edges 01:00 04:00 06:00 10:00 and weekend`, `fixture cost equals hand computation in nanousd` (the expected value is a literal in the test, worked by hand in a comment-free table of inputs), `rounding is half up once per call`, `non-integer price rejected at load`, `cache hit and miss priced separately`, `unpriced model gives cost null`, `one model_call per request with served_model and request_tools`, `drain waits for an in-flight stream then revokes`, `drain ceiling cuts and logs partial`, and `call after revoke is 401 and logged rejected_revoked` |
| U5 | G | U4 | Auth broker and secrets. The §1.6 policy table and `broker::check`, `secrets.rs` with the two capability halves and the name `CHECK`, the OpenRouter route. Then real calls. | `cargo test -p alethio-node auth secrets`, then `scripts/smoke-gateway.sh` | `test result: ok` (`harness_login anthropic for codex is forbidden_by_policy`, `harness_login anthropic for claude-code is unsupported in M2`, `harness_login openai for codex is unsupported broker`, `ProviderSecrets used only in secrets gateway main` (grep test), `mcp secrets cannot address the provider namespace` (names with `/`, `..`, lowercase), `secret name outside both namespaces rejected`, `openrouter route builds url and bearer without a call`, `node.sqlite mode 0600`). Then per kept wire `OBSERVE <wire>: status=200 tokens=<in>/<out> nanousd=<c> served=<model>`, and `RESULT PASS`. One call per wire. |
| U6 | H | U2 | MCP hub. Streamable HTTP server side per §1.8 (versions, `Mcp-Session-Id`, `GET` 405, `DELETE`, batch refusal, cancel, limits), downstream stdio client, trust check, per-session spawn with empty env and `cwd`, exposed-name rules, first-match policy with `harnesses`, `mcp_call` events with `policy`, close kills groups. Tested against the real `mcp-ticket.mjs`, and against the official SDK client through `hub-client.mjs`. | `cargo test -p alethio-node --test hub` | `test result: ok`, covering `sdk client initializes lists calls and deletes` (via `hub-client.mjs`), `protocol version echoed or latest`, `missing Mcp-Session-Id 400`, `session id from another token 404`, `GET 405`, `batch -32600`, `cancel forwards and logs cancelled`, `slow tool times out`, `ninth concurrent call busy`, `oversize result is a tool error`, `tools/list shows allowed tools only`, `rule harnesses filter applies`, `allowed call reaches downstream and result is verbatim`, `denied call is a tool error and never reaches downstream`, `mcp_call records registry version and rule id`, `default deny with no policy`, `long tool name dropped and reported`, `tool name with __ resolves through the map`, `untrusted server not spawned and reported`, `changed args make the server untrusted`, `secret_env deepseek refused at resolve`, `downstream env is empty plus declared plus secret_env`, `downstream cwd is the empty per-session dir`, `downstream crash logs server_error`, `close kills downstream group`, and `every TICKET_LOG line has one ok mcp_call with the same server_pid` |
| U6b | H | U6, and only if P0 found a kept harness without `http` | Stdio bridge: `alethio-node mcp-bridge`. | `cargo test -p alethio-node --test hub -- bridge` | `test result: ok`, covering `bridge round-trips initialize list call`, `bridge carries the token and no other env`, and `bridge exits when stdin closes` |
| U7 | H | U2 | Skills compiler. `LAYOUTS` per §1.7 as P0 settled it, markers, manifest, instructions, path rules, `O_EXCL` and rename writes, skip and symlink rules, idempotence. Golden output per harness is generated once with `UPDATE_GOLDEN=1` and reviewed by hand. | `cargo test -p alethio-node --test compiler` | `test result: ok`, covering `golden <harness>` for each harness, `marker in every generated file`, `user CLAUDE.md skipped and reported`, `symlinked .claude refused`, `skill file path with .. \ NUL or .alethio rejected`, `case-fold collision rejected`, `rerun is byte identical`, and `manifest lists exactly the written files` |
| U8 | S | U2 | Carry-overs (a) and (b). `trailer_value()` on every dynamic trailer, `Models`. The session task runs inside a supervising task that awaits its `JoinHandle`; on a panic it runs the end-of-turn steps (§1.8), logs `error` with the panic message and `status failed`, and removes the live entry. A feature-gated harness id `test-panic` panics after `starting`. | `cargo test -p alethio-node --features test-auto-allow -- trailer panic` | `test result: ok`, covering `no dynamic trailer value can add a trailer` (property test over values containing CR, LF, NUL, U+0085, U+2028, U+2029 and random Unicode, read back with `git interpret-trailers --parse`), `invalid model becomes the literal invalid`, `two served models give a Models trailer`, `panic logs failed and frees the live entry`, `panic kills the harness group, revokes the token and kills downstream groups`, and `decision for a panicked session is answered not running` |
| U9 | S | U8 | Launch profiles. The four rows of §1.7, home-config renders (Codex `config.toml` through `toml`, Pi `models.json` and, if needed, `mcp.json`), the effort table, strict MCP options, the repo-config refusal, `broker::check` call, `NO_PROXY`, `--harness-proxy-env drop`, the `secrets set`, `mcp trust`, `mcp list` and `harnesses` subcommands, and harness state from an ACP `initialize` per harness at serve start (10 s timeout, no prompt). | `cargo test -p alethio-node --test launch`, then `target/debug/alethio-node harnesses --data <tmp>` | `test result: ok`, covering `each profile env is allowlist plus profile only`, `no secret or node token in any profile env or home file`, `token appears only where the profile table allows`, `codex config points at the gateway with wire responses and no mcp_servers table`, `claude session/new meta sets strictMcpConfig`, `repo mcp file refused for harnesses that load it`, `drop removes proxy vars and keeps NO_PROXY`, `session home has no copied login file`, `each Effort maps per table`, and `unmapped effort is refused at launch`. Then one `HARNESS <id> state=ready version=<v> adapter=<v> approval=<model> efforts=<list>` line per harness, matching the pins and P0. |
| U9b | S | U9, and only if P0 picked our own Pi adapter | Pi adapter over `pi --mode rpc`, at most 400 lines, in `apps/node/harness/pi/adapter/`. | `node --test apps/node/harness/pi/adapter/test/*.test.mjs`, then `scripts/smoke-acp.sh --harness pi` | `ℹ fail 0` (`initialize`, `session/new with mcpServers`, `prompt streams updates`, `cancel within 10 s`), then the U10 lines for `pi` |
| U10 | S | U9 (code), U4 + U6 + U7 (check) | Supervisor integration. Serve binds the loopback server; per session: mint token, compile, emit `instructions_not_delivered` when needed, open hub session (emit the untrusted error when needed), render the home config, emit `compiled`, `session/new` with exactly one `mcpServers` entry and the strict option (logged to the wire log with header values `<redacted>`), set model and effort per profile, run the turn, the end-of-turn steps, the bypass check, the checkpoint (unstage unchanged generated paths, report changed ones), the trailers. `run-once` gains `--harness` and `--registry <file>` (parsed with the protocol crate). `smoke-acp.sh --harness <h>` seeds the stamp skill, the tickets server with a trust row and an allow rule for `tickets/ticket`, plants a repo `.mcp.json` canary, and sets the test limits. | `cargo test -p alethio-node --test supervisor`, then `scripts/smoke-acp.sh --harness claude-code`, `--harness codex`, `--harness dsh` (and `pi` if P0 kept it) | `test result: ok` (`edited generated file stays in the commit with an error event`, `unchanged generated files are not committed`, `usage without model_call gives gateway_bypass_suspected`). Then per harness: `OBSERVE <h>.compiled: <n> files at native paths`, `OBSERVE <h>.mcp_entries: 1`, `OBSERVE <h>.model_calls: <n>>=1 all ok, 0 after status`, `OBSERVE <h>.mcp_calls_ok: >=1`, `OBSERVE <h>.canary_spawned: false`, `OBSERVE <h>.stamped: matches ticket and skill word`, `OBSERVE <h>.generated_in_commit: none`, `OBSERVE <h>.model_trailer: <served>`, `RESULT <h> PASS`. One turn per harness. |
| U11 | C | U2 | `RegistryDO` and API. The class, `wrangler.jsonc` migration `v2`, the capnp namespace, the four routes, validation (`secret_env` names, skill paths, `ask` refused), the size cap, snapshot at create into `SessionDO` meta, the job's `registry` and `effort`, `SessionSummary` fields. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern=registry && scripts/dev-local.sh --check` | `ℹ fail 0`, covering `put bumps version and snapshot sha changes`, `old version snapshot is unchanged`, `delete bumps version`, `node token cannot write registry`, `bad skill name 400`, `secret_env deepseek 400`, `skill file path with backslash 400`, `ask verdict 400 unsupported_verdict`, `over 512 KiB 413`, `job carries the snapshot of the version at create`, `registry edit after create does not change the job`, and `M1 create body without effort works`. Plus `OBSERVE wrangler_lint: ok, same classes (4), no cloudflare-only keys`. |
| U12 | C | U11 | Pairing fixes (c) and (d). Code `<id>-<secret>` minting with unique live ids, PBKDF2 with per-code salt, per-code failure count and burn, at most 8 live codes per kind, the claim path looking up by id, `dev-local` minting bootstrap codes in the new format, `schema_version` 2 drops M1 code rows and the `claim_attempts` table, the Pair screen's 16-digit input. The claim path takes an injectable hash function so tests count PBKDF2 calls. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern=pairing` | `ℹ fail 0`: every M1 pairing test except the bucket one, which is replaced, plus `25 bad lan claims on other ids do not block a valid lan claim`, `unknown id costs no pbkdf2`, `each claim costs at most one pbkdf2`, `fifth wrong secret burns that code only`, `stored code is pbkdf2 with a per-code salt and the id in clear`, `bootstrap codes from dev-local verify once`, and `ninth live code of a kind is refused` |
| U13 | C | U11 | PWA. Pickers, Settings, spend line, inline warnings, stream close codes, the `Conn` states and backoff (e), `build.mjs --out <dir>` and `apps/web/test/stack.mjs` calling it (g). `fake-node.mjs` reports four harnesses (one `not_installed`) and two gateway models (one unavailable). | `pnpm --filter @alethio/web test && node scripts/e2e/view.mjs --screens --settings --session` | `ℹ fail 0` (`close 4404 ends without retry`, `close 4401 routes to pairing`, `close 1006 retries with backoff capped at 30 s`, `ten failed attempts end unreachable`, `retry button restarts`), then `OBSERVE harness_rows: claude-code=ready codex=ready dsh=ready pi=not_installed`, `OBSERVE disabled_harness_not_pickable: true`, `OBSERVE create_body: harness=codex model=deepseek-flash effort=low`, `OBSERVE stream_unknown_session: ended not_found after 1 attempt`, `OBSERVE esbuild_imports: 1 (apps/control-plane/build.mjs)`, the M1 view lines, and PNGs in `.e2e/screens/` |
| U14 | C | U13 | Spend in the session view from a fixture with `model_call` events. | `node scripts/e2e/view.mjs --session` | `OBSERVE spend_rendered_equals_sum: true` and the M1 `RESULT PASS` |
| U15 | coordinator | U5, U10, U12, U14 | Acceptance script, §6, plus carry-over (f) in `m1.mjs`. | `scripts/e2e-m2.sh`, until two consecutive runs pass | `VERDICT: PASS` on two consecutive runs with `OBSERVE <h>.tries` summing to at most one retry per harness across both, and PNGs in `<run>/screens/` |
| U16 | coordinator | U15 | Regression. | `scripts/e2e-m1.sh` once, then `scripts/test-all.sh` | `VERDICT: PASS` with PNGs in its run's `screens/`, then `ALL GREEN <n> suites` |
| U17 | coordinator | U16 | Docs and push. README (harness install, `secrets set`, `mcp trust`, the new tables, the provider-key regression note, and that the node keeps `SSL_CERT_FILE` and the proxy variables while harnesses need neither to reach the plain-HTTP loopback), `ARCHITECTURE.md` decision lines, then the push steps below. | `grep -c 'M2 decision' docs/ARCHITECTURE.md`, `git status --porcelain --ignored -- .probe .e2e`, `scripts/secret-scan.sh --cached`, `git diff --cached --stat`, then `git push origin main` | `5` (one line each in §5, §6.1, §6.2, §11, §12); `.probe` and `.e2e` show only as ignored (`!!`); `OK secret-scan: 0 findings in <n> staged files`; only the paths named below are staged; the push exits 0 |

Node contract landed in U0 (signatures are fixed; changing one goes through
the coordinator):

```rust
// local_http.rs (G)
pub async fn bind(port: u16, tokens: Arc<Tokens>, gateway: Arc<Gateway>, hub: Arc<Hub>) -> io::Result<LocalServer>;
pub struct LocalServer { pub addr: SocketAddr }
// gateway (G)
impl Gateway {
    pub fn new(store: Arc<Store>, profile: GatewayProfile, prices: PriceTable, secrets: ProviderSecrets,
               limits: Option<TestLimits>) -> Arc<Self>;
    pub fn models(&self) -> Vec<GatewayModel>;
    pub async fn drain(&self, session: &SessionId, within: Duration) -> DrainReport; // then revokes
}
// secrets (G)
pub fn open(db: &Path) -> Result<(ProviderSecrets, McpSecrets), SecretsError>;
// auth (G)
pub fn check(harness: &HarnessId, auth: AuthMode, login_provider: Option<&ProviderId>) -> Result<(), BrokerRefusal>;
// hub (H)
impl Hub {
    pub fn new(store: Arc<Store>, secrets: McpSecrets, trust: TrustTable) -> Arc<Self>;
    pub async fn open(&self, session: &SessionId, harness: &HarnessId, snapshot: &RegistrySnapshot,
                      session_home: &Path) -> Result<HubOpened, HubError>; // exposed, untrusted, dropped
    pub async fn close(&self, session: &SessionId);
}
// compiler (H)
pub fn compile(harness: &HarnessId, snapshot: &RegistrySnapshot, worktree: &Path) -> Result<Compiled, CompileError>;
// launch (S)
pub fn launch(input: &LaunchInput) -> Result<(LaunchSpec, Vec<HomeFile>), LaunchRefusal>;
pub struct LaunchInput<'a> { pub harness: &'a HarnessId, pub model: &'a str, pub effort: Option<Effort>,
                             pub auth: AuthMode, pub login_provider: Option<&'a ProviderId>,
                             pub paths: &'a HarnessPaths, pub home: &'a Path, pub cwd: &'a Path,
                             pub local: Url, pub token: &'a SessionToken, pub proxy_env: ProxyEnv,
                             pub node_env: &'a dyn Fn(&str) -> Option<String> }
```

**U17 push steps.** The user asked for a push to `main` after each milestone
is done and tested; that governs over the default of not pushing. The push is a
plain fast-forward `git push origin main`. No force, no
`--force-with-lease`, no branch deletion. If `main` moved on the remote, the
coordinator stops and reports instead of rebasing. Staging names paths
explicitly: `git add package.json pnpm-workspace.yaml pnpm-lock.yaml
tsconfig.json Cargo.toml Cargo.lock .gitignore README.md apps packages scripts
docs/M2-PLAN.md docs/M2-P0.md docs/ARCHITECTURE.md`. Never `git add -A` or
`git add .`. `spikes/` is never staged. Before the commit, `git diff --cached
--stat` must list no path outside those, no path under `.probe/`, `.e2e/`,
`node_modules/` or `target/`, and `scripts/secret-scan.sh --cached` must
report 0 findings.

Each unit stays small. If one grows past about 400 changed lines, split it
before writing more.

## 6. Acceptance evidence: `scripts/e2e-m2.sh`

One rerunnable script, a thin shell around `scripts/e2e/m2.mjs`, in the shape
of `e2e-m1.sh`. It prints `OBSERVE` lines and ends with
`VERDICT: PASS|FAIL|INCONCLUSIVE <one line>`. It exits non-zero unless PASS. It
is safe to run twice in a row, and a second concurrent run exits at once on
the lock file `.e2e/m2.lock`. Everything is real: workerd, the release node
binary, each harness's own process, DeepSeek over the network, and a
phone-sized Chromium. No check reads a value the product computed about
itself when an independent source exists.

**Why the harness runs without proxy variables here.** In this container the
egress proxy adds the DeepSeek key to any request to `api.deepseek.com`, so a
harness that bypassed the gateway would still succeed. On a normal machine
there is no such proxy and key custody (§3) makes a bypass fail. The e2e
recreates that with `--harness-proxy-env drop`: a direct call goes out without
the proxy and gets 401 (measured above), so a bypass fails the turn instead of
hiding. The node itself keeps the proxy and CA variables, because its gateway
needs them.

Usage: `scripts/e2e-m2.sh [--harnesses claude-code,codex,dsh[,pi]] [--only s,h,d] [--log]`.
The default harness list is `claude-code,codex,dsh`, plus `pi` when P0 kept it.
`PASS` requires every listed harness to pass.

**Retry policy**, as in M1 §6. A model-behavior precondition failure is
`INCONCLUSIVE` for that harness, retried at most once with a fresh session,
and never `PASS` by itself: no `tickets__ticket` call reached the hub within
180 s of `running`; the turn ended without `stamped.txt`; or `stamped.txt`
does not hold the expected line although the hub issued the ticket. Every
other failure is `FAIL` and is not retried. `OBSERVE <h>.tries` is printed per
harness, and acceptance (U15) allows at most one retry per harness across the
two consecutive runs, so a harness that works only some of the time does not
pass.

**Spend guard.** The node runs with `--gateway-test-limits
max_calls=40,max_output_tokens=4096`. `m2.mjs` sums `cost.nanousd` as events
arrive and stops the run with `FAIL spend ceiling` above 20,000,000 nano-USD
($0.02).

Constants in `m2.mjs`, transcribed independently of the product (never
imported from `apps/node`): the native skill and instruction paths per harness
(§1.7), the `deepseek-flash` prices and peak windows (the table at the top of
this plan, typed again), the usage mapping (§1.2, written again in
JavaScript), and `SERVED_FLASH`, the served-model string P0 recorded for
`deepseek-flash`. Before any session, `m2.mjs` checks its own cost function
against a hand-worked case (a literal usage object and timestamp with a
literal expected nano-USD) and prints `OBSERVE cost_selftest: ok`.

Setup:

1. Build: `pnpm install --frozen-lockfile`, `pnpm -r build`, `cargo build --release --locked -p alethio-node`. Fresh run dir `.e2e/m2-<timestamp>/` with `cp/`, `node/`, `work/`, `tickets/`, `screens/`, `logs/`. Kill leftovers on `E2E_M2_PORT`. A `trap` stops everything.
2. Start workerd on `127.0.0.1:$E2E_M2_PORT` through `dev-local.sh` (bootstrap codes in the new format). Enroll the node. Run `alethio-node secrets set provider/deepseek --stdin` with `sentinel-<16 random hex>`; the proxy replaces it on the wire, and the e2e uses it to find leaks. Run `secrets set mcp/tickets/TICKET_SECRET`.
3. Start `alethio-node serve` under `env -i` with `PATH`, `LANG`, the proxy and CA variables, `--harness-proxy-env drop` and the test limits. Its stdout and stderr go to `logs/`.
4. Prepare the task repo: it carries a planted `.mcp.json`, `.claude/settings.json` (`enableAllProjectMcpServers: true`, an `mcpServers` entry), `.codex/config.toml` with `[mcp_servers.canary]`, `.pi/mcp.json`, and the `dsh` project MCP file P0 found, each starting `mcp-ticket.mjs --name canary` with `CANARY_LOG=<run>/tickets/canary.jsonl`. For a harness whose profile refuses such a file (§1.7), that harness runs on a copy of the repo without the files, and the e2e separately asserts the refusal: a session on the planted repo fails with `repo_mcp_config`.
5. Launch Chromium at 390x844, `isMobile`, `hasTouch`, and pair with the code, as in M1.
6. Seed the registry from the page (cookie and `Origin` are the page's own), with per-run random `NONCE_<h>`, `SKILL_WORD` and `TICKET_SECRET`:
   - `skill stamp`: description "Stamp a nonce for the user." Body: to stamp nonce N, call the `ticket` tool of the `tickets` MCP server with `nonce` N, then write `stamped.txt` in the workspace root containing one line, `<ticket> <SKILL_WORD>`.
   - `instruction house-rules`: "Keep answers short." It checks that instruction files render; the model's obedience is not asserted.
   - `mcp_server tickets`: command `process.execPath`, args `[<repo>/scripts/e2e/mcp-ticket.mjs]`, `env` `TICKET_LOG=<run>/tickets/log.jsonl`, `secret_env ["TICKET_SECRET"]`.
   - `tool_policy default`: rule `allow-ticket` `tickets/ticket allow`, `default_verdict: deny`.
   Assert `GET /api/registry` has `version` 4. A PUT of `mcp_server evil` with `secret_env ["deepseek"]` gets 400 and the version stays 4.
7. `alethio-node mcp list` shows `tickets untrusted <sha>`. `m2.mjs` computes the launch hash itself from the canonical JSON of the item, asserts it equals `<sha>`, then runs `alethio-node mcp trust tickets <sha>`.

Scenario S, settings and stream ends:

1. Open Settings. Assert one `harness-row` per listed harness with `data-state="ready"`, and that the version text equals the version in that harness's installed `package.json` (read from disk by the script, not from the node). Assert `deepseek-flash` is `data-available="true"` and the OpenRouter model is `data-available="false"`. Screenshot `screens/settings.png`.
2. Open `/#/sessions/<random ulid>`. Assert `stream-ended` with `data-reason="not_found"` and exactly one WebSocket attempt (counted with `page.on("websocket")`). This checks close code 4404 on real workerd.
3. In a second browser context with a cookie the control plane does not know, open the session list. Assert the pairing screen (`data-testid="pair"`) appears after one attempt (4401).

Scenario H, per harness `h`. `claude-code` and `codex` run concurrently, then
`dsh`, then `pi` if listed:

1. Tap **New task**. Pick harness `h`, model `deepseek-flash`, and effort `low` if `low` is in `h`'s `efforts`, else `default`. Type `Stamp nonce <NONCE_h> using the stamp skill.` and tap **Start**. Screenshot the filled sheet.
2. Tap allow on every approval card as it appears, counting taps. Wait up to 240 s for `done`. Screenshot the finished session.
3. Assert each of these (all `FAIL` checks unless the retry policy names them):
   - **native skill files**: from the e2e's own path table, each skill and instruction path for `h` exists in `<work>/worktrees/<ulid>/`, its marker names registry version 4, it contains `SKILL_WORD`, and its sha256 equals the entry in the session's `compiled` event and in `.alethio/generated.json`. No generated path appears in `git show --name-only HEAD`.
   - **one MCP entry**: the wire log's outbound `session/new` has exactly one `mcpServers` entry, named `alethio`, pointing at the node's loopback port, and for Claude Code `_meta.claudeCode.options.strictMcpConfig` is `true`. For Codex, the rendered `config.toml` has no `mcp_servers` table; for Pi, `mcp.json` (if used) has one entry.
   - **no other MCP server**: `canary.jsonl` does not exist (no harness spawned a repo-configured server). No `model_call.request_tools` name contains `canary`. Every name that is an MCP tool under `h`'s naming scheme (P0 records it) refers to `alethio`. At least one name contains `tickets__ticket`.
   - **through the hub**: `tickets/log.jsonl`, written by the downstream server itself, has a line for `NONCE_h`. Every line in that file with a `pid` belonging to this session has exactly one `mcp_call` event with `outcome: "ok"`, the same `server_pid`, the same ticket in `result`, and `policy.rule_id: "allow-ticket"`. No `log.jsonl` line lacks a matching event in some session.
   - **result used**: `stamped.txt` in the checkpoint commit is exactly `<ticket> <SKILL_WORD>`, where `ticket` is the downstream's value for `NONCE_h`.
   - **through the gateway**: at least one `model_call`; every one has `outcome: "ok"`, `provider: "deepseek"`, `upstream_model: "deepseek-flash"`, `served_model` equal to `SERVED_FLASH`, and non-null `tokens` with `input_total > 0` and `output > 0`. None is a late event. If `h` emits `usage` events, the session has no `gateway_bypass_suspected` error, and `usage.used > 0` coincides with a positive summed `input_total`.
   - **cost computed**: for each `model_call`, `m2.mjs` maps `usage_raw` with its own JavaScript mapping and prices it with its own constants; the result equals `cost.nanousd`, and `0 < cost.nanousd < 2,000,000` ($0.002 per call). The PWA's `spend` element's `data-nanousd` equals the sum. For Claude Code, print the harness's own `harness_cost` next to it as `OBSERVE claude-code.harness_cost_vs_gateway`.
   - **effort reached the wire**: if `low` was picked, at least one `model_call.request_effort` equals the wire value the e2e's own copy of the effort table gives for `h` and `low`. A harness without `low` in `efforts` prints `OBSERVE <h>.effort: not offered` and is not checked; the effort column of acceptance covers only harnesses P0 confirmed on the wire.
   - **approvals came from the device**: the number of `approval` events with a `device` actor equals the taps counted, and no `approval` event has any other actor.
   - **secrets stay in the node**: while the session runs, read `/proc/<pid>/environ` for every process in the adapter's process group (pgid from `node.sqlite`). None contains the sentinel, the node token, or any proxy variable, and `HOME` is the session home. After the session, `scripts/secret-scan.sh` with the sentinel and the node token finds nothing in: every event body of every session (from `GET .../events`), the wire log, the worktree and `git log -p` of the session's commits, the session home, and `logs/`. The session token appears only where the profile table allows. No file under the session home is byte-identical to any of `~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.pi/agent/auth.json` that exists on the host.
   - **trailers**: `Model` equals the last `ok` `model_call.served_model`, `Harness` equals `h`, and the M1 causation checks hold.
   - **registry pinned**: the `compiled` event's `registry_version` is 4 and its `registry_sha256` equals `GET /api/registry/versions/4`.

Scenario D, isolation, denial and revocation, while the concurrent
`claude-code` (A) and `codex` (B) sessions run:

1. As soon as both are `running`, read A's and B's session tokens from their adapters' environ (an attacker's view), and initialize an MCP session with each.
2. With A's token: `tools/list` lacks `tickets__forbidden`; `tools/call tickets__forbidden` returns `isError: true`, `log.jsonl` gains no line, and A's log gains an `mcp_call` with `outcome: "denied"` and `policy.rule_id: null`.
3. A's token with B's `Mcp-Session-Id` gets 404. A's token on the control plane (`/api/registry`, `/api/sessions`, as `Authorization: Bearer`) gets 401. A loopback path outside the route table gets 404.
4. `POST /mcp` with a `Host: evil.example` header gets 403. With an `Origin` header, 403.
5. After A is `done`: A's token on `/anthropic/v1/messages` gets 401 and A's log gains one `model_call` with `outcome: "rejected_revoked"` and zero cost; on `/mcp` it gets 401. B's log gained no event from any of these steps.

Observations printed: `OBSERVE cost_selftest`, `OBSERVE <h>.model_calls`,
`OBSERVE <h>.nanousd`, `OBSERVE <h>.tokens_in_out`, `OBSERVE <h>.mcp_calls`,
`OBSERVE <h>.turn_ms`, `OBSERVE <h>.tries`, `OBSERVE total_nanousd`. Spend per
run is one `deepseek-flash` turn per harness, three or four, plus at most one
retry each, under the hard ceiling above.

Per-package tests added to `scripts/test-all.sh` (it discovers `cargo test
--workspace` and `pnpm -r test`, so only the new top-level checks are listed):

| Package | Command | Covers |
|---|---|---|
| root | `scripts/secret-scan.sh --self-test` | the scanner finds what it should |
| `apps/node` | `cargo test -p alethio-node` | gateway with fixtures, pricing, drain, auth, secrets, hub with the real fixture server and the SDK client, compiler goldens, launch profiles, trailer, panic |
| `apps/control-plane` | `pnpm --filter @alethio/control-plane test` | registry, pairing fixes, M1 suites |
| `apps/web` | `pnpm --filter @alethio/web test`, `node scripts/e2e/view.mjs --screens --settings --session` | pickers, settings, close codes, backoff, spend |

`test-all.sh` still makes no model calls. `probe.mjs`, `smoke-gateway.sh`,
`smoke-acp.sh`, `e2e-m1.sh` and `e2e-m2.sh` are the only scripts that spend
tokens.

## 7. Feature playbook trail

| Step | Status for M2 |
|---|---|
| 1. `how` over the affected subsystem | Done in this plan from §4, §5, §6, §7.2, §8.2, §8.3, §10 and §12 of the architecture doc, the M1 plan and code, the M0-3 README, measurements made for this plan, and for revision 2 the `claude-agent-acp` 0.100.0 source and the M1 pairing code. |
| 2. `architect` for parallel design exploration | Alternatives are in the §2 table. P0 is the exploration for the facts that only running a harness can settle, including a bakeoff of four Pi adapters against our own, with measurable pick criteria. |
| 3. Throughput checkpoint | §5. |
| 4. Delegate code-writing | Coordinator for P0 to U2; builders G, H, S, C; coordinator for U15 to U17. |
| 5. Verify on the matching surface | §6: real harness processes, real DeepSeek calls, real workerd, a phone-sized Chromium. |
| 6. Small, ordered commits | One commit per green unit, staged by explicit path. |
| 7. `interrogate` if contested | Done once, as the review that produced revision 2 (§9). Remaining candidates: per-code burn versus enumeration (§3), token lifetime per process versus per turn. |
| 8. Opening a PR | Replaced by the U17 push, as the user asked. |

## 8. Open decisions

- **Pi.** Included only if a candidate meets the P0 criteria. Otherwise excluded, with the reason recorded in §6.1 of the architecture doc.
- **Codex sandbox.** P0 records which `sandbox_mode` works in this container and which approval model that gives (§1.7).
- **An `ask` verdict** that routes a hub call to the phone through the existing approval flow. The shapes carry it; the behaviour waits for M3.
- **MCP servers over HTTP downstream** of the hub, and hub-native tools (`agents.*`), come with M3.
- **`harness_login` sessions and the OAuth broker** for ChatGPT logins wait on §13 question 4 (OpenAI terms). Their spend shows as `harness_reported` (§1.2).
- **Provider keys at rest.** OS keychain or a separate node user, after M2 (§3).
- **Holiday pricing.** DeepSeek's off-peak holidays are not modelled; costs on those days are over-estimates.
- **Registry editing in the PWA**, and trusting an MCP server from the desktop app instead of the CLI.

## 9. Revision 2: review response

Applied, by review point: 1 namespaced secrets with capability halves (§1.4,
§1.6); 2 node-side trust by launch hash and a pinned empty `cwd` (§1.6, §1.8);
3 strict MCP config per harness, the refusal rule, a canary and the
`request_tools` check (§1.7, §6); 4 per-code ids, one hash per claim, burn
after five, stated entropy and a LAN-versus-LAN test (§2, U12); 5 independent
constants and a cost self-test in `m2.mjs`, plausibility bands, the tier
assumption (§6, top of plan); 6 the usage mapping table, invariant, `UsageRaw`
and the rounding rule (§1.2, §1.8); 7 the regression stated and the secret
scans widened (§3, §6); 8 the bypass check and its agreement assertion
(§1.2, §6); 9 the end-of-turn order, `Revoked` tokens and `rejected_revoked`
(§1.6, §1.8); 10 the effort table with wire-confirmed cells only (§1.7, §6);
11 P0 results in `docs/M2-P0.md`, allowed outcomes per cell, U6b, WebSocket
and tool-type probes, a 24-turn budget; 12 integrity and build-script checks,
`--ignore-scripts`, fork diff review and pick criteria, no `overrides`; 13 rule
ids, registry version in `mcp_call`, per-harness rules, `ask` in the enums; 14
the hub protocol details and the SDK conformance test; 15 the gateway details;
16 auth mode and spend source recorded, `broker::check` with a real input,
untested rows labelled; 17 `allow.ts` and `outbox.rs` to the coordinator, the
full crate list in U0; 18 changed generated files kept and reported, visible
undelivered instructions, `O_EXCL`, path rules; 19 every dynamic trailer,
property test, panic teardown, `lock_recover`; 20 real-stack close-code
checks, 4401 to pairing, backoff cap; 21 retry limit across runs, served-model
constant, approval count, cross-session and control-plane negatives, port
variable and lock, spend ceiling; 22 `deepseek-v4-pro` cut, `openai_chat` and
`count_tokens` conditional, ownership script cut; 23 ignored-path check,
staged secret scan, header-free fixtures, a doc grep, the README note.

### Decisions on points rejected or narrowed

- **8, make `drop` the default.** Rejected: on a normal machine the harness holds no provider key, so a bypass already fails; dropping proxy variables by default would break agents' own network tools on proxied networks.
- **9, re-mint the token every turn.** Rejected: the token lives as long as the harness process, so M3 follow-ups reuse it without a rewrite, and no background call is cut off mid-session.
- **6, nano-USD per Mtok is exact only at $0.001 granularity.** Rejected: the unit represents prices down to 10⁻¹⁵ USD per token, so OpenRouter's decimal per-token prices fit as integers; the loader refuses any that do not.
- **12, the `@openai/codex` override forces a version outside the adapter's range.** Narrowed: 0.165.0 is inside `^0.165.0`, but the override is redundant with the lockfile, so it is removed.
- **13, per-session policy scope.** Rejected: the snapshot is already frozen per session, so a session-scoped policy adds nothing; per-harness rules are added.
- **13, a missing policy should not mean deny-all.** Rejected: deny by default is the intended secure default.
- **17, `pbkdf2` crate.** Rejected: PBKDF2 runs in the control plane through WebCrypto, so no Rust crate is needed.
- **17, U10 needs C's registry shape.** Rejected: the registry shape is protocol (U1), which U10 already depends on, and `--registry` is parsed with the protocol crate.
- **18, TOCTOU in the marker check.** Narrowed: the compiler runs before the harness starts, in a fresh worktree, so no concurrent writer exists; `O_EXCL` and rename writes are added anyway.
- **22, cut the OpenRouter route.** Rejected: the milestone asks for OpenRouter to be config-ready; it stays configured, unpriced and uncalled.
- **4, a per-id failure cap with no lockout.** Narrowed: a stranger who finds a live id can still burn that code; this is recorded in §3, and recovery is a new code.
