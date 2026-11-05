# M0-3: one Rust ACP client for Claude Code (on DeepSeek) and dsh

## Question

Can one small Rust ACP client drive (A) Claude Code through its ACP adapter, pointed at
DeepSeek's Anthropic-format API, and (B) DeepSeek Harness (`dsh --profile acp`) through
the same code path: initialize, new session, one prompt with a file write, streamed updates,
a permission request answered programmatically, cancel of a second prompt mid-turn, and
every ACP update mapped onto our event shape `{seq, ts, session, actor, type, payload}`?

Answer: **yes**. Both harnesses passed every step, twice in a row.

## Setup (versions)

| Thing | Version |
|---|---|
| Rust ACP client crate | `agent-client-protocol = "=5.0.0"` (pins `agent-client-protocol-schema =1.15.1`), features `stdio`, `process` |
| rustc / cargo | 1.97.0 |
| Node | v22.23.4 |
| Claude Code ACP adapter | `@agentclientprotocol/claude-agent-acp@0.100.0` (the Zed packages `@zed-industries/claude-code-acp` and `@zed-industries/claude-agent-acp` are deprecated renames of this) |
| Claude Agent SDK (adapter dep) | `@anthropic-ai/claude-agent-sdk@0.3.316`, built for CLI 2.1.316 |
| Claude Code CLI actually run | `/opt/node22/bin/claude` 2.1.318, via `CLAUDE_CODE_EXECUTABLE` |
| DeepSeek Harness | `@deepseek-ai/dsh@0.2.1-rc.5` (npm `latest`), ACP agent reports `deepseek-harness-acp 0.0.1` |
| Model | `deepseek-flash` for both |

Harness launch, each with cwd = a fresh `git init` workspace under `work/<harness>/ws` and
`HOME` under `work/<harness>/home`:

- A: `node node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js` with
  `ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic`, `ANTHROPIC_AUTH_TOKEN=proxy-injected`,
  `ANTHROPIC_MODEL` and the opus/sonnet/haiku/small-fast defaults all `deepseek-flash`,
  `CLAUDE_CONFIG_DIR` under the temp home, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.
- B: `node node_modules/@deepseek-ai/dsh/lib/bin.js --profile acp` with
  `DSH_HOME`/`DSH_AGENTS_HOME` under the temp home, `DEEPSEEK_API_KEY=proxy-injected`,
  `DSH_PERMISSION_MODE=read-only`. The model is switched to `deepseek-flash` over ACP with
  `session/set_config_option`.

The API key is a network secret injected by the egress proxy; every key env var is the
placeholder `proxy-injected`.

## What run.sh does

1. `npm ci` (pinned harness packages), `cargo build --release`.
2. For `claude` then `dsh`, runs `target/release/m0-3-acp <harness>` under `env -i` plus an
   allowlist (PATH, proxy, CA vars). Without that, the child Claude Code would inherit the
   parent agent's `CLAUDE_CODE_*` session variables.
3. The client (`src/main.rs`, one code path, a two-row harness table) does:
   `initialize` → `session/new` → optional `session/set_config_option` model switch →
   prompt 1 `"create hello.txt containing hi, then read it back"` → reads `ws/hello.txt` from
   disk → prompt 2 (a 3000-word essay) → `session/cancel` after 3 updates or 6 s, whichever
   first → checks `stopReason == cancelled`.
4. Every `session/update` is read untyped (raw JSON) so unknown kinds and `_meta` survive, mapped
   by one table (`map_update`) to an event type, and appended to `work/<h>/events.jsonl`.
   `session/request_permission` is answered by kind (`allow_once` first) and logged as an
   `approval_request` / `approval` pair. Raw wire frames go to `work/<h>/wire.log`.
5. Prints `OBSERVE`, `STEP`, `RESULT` lines, the kind table per harness, and the `VERDICT`.

## Observations

Run 1 (non-`EVENT` lines; full event lines are in `work/*/events.jsonl` after a run):

```
OBSERVE versions: node=v22.23.4 rustc=1.97.0 claude=2.1.318 adapter=0.100.0 dsh=0.2.1-rc.5 acp-crate=5.0.0
######## harness claude
OBSERVE claude.initialize_ms: 270
OBSERVE claude.agent_info: {"name":"@agentclientprotocol/claude-agent-acp","title":"Claude Agent","version":"0.100.0"}
OBSERVE claude.agent_capabilities: {"loadSession":true,"promptCapabilities":{"image":true,"audio":false,"embeddedContext":true},"mcpCapabilities":{"http":true,"sse":true},"sessionCapabilities":{"list":{},"delete":{},"additionalDirectories":{},"resume":{},"close":{}},"auth":{"logout":{}},"_meta":{"claudeCode":{"promptQueueing":true},"authStatus":{}}}
OBSERVE claude.new_session_ms: 611
OBSERVE claude.config_options: mode="default" model="opus" effort="default" ultracode="off"
OBSERVE claude.has_modes: true
OBSERVE claude.has_models_field: false
OBSERVE claude.set_model: not needed or not offered
OBSERVE claude.prompt1_ms: 6325
OBSERVE claude.prompt1_stop: EndTurn
OBSERVE claude.hello_txt: Some("hi\n")
OBSERVE claude.prompt1_updates: 75
OBSERVE claude.approvals_answered: 1
OBSERVE claude.cancel_sent_after_ms: 1330
OBSERVE claude.cancel_to_response_ms: 8
OBSERVE claude.prompt2_stop: Cancelled
OBSERVE claude.updates_after_cancel_response_3s: 0
== claude ACP update kinds -> event types ==
acp update kind                        count  _meta  event type      mapping
agent_message_chunk                       32      0  message_chunk   clean
agent_thought_chunk                       37      0  message_chunk   lossy: thought vs answer survives only in payload
available_commands_update                  2      0  status          lossy: session metadata, no typed event
notification:_auth/status_update           1      0  status          lossy: unknown to schema 1.15.1
session_info_update                        1      0  status          lossy: session metadata, no typed event
tool_call                                  2      2  tool_call       clean
tool_call_update:completed                 2      2  tool_result     clean
tool_call_update:none                      5      5  tool_call       lossy: patch to an earlier tool_call, not a new call
usage_update                               9      9  status          lossy: no usage/cost event type
OBSERVE claude.events_logged: 100
OBSERVE claude.total_ms: 11565
== claude steps ==
STEP claude initialize           PASS  protocolVersion=1
STEP claude session/new          PASS  4 config options
STEP claude prompt (stream)      PASS  stop=EndTurn updates=75
STEP claude file written         PASS  hello.txt=Some("hi\n")
STEP claude permission answered  PASS  1 approval(s)
STEP claude cancel mid-turn      PASS  stop=Cancelled in 8ms
RESULT claude: PASS
######## harness dsh
OBSERVE dsh.initialize_ms: 1660
OBSERVE dsh.agent_info: {"name":"deepseek-harness-acp","version":"0.0.1"}
OBSERVE dsh.agent_capabilities: {"loadSession":false,"promptCapabilities":{"image":false,"audio":false,"embeddedContext":false},"mcpCapabilities":{"http":true,"sse":false},"sessionCapabilities":{"list":{},"resume":{},"close":{}},"auth":{}}
OBSERVE dsh.new_session_ms: 25
OBSERVE dsh.config_options: model="[\"deepseek-official\",\"deepseek-v4-flash\"]" reasoning_effort="high"
OBSERVE dsh.has_modes: false
OBSERVE dsh.has_models_field: false
OBSERVE dsh.set_model: ["deepseek-official","deepseek-flash"] ok=true
OBSERVE dsh.prompt1_ms: 5120
OBSERVE dsh.prompt1_stop: EndTurn
OBSERVE dsh.hello_txt: Some("hi\n")
OBSERVE dsh.prompt1_updates: 14
OBSERVE dsh.approvals_answered: 1
OBSERVE dsh.cancel_sent_after_ms: 6049
OBSERVE dsh.cancel_to_response_ms: 10
OBSERVE dsh.prompt2_stop: Cancelled
OBSERVE dsh.updates_after_cancel_response_3s: 0
== dsh ACP update kinds -> event types ==
acp update kind                        count  _meta  event type      mapping
agent_message_chunk                        1      0  message_chunk   clean
agent_thought_chunk                        4      0  message_chunk   lossy: thought vs answer survives only in payload
tool_call                                  3      0  tool_call       clean
tool_call_update:completed                 2      0  tool_result     clean
tool_call_update:failed                    1      0  tool_result     clean
usage_update                               4      0  status          lossy: no usage/cost event type
OBSERVE dsh.events_logged: 25
OBSERVE dsh.total_ms: 15934
== dsh steps ==
STEP dsh initialize           PASS  protocolVersion=1
STEP dsh session/new          PASS  2 config options
STEP dsh prompt (stream)      PASS  stop=EndTurn updates=14
STEP dsh file written         PASS  hello.txt=Some("hi\n")
STEP dsh permission answered  PASS  1 approval(s)
STEP dsh cancel mid-turn      PASS  stop=Cancelled in 10ms
RESULT dsh: PASS
VERDICT: PASS one Rust ACP client drove Claude Code (DeepSeek) and dsh through the same code path
```

Run 2, immediately after, again `VERDICT: PASS` with every `STEP` passing (Claude: 104
updates in prompt 1; dsh: 13).

Approval pairs and cancel, raw (truncated at 260 chars by the client):

```
EVENT {"seq":23,"ts":"2026-11-05T06:18:48.121871935Z","session":"claude:2400d8b4-ac55-44dc-bc03-3de71c8bfd4a","actor":"agent:claude","type":"approval_request","payload":{"sessionId":"2400d8b4-ac55-44dc-bc03-3de71c8bfd4a","toolCall":{"toolCallId":"call_00_ET_Aa
EVENT {"seq":24,"ts":"2026-11-05T06:18:48.121909657Z","session":"claude:2400d8b4-ac55-44dc-bc03-3de71c8bfd4a","actor":"supervisor:auto-policy","type":"approval","payload":{"toolCallId":"call_00_ET_AadXs6JV9AfjdnqYBwBD3708","decision":"allow","optionId":"allow-
EVENT {"seq":98,"ts":"2026-11-05T06:18:53.236625315Z","session":"claude:2400d8b4-ac55-44dc-bc03-3de71c8bfd4a","actor":"user","type":"status","payload":{"step":"session/cancel"}}
EVENT {"seq":100,"ts":"2026-11-05T06:18:53.244784267Z","session":"claude:2400d8b4-ac55-44dc-bc03-3de71c8bfd4a","actor":"supervisor","type":"status","payload":{"step":"prompt2","stopReason":"Cancelled"}}
EVENT {"seq":12,"ts":"2026-11-05T06:19:00.72561817Z","session":"dsh:49738e00-afd5-4e27-9235-73ab6f410626","actor":"agent:dsh","type":"approval_request","payload":{"sessionId":"49738e00-afd5-4e27-9235-73ab6f410626","toolCall":{"toolCallId":"call_00_aZS3O8MSorIN
EVENT {"seq":13,"ts":"2026-11-05T06:19:00.7256636Z","session":"dsh:49738e00-afd5-4e27-9235-73ab6f410626","actor":"supervisor:auto-policy","type":"approval","payload":{"toolCallId":"call_00_aZS3O8MSorINCTSRqro56262","decision":"allow","optionId":"allow-once","o
EVENT {"seq":23,"ts":"2026-11-05T06:19:09.140458595Z","session":"dsh:49738e00-afd5-4e27-9235-73ab6f410626","actor":"user","type":"status","payload":{"step":"session/cancel"}}
EVENT {"seq":25,"ts":"2026-11-05T06:19:09.151262913Z","session":"dsh:49738e00-afd5-4e27-9235-73ab6f410626","actor":"supervisor","type":"status","payload":{"step":"prompt2","stopReason":"Cancelled"}}
```

### Per-step result

| Step | A: Claude Code on DeepSeek | B: dsh |
|---|---|---|
| initialize | PASS (270 ms) | PASS (1.7 s, profile boot) |
| session/new | PASS; config options `mode`, `model`, `effort`, `ultracode`; also legacy `modes` | PASS; config options `model`, `reasoning_effort` |
| model = deepseek-flash | via env; `usage_update._meta["_claude/model"]` = `deepseek-flash` | via `session/set_config_option`, value is the opaque string `["deepseek-official","deepseek-flash"]` |
| prompt streams | PASS, token-level chunks (75 updates) | PASS, committed messages only (14 updates) |
| file written | PASS, `hi\n` on disk | PASS, `hi\n` on disk |
| permission answered | PASS, asked before Write; options allow-once / allow-always / reject | PASS, only after the sandbox denied the first write and the model retried with a justification; options allow-once / reject-once |
| cancel mid-turn | PASS, cancel at 1.3 s, `cancelled` 8 ms later | PASS, cancel at 6 s (no update had arrived yet), `cancelled` 10 ms later |

### Mapping table (both harnesses, both runs)

| ACP update kind | Claude | dsh | Our type | Mapping |
|---|---|---|---|---|
| `agent_message_chunk` | yes | yes | message_chunk | clean |
| `agent_thought_chunk` | yes | yes | message_chunk | lossy: thought vs answer only in payload |
| `tool_call` | yes, `_meta.claudeCode.toolName` | yes, `kind: other` always | tool_call | clean |
| `tool_call_update` status completed/failed | yes | yes | tool_result | clean for dsh; for Claude Write the result body is only in `_meta.claudeCode.toolResponse` on an earlier status-less update |
| `tool_call_update` without status | yes (title, rawInput, diff, toolResponse) | no | tool_call | lossy: a patch to an earlier call |
| `usage_update` | yes, with `cost` and `_meta._claude/model` | yes, `used`/`size` only, no cost | status | lossy: no usage/cost type |
| `available_commands_update` | yes | no | status | lossy |
| `session_info_update` (title) | yes | no | status | lossy |
| `_auth/status_update` notification (adapter extension) | yes | no | status | lossy: not in schema 1.15.1 |
| `session/request_permission` (request) | yes | yes | approval_request + approval | clean |
| prompt response `stopReason` | yes | yes | status | clean |

## Verdict

**PASS.** One Rust client on `agent-client-protocol 5.0.0` drove both harnesses through one
code path. The only per-harness differences were launch command and env, which is
configuration, not code. Every step passed for both, on two consecutive runs.

## Surprises

- The Claude adapter's `model` config option says `opus` and offers `default/opus/fable/sonnet/haiku`
  even when every request goes to DeepSeek. The real model is only visible in
  `usage_update._meta["_claude/model"]`.
- Claude Code's `usage_update.cost` reported $0.081 for one ~11k-token turn on `deepseek-flash`.
  That looks like Claude list pricing applied to DeepSeek tokens (inferred, not checked
  against DeepSeek's bill). It cannot be trusted as spend.
- Claude Code's context `size` is 200000. DeepSeek reports a 1048576 window for `deepseek-flash`,
  and dsh's `usage_update.size` matches it.
- dsh never asks for a write inside the workspace under its default `workspace-write` mode.
  Approval only happens on sandbox escalation. The mode is set by the harness-native env var
  `DSH_PERMISSION_MODE`, not by ACP.
- dsh streams committed messages, not tokens. The 3000-word essay arrived as one chunk after
  33 s in an early run, so "cancel after the first update" fires too late. The supervisor must cancel on time
  or on user action, not on progress.
- dsh's `tool_call` always has `kind: other` and a bare tool name as title. Its permission
  request carries only the `toolCallId`, so the UI must join it to the earlier `tool_call`.
- dsh offers no `allow_always` option. Its approval vocabulary is one-shot only.
- The ACP crate's `AcpAgentConfig` has no cwd field and only adds env vars. Both had to be
  handled around it (process cwd, `env -i`).
- dsh model ids over ACP are opaque JSON-array strings (`["deepseek-official","deepseek-flash"]`),
  and its default is `deepseek-v4-flash`, a name `/models` does not list.

## What this changes in the architecture doc

- §5 harness supervisor: keep one ACP client. Add a per-harness **launch profile** (command,
  env allowlist built from empty, cwd, permission-mode env such as `DSH_PERMISSION_MODE`,
  model selection either by env or by `session/set_config_option`). Never inherit the node's env.
- §4 events: add a typed `usage` event (or make `model_call` carry it) with tokens, context
  window, served model, and a cost field that the model gateway computes, not the harness.
  Add `thought` as a `message_chunk` channel. Treat `tool_call_update` as a patch keyed by
  `toolCallId`: our log needs `tool_call` create + update semantics, not one event per call.
  Keep raw `_meta` in the payload. Claude's tool results live there.
- §5 approvals: the approval policy differs per harness (Claude: per tool; dsh: only on sandbox
  escalation, one-shot only). The supervisor cannot rely on ACP alone to get an approval
  prompt; it has to configure each harness's own policy.
- §6.1: Claude Code on DeepSeek works over ACP with env only, but the harness's own model label,
  context size and cost are wrong. The gateway (§5) must be the source of truth for model and spend.
- Not expressible over stable ACP v1, from docs and this run: harness-native sub-agents (Claude
  adapter: unstable `subagent_update` RFD behind `clientCapabilities.subagents`, crate feature
  `unstable_subagents`; dsh: descendants are folded into the parent prompt with no updates), cost
  (Claude-only, wrong on DeepSeek), served model (Claude `_meta` only). Model and effort
  selection *is* expressible through `configOptions`, but ids are harness-specific and opaque.

Throwaway. Nothing here is production code.
