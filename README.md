# Alethio

Alethio runs AI coding-agent harnesses on your own machines and lets you drive
them from your phone. Milestone M1 is one vertical slice: you start a session
in the phone PWA, it runs on your laptop through Claude Code over ACP, every
event streams to the phone, and you answer approvals there. Each version of
the workspace is a git commit with `Agent-Session`, `Causation-Id`, `Harness`
and `Model` trailers.

The design is in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), and the M1
build plan is in [`docs/M1-PLAN.md`](docs/M1-PLAN.md).

| Path | What it is |
|---|---|
| `apps/control-plane` | The Worker and its three Durable Objects (`UserDO`, `SessionDO`, `NodeDO`), run locally on workerd |
| `apps/node` | `alethio-node`, the Rust execution node: node link, outbox, harness supervisor, git worktrees |
| `apps/web` | The phone PWA (Preact), served by the Worker |
| `packages/protocol` | The wire types: Rust is the source of truth, TypeScript is generated |
| `scripts/` | Dev server, checks, and the M1 acceptance script |

## Run M1 locally

You need Node.js 22, pnpm 10, Rust 1.97, git, python3, and the Claude Code CLI
(`claude`) on `PATH`. The steps use DeepSeek through its Anthropic-format API.
Any endpoint that Claude Code accepts works the same way.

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

3. In a second terminal, start the node with the model endpoint in its env:

   ```sh
   ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic ANTHROPIC_AUTH_TOKEN=<your key> \
     target/release/alethio-node serve --data .data/node
   ```

   The node passes only an allowlist of variables to the harness. Its own
   token never reaches the harness.

4. Open <http://127.0.0.1:8790>, enter the pairing code, tap **New task**, and
   start a session. Answer each approval card, or tap **Stop**.

The session's worktree is `.data/work/worktrees/<session ulid>`, on branch
`alethio/<session ulid>`. To see the checkpoint trailers, run
`git -C .data/work/worktrees/<ulid> log -1 --format=%B`.

To pair a phone on your LAN, add `--listen <lan address>:8791` to
`dev-local.sh` and open `http://<lan address>:8791` on the phone. On plain HTTP
the device cookie is not `Secure`, and the script prints a warning. To start
over, stop both processes and delete `.data/`.

## Test it

| Command | What it checks | Model calls |
|---|---|---|
| `scripts/test-all.sh` | Pins, typecheck, protocol drift, every unit suite, `dev-local.sh --check` and the PWA checks. Ends with `ALL GREEN <n> suites`. | none |
| `scripts/smoke-acp.sh` | One real Claude Code turn through the node's supervisor, with no control plane. | one turn |
| `scripts/e2e-m1.sh` | The M1 acceptance run: real workerd, the release node, Claude Code on `deepseek-flash`, and a phone-sized Chromium. Ends with `VERDICT: PASS`. | four turns |

`scripts/e2e-m1.sh` gives the harness `ALETHIO_E2E_BASE_URL` and
`ALETHIO_E2E_AUTH_TOKEN` from your env. Without them it uses DeepSeek with the
token `proxy-injected`, for a proxy that adds the real key. Each run writes its
logs, data and screenshots to `.e2e/run-<timestamp>/`. To run some scenarios only,
pass `--only a,a2,r,s,b`. To see the control plane and node logs, pass `--log`.
