# Alethio

Alethio runs AI coding-agent harnesses on your own machines and lets you drive
them from your phone. You start a session in the phone PWA, pick a harness
(Claude Code, Codex, DeepSeek Harness `dsh` or Pi), a model and an effort, and
it runs on your laptop over ACP. Every event streams to the phone, and you
answer approvals there. Each version of the workspace is a git commit with
`Agent-Session`, `Causation-Id`, `Harness` and `Model` trailers.

Since M2 the node also runs, on loopback, a model gateway and an MCP hub. Every
model call goes through the gateway, which holds the provider key and records
the call's cost. Every MCP tool call goes through the hub, which enforces your
tool policy. The skills, instructions and MCP servers in the registry are
rendered into each harness's native layout for each session.

Since M3 every session is the root of an agent tree. Any agent, on any
harness, starts children on other harnesses through the hub's native tools
(`agents__spawn`, `agents__wait`, `board__claim`, `agents__send`, …). The
control plane runs one `SwarmDO` per tree that enforces budgets and caps,
detects deadlocks and stuck agents, validates every message and every child's
result, and kills subtrees. Profiles can be published as A2A endpoints, and
agents can call registered external A2A agents. The phone shows the tree, the
task board and every coordination event.

The design is in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). The build
plans are [`docs/M1-PLAN.md`](docs/M1-PLAN.md),
[`docs/M2-PLAN.md`](docs/M2-PLAN.md) and [`docs/M3-PLAN.md`](docs/M3-PLAN.md),
with the harness probe results in [`docs/M2-P0.md`](docs/M2-P0.md) and
[`docs/M3-P0.md`](docs/M3-P0.md).

| Path | What it is |
|---|---|
| `apps/control-plane` | The Worker and its Durable Objects (`UserDO`, `SessionDO`, `NodeDO`, `RegistryDO`, and per tree `SwarmDO`, `TaskBoardDO`, `TopicDO`), run locally on workerd |
| `apps/node` | `alethio-node`, the Rust execution node: node link, outbox, harness supervisor, git worktrees, model gateway, MCP hub, skills compiler |
| `apps/node/harness` | The pinned harness packages: Claude Code's ACP adapter, Codex (`codex-acp`), `dsh`, Pi with `pi-acp` |
| `apps/web` | The phone PWA (Preact), served by the Worker |
| `packages/protocol` | The wire types: Rust is the source of truth, TypeScript is generated |
| `scripts/` | Dev server, checks, smoke scripts and the acceptance scripts |

## Run it locally

You need Node.js 22, pnpm 10, Rust 1.97, git, python3, and the Claude Code CLI
(`claude`) on `PATH`. `pnpm install` installs Codex, `dsh` and Pi into
`apps/node/harness`. The steps use DeepSeek, which serves both API formats the
harnesses speak.

1. Install the dependencies and build:

   ```sh
   pnpm install --frozen-lockfile
   pnpm -r build
   cargo build --release -p alethio-node
   ```

2. Start the control plane and enroll this machine as the node:

   ```sh
   scripts/dev-local.sh --data .data/control-plane \
     --enroll-node-cmd "target/release/alethio-node enroll --cp http://127.0.0.1:8790 --data .data/node --work-root .data/work --code-stdin"
   ```

   On a new data dir, the script prints `PAIRING_CODE <code> kind=device` and
   `ENROLL_NODE exit=0`. Keep it running. The code is valid for one hour and
   for one phone.

3. Give the node your DeepSeek key. It reads the value from stdin and stores
   it in `.data/node/node.sqlite` (mode 0600):

   ```sh
   target/release/alethio-node secrets set provider/deepseek --stdin --data .data/node
   ```

   The model key no longer goes in the node's env. Only the gateway reads it,
   and no harness ever sees it: each harness gets a per-session token that
   works only on the node's loopback port while the session runs. This is a
   step back from M1 in one way. The key is now on disk, and an agent running
   as your user can read `node.sqlite`. OS keychain storage or a separate node
   user will close this after M2.

4. In a second terminal, start the node:

   ```sh
   target/release/alethio-node serve --data .data/node
   ```

   The node keeps `SSL_CERT_FILE` and any proxy variables for its own calls
   to the provider. Harnesses need neither to reach the plain-HTTP loopback;
   pass `--harness-proxy-env drop` to withhold the proxy variables from them.
   `alethio-node harnesses --data .data/node` prints which harnesses are
   installed and answered an ACP `initialize`.

5. Open <http://127.0.0.1:8790>, enter the pairing code (16 digits), tap
   **New task**, pick the harness, model and effort, and start a session.
   Answer each approval card, or tap **Stop**. **Settings** (top right) lists
   each harness and gateway model.

The session's worktree is `.data/work/worktrees/<session ulid>`, on branch
`alethio/<session ulid>`. To see the checkpoint trailers, run
`git -C .data/work/worktrees/<ulid> log -1 --format=%B`.

### Skills, instructions and MCP servers

The registry lives in the control plane and is written through its API, from
a paired browser (the PWA's own cookie and `Origin`). For example, from the
browser console on the PWA:

```js
await fetch("/api/registry/items/mcp_server/tickets", { method: "PUT", headers: { "content-type": "application/json" },
  body: JSON.stringify({ kind: "mcp_server", name: "tickets", command: "/usr/bin/node", args: ["/abs/server.mjs"], env: [], secret_env: ["TICKET_SECRET"] }) });
```

Item kinds are `skill`, `instruction`, `mcp_server` and `tool_policy` (see
`docs/M2-PLAN.md` §1.4). Without a `tool_policy`, every MCP tool is denied. A
new or changed `mcp_server` does not run until you trust it on the node:

```sh
target/release/alethio-node mcp list --data .data/node          # tickets untrusted <sha256>
target/release/alethio-node mcp trust tickets <sha256> --data .data/node
printf %s "$SECRET" | target/release/alethio-node secrets set mcp/tickets/TICKET_SECRET --stdin --data .data/node
```

`mcp list` shows the servers of the last session the node started. A server's
`secret_env` names resolve only from `mcp/<server>/<VAR>` secrets.

### Agent trees

A session's agent can start children with `agents__spawn`, giving a harness
and model (or a registry `profile`), `workspace: "fork"` (its own worktree from
a snapshot of the spawner's files) or `"share"` (the spawner's worktree), and a
brief with a goal, at least one acceptance criterion and a report format. The
brief is the child's first prompt and is written to `.agent/brief.md`. Each
child also gets the generated `alethio-coordination` skill. A criterion may be
checked (`result_contains`, `file_exists`, `file_contains`); a child whose
result fails a check is sent back up to `send_back_rounds` times, then
escalated. A brief that checks nothing is reported as "accepted, nothing
checked".

New task picks the tree's approval floor. `escalation` (the default) lets an
agent work inside its sandbox and asks the phone for anything outside it;
`per_tool` asks before every shell command, edit and fetch; `none` asks
nothing. A child's harness must enforce the floor, so a tree with a `dsh` or Pi
child needs `none` (only Claude Code and Codex enforce `escalation`). Profile
tool rules can only deny; the denies of every ancestor apply to a child.
Outbound A2A calls need an explicit `tool_policy` rule allowing `a2a`/`call`.
The server names `agents`, `board`, `topic` and `a2a`, and the skill name
`alethio-coordination`, are reserved.

Limits are per tree, set in the create request (`limits`): a budget (tokens,
nano-USD, wall time) for the whole tree and per child, depth, fan-out, agents,
messages per pair, turns, send-back rounds and the stuck threshold. The tree
view on the phone shows every agent with its spend and budget bars, open
waits, native sub-agents (partly visible) and a Kill per subtree; its Board tab
shows tasks, decisions and contracts.

### A2A

Publish a profile with an `a2a_endpoint` registry item, then mint a bearer
token with `POST /api/a2a/endpoints/<name>/tokens` (shown once; revoke all with
`DELETE`). The card is at `/a2a/<name>/.well-known/agent-card.json` and the
JSON-RPC endpoint at `/a2a/<name>`, both behind the bearer, speaking A2A v1.0
and v0.3. An inbound message runs at floor `per_tool` with no native tools,
one agent, at most 2 live trees per endpoint and 10 sends a minute per token,
unless the endpoint item says otherwise. To call an external agent, register an
`a2a_agent` with its card URL and store its token on the node:

```sh
target/debug/alethio-node secrets set a2a/echo/token --stdin --data .data/node
```

### Session tokens

A harness's session token is accepted only from a process in its own session's
process group (Linux), so one agent's shell cannot use another's token.
`alethio-node serve --unsafe-trust-peer-pid <pid>` admits one extra pid, for
tests; the node prints a warning when it is set. Every event the node sends is
scrubbed of registered secret values and key-shaped strings first.

### Pairing a phone on your LAN

To pair a phone on your LAN, add `--listen <lan address>:8791` to
`dev-local.sh` and open `http://<lan address>:8791` on the phone. On plain HTTP
the device cookie is not `Secure`, and the script prints a warning. To start
over, stop both processes and delete `.data/`.

## Test it

| Command | What it checks | Model calls |
|---|---|---|
| `scripts/test-all.sh` | Pins, typecheck, protocol drift, every unit suite, `dev-local.sh --check` and the PWA checks. Ends with `ALL GREEN <n> suites`. | none |
| `scripts/smoke-acp.sh --harness <h>` | One real turn of one harness (`claude-code`, `codex`, `dsh`, `pi`) through the node's supervisor, gateway and hub, with no control plane. | one turn |
| `scripts/e2e-m1.sh` | The M1 acceptance run: real workerd, the release node, Claude Code on `deepseek-flash`, and a phone-sized Chromium. Ends with `VERDICT: PASS`. | four turns |
| `scripts/e2e-m3.sh` | The M3 acceptance run: a Claude Code parent with Codex and `dsh` children coordinating through the board and a message, a send-back, caps, a deadlock, a budget kill, stuck and wall-time limits, stolen tokens and secrets, inbound and outbound A2A, and the tree on the phone. Ends with `VERDICT: PASS`. | several trees, at most $0.15 |
| `scripts/e2e-m2.sh` | The M2 acceptance run: the same task, skill and MCP server on every harness from the phone, through the gateway and the hub, plus isolation, denial and revocation checks. Ends with `VERDICT: PASS`. | one turn per harness, at most $0.02 |
| `scripts/secret-scan.sh <paths>` | Looks for provider keys, session tokens and given literals in files; `--cached` scans staged files. | none |

The acceptance scripts store the provider key the node uses as a node secret.
In a session whose egress proxy adds the real DeepSeek key, any value works
(`e2e-m1.sh` uses `proxy-injected`, `e2e-m2.sh` a random sentinel it then
looks for in every log and file). Each run writes its logs, data and
screenshots to `.e2e/run-<timestamp>/`, `.e2e/m2-<timestamp>/` or
`.e2e/m3-<timestamp>/`, on a pass too. To run some scenarios only, pass `--only`
(`a,a2,r,s,b` for M1, `s,h,d` for M2, `s,t,d,a,p` for M3). `e2e-m2.sh` also takes `--harnesses`, uses port `E2E_M2_PORT`
(default 8805), and refuses a second concurrent run. To see the control plane
and node logs, pass `--log`.
