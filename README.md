# Alethio

Alethio runs AI coding-agent harnesses on your own machines and lets you drive
them from your phone. You start a session in the phone PWA, pick a harness
(Claude Code, Codex, DeepSeek Harness `dsh`, OpenCode or Pi), a model and an effort, and
it runs on your laptop over ACP. Every event streams to the phone, and you
answer approvals there. Each version of the workspace is a git commit with
`Agent-Session`, `Causation-Id`, `Harness` and `Model` trailers.

This is early software, and "Alethio" is a working name that may change. Agents
run commands on your machine as your user, so read
[First run](#first-run) before you give one a key.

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

Since M4 it runs anywhere. Agents run on any of your machines: each node
advertises its harnesses and workspace providers, and sessions and spawns are
placed by capability, so one tree can span a laptop and a second machine. The
control plane is one bundle that runs on local workerd or on Cloudflare (and
Celld), replicates every object's log to another deployment, and moves between
them by a planned hand-off or a force-promote, driven by `agentctl` or the
phone. Agents share code through the repo remote (`RepoDO`), and a GitHub
comment can open a work item in the phone's Inbox.

The design is in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). The build
plans are [`docs/M1-PLAN.md`](docs/M1-PLAN.md),
[`docs/M2-PLAN.md`](docs/M2-PLAN.md), [`docs/M3-PLAN.md`](docs/M3-PLAN.md) and
[`docs/M4-PLAN.md`](docs/M4-PLAN.md), with the probe results in
[`docs/M2-P0.md`](docs/M2-P0.md), [`docs/M3-P0.md`](docs/M3-P0.md) and
[`docs/M4-P0.md`](docs/M4-P0.md).

| Path | What it is |
|---|---|
| `apps/control-plane` | The Worker and its Durable Objects (`UserDO`, `SessionDO`, `NodeDO`, `RegistryDO`, per tree `SwarmDO`, `TaskBoardDO`, `TopicDO`, and per repo `RepoDO`), run on workerd, Cloudflare or Celld; `src/repl/` is replication, `src/git/` the repo remote |
| `packages/agentctl` | `agentctl`: deploy to Cloudflare, replicate, promote, migrate, digest and wipe |
| `apps/node` | `alethio-node`, the Rust execution node: node link, outbox, harness supervisor, git worktrees, model gateway, MCP hub, skills compiler |
| `apps/node/harness` | The pinned harness packages: Claude Code's ACP adapter, Codex (`codex-acp`), `dsh`, OpenCode (`opencode-ai` and its platform binaries, launched as `opencode acp`), Pi with `pi-acp` |
| `apps/web` | The phone PWA (Preact), served by the Worker |
| `packages/protocol` | The wire types: Rust is the source of truth, TypeScript is generated |
| `scripts/` | Dev server, checks, smoke scripts and the acceptance scripts |

## Run it locally

You need Node.js 22, pnpm 10, Rust 1.97, git, python3, and the Claude Code CLI
(`claude`) on `PATH`. `pnpm install` installs Codex, `dsh`, OpenCode and Pi into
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
child needs `none` (Claude Code, Codex and OpenCode enforce `escalation`; OpenCode meets it by asking per tool). Profile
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
process group, so one agent's shell cannot use another's token. Git is also
accepted from any process that harness started, because harnesses run shell
commands in a group of their own. A Codex agent in `workspace-write` has no
network in its shell and must ask to run `git fetch` outside its sandbox.
`alethio-node serve --unsafe-trust-peer-pid <pid>` admits one extra pid, for
tests; the node prints a warning when it is set. Every event the node sends is
scrubbed of registered secret values and key-shaped strings first.

### Pairing a phone on your LAN

To pair a phone on your LAN, add `--listen <lan address>:8791` to
`dev-local.sh` and open `http://<lan address>:8791` on the phone. On plain HTTP
the device cookie is not `Secure`, and the script prints a warning. To start
over, stop both processes and delete `.data/`.

## The desktop app (M5, M5.1)

Since M5 the whole local stack installs as one app on a Mac (or a Linux
desktop): the control plane on a bundled workerd, the node, a Node.js runtime
and the Codex, Pi, `dsh` and OpenCode harnesses. Since M5.1 the app's main window is a
full client with the phone's screens: New task, follow-up messages, End
session, and approvals when your phone allows them (below).

The desktop's credential is held by the app, never by its web view, and kept
at rest in the OS secret store: the login Keychain on macOS, the Secret
Service on Linux (GNOME Keyring, KWallet or another provider on the D-Bus
session bus, unlocked). The app reaches its control plane through itself, so
no other program on the computer can use that credential while the app runs
(`docs/M5.1-PLAN.md` §1.5, §3). On Linux the item is read out of the keyring
at launch and written back at quit, so while the app is not running any
program you run as this user can read it. With no secret store (a headless
Linux box, no `DBUS_SESSION_BUS_ADDRESS`, no keyring daemon) the app falls
back to M5's view-only window and the setup window says why. So does a
secret store that refuses to keep the credential (a locked keychain, a
Secret Service that rejects writes): the app gives the credential back to
the control plane rather than run with one it cannot keep, shows the store's
reason, and offers Try again.

On macOS the Keychain item may be read only by this build of the app. The app
is signed ad hoc, so after an update macOS asks once whether the new build
may use it: choose Always Allow. A Developer ID signature would end that
prompt.

### Get the app

Download it from the repository's
[Releases](https://github.com/uncrayon/coding-agent-project/releases) page:
`Alethio-<version>-arm64.dmg` (Apple Silicon), `Alethio-<version>-x64.dmg`
(Intel Mac) or the `.deb` (Linux x64). `SHA256SUMS` lists their checksums. The
releases are built by `.github/workflows/release.yml` from a version tag.

On a Mac, open the DMG and drag Alethio onto the Applications link next to it.
Unless the release notes say it is signed, the app is not signed by Apple (ad
hoc only), so macOS refuses to open it the first time. Either run
`xattr -dr com.apple.quarantine /Applications/Alethio.app`, or right-click it
and choose Open (macOS 14 and earlier), or open it once and allow it in System
Settings, Privacy & Security, Open Anyway (macOS 15). To build it yourself on
a Mac: `pnpm install --frozen-lockfile`, `pnpm --filter @alethio/web build`,
`pnpm --filter @alethio/control-plane build`, `cargo build --release --locked
-p alethio-node`, then `node apps/desktop/build.mjs --bundle dmg`. On Linux,
`node apps/desktop/build.mjs --bundle deb` makes a `.deb` for
`sudo apt install ./target/release/bundle/deb/*.deb`.

### First run

On first launch the app starts workerd and the node, enrolls the node, and
opens two windows: the main window (the PWA) and the setup window. The setup
window shows each sidecar, each harness, Claude Code, and the credential: full
control and where it is kept, or view only and why.

- **Set a key.** Pick DeepSeek or OpenRouter, paste the key, Save. The key goes
  straight to the node's secrets (`alethio-node secrets set --stdin`) and is
  never shown again. It is stored in the app's data folder, which any program
  you run as this user, agents included, can read.
- **Claude Code.** The app never ships Claude Code. If `claude` is installed
  (on `PATH`, `~/.local/bin`, `~/.claude/local`, Homebrew, or your login
  shell's `PATH`), the app downloads the pinned Claude Agent SDK from the npm
  registry once, checks it against the sha512 in `apps/desktop/bundle.json`,
  and Claude Code sessions use your `claude`. Without it the setup window says
  Claude Code is unavailable and how to install it; install it and reopen the
  app. Versions outside the supported range are shown as unsupported.
- **Pair a phone.** Click Pair a phone. Only then does the app listen on your
  local network. Scan the QR code with the phone, or open the URL shown, and
  tap Pair. The phone talks plain HTTP to this computer, so pair on a network
  you trust. If the macOS firewall is on, allow incoming connections for
  workerd when asked. The code works once; Pair another phone from Settings on
  the paired phone.
- **Run a session.** New task, on the desktop or on the phone. Leave "Keep it
  open for follow-ups" on to talk to the agent after its turn: type in the box
  under the stream and Send (or Ctrl+Enter, Cmd+Enter on a Mac); the box is
  disabled while the agent works. End session (Stop for a one-turn task)
  stops it from either device. Sessions belong to you, not to a device: one
  started on the desktop shows on the phone, and the other way round.
- **Approvals only from the phone.** On by default. While it is on, the
  desktop shows "Approve on your phone" for an approval and can neither
  approve nor mint pairing codes; the control plane refuses it, not just the
  screen. Turn it off on the phone in Settings, "Approvals only from the
  phone", and within a few seconds the desktop's window offers the approval's
  choices. Only a phone can change this or any other setting.
- **View only on this computer.** The setup window's switch, for a shared
  screen: the desktop credential is revoked and the window shows sessions
  read-only. Turning it off needs a desktop code from the phone (Settings,
  Pair, Desktop) typed into the setup window, so it is disabled until a phone
  is paired.
- **Lost phone, or "Enter a code".** Reset pairing in the setup window revokes
  every phone and desktop credential, keeps sessions, gives this computer full
  control again and shows a new phone code. The setup window asks for a code
  when the keyring lost the credential (a wiped or locked keyring, or a crash
  on Linux while the credential was read out): use a desktop code from the
  phone, or Reset pairing.

The menu has Setup and pairing, Open data folder and Quit. Quitting, or a
crash of the app, stops workerd, the node and every harness.

Data lives in `~/Library/Application Support/dev.alethio.desktop` on macOS and
`~/.local/share/dev.alethio.desktop` on Linux (WebKit keeps its own store under
`~/Library/WebKit`, `~/Library/Caches` and `~/Library/HTTPStorages` on macOS).
The display name and this identifier come from `product.json`; changing the
identifier moves the data folder.

On macOS agent trees and leases work only if the node's peer self-test passes
at start (the node logs `serve: peer binding verified`); otherwise every
session token is refused and the harnesses show the reason. The container
workspace provider is Linux only.

Test-only environment: `ALETHIO_DESKTOP_GATEWAY_TEST_LIMITS=max_calls=<n>,max_output_tokens=<n>`
caps what the node may spend, and `ALETHIO_DESKTOP_SHOW_SETUP=1` opens the setup
window on every launch for a driver that cannot click the menu.

## Run anywhere (M4)

### A second machine

Enroll another machine with a node code minted by a paired device
(`POST /api/pair/codes {"kind":"node"}` with its cookie), the same way as the first:
`alethio-node enroll --cp <url> --data <dir> --work-root <dir> --code-stdin
--name <name>`. A machine without the `claude` CLI passes `--claude-bin` with
any path and lists Claude Code as not installed. **Machines** on the phone
shows every node, online or not, its ready harnesses and workspace providers,
and the agents it runs.

A new session with no machine picked is placed by capability: an online node
with the harness ready, the workspace provider and the model. The `placement`
event lists every other node and why it was ineligible. **Let agents use my
other machines** in New task sets the tree's machine allow-list; an agent may
then spawn a child on another listed machine (`agents__spawn` with
`node: "<name>"`). If one machine in a task is compromised, it can start agents
on the other machines you allow, at the task's approval floor. Work for an
offline node waits in the queue. With
`on_offline: "move"` and `move_after_ms` (10 s to 1 h) it moves to another
capable node, but only while no job for it has gone out.

A tree's budget is shared across machines by leases: each node holds a part of
the tree's remaining budget, reserves each model call's maximum cost before
sending it, and returns what it did not spend when the tree's last session on
that machine ends.

**Remove machine**, on a machine's card in **Machines**, cuts it off at once: its
token is refused, its link closes and its name is free again. Every agent on it,
queued ones included, ends as failed, work it has not sent back is lost, and
those agents' unfinished children on other machines are stopped. A parent agent
is told why. Files and keys already on that machine stay there. To use it again,
enroll it with a new code. Removing needs only the permission that stops an
agent. A control plane with no deployment id, which is what the desktop runs,
does not let the home machine be removed. Elsewhere it can be, and `repo push`
and `repo clone` then stop until the next machine is enrolled, which becomes
home.

### Workspace providers

| Provider | Workspace | What it needs |
|---|---|---|
| `git-worktree` | a worktree of a node-local repo (M1 to M3) | git |
| `repo` | a clone of a repo on the repo remote, on branch `alethio/<ulid>` | git |
| `container` | a worktree, mounted into one container per agent | `serve --container-image <image>`, Docker for the node's user, and a self-contained harness tree (`--harness-dir`, below) |
| `dolt` | a clone of a Dolt database on branch `alethio/<ulid>` | `alethio-node dolt install --from-image <dolt image> --data <dir>` |

The container provider runs the harness in its own mount and pid namespaces,
as your uid, with the worktree and session home mounted and the harness tree
read-only. It is a filesystem and process boundary, not a network one: the
container uses the host network, so the agent reaches what your machine
reaches. No agent gets the Docker CLI or socket, but the node's user needs
Docker access to start containers, and that user is, in effect, root on the
machine. The container mounts the harness dir alone, so it must be
self-contained: build it with `pnpm --filter @alethio/harness-<id> deploy
--legacy --prod <dir>/<id>` for each harness and enroll with `--harness-dir
<dir>` (pnpm's links in `apps/node/harness` point outside it). Codex cannot
use its own sandbox inside a container, so it asks before each command; the
phone answers.

The Dolt provider copies the `dolt` binary out of the pinned
`dolthub/dolt` image once, checks its SHA-256, and runs it on the host.
Agents get `dolt` on their `PATH` and never touch Docker.

### The repo remote

`RepoDO` is a git remote inside the control plane. Create a repo from the
phone or with `PUT /api/repos/<name> {"trunk":"main"}`, then import an
existing history with `alethio-node repo push <name> --dir <git dir> --data
<node dir>`; it pushes in batches under the 32 MiB pack limit P0 measured on
Cloudflare (objects up to 16 MiB). Agents reach the remote only through their
node, with the node's bearer and a pusher fixed by the session token. The
control plane serves a request only when that session is on the calling
machine, is on that repo, and ended less than 24 h ago or not at all. Such a
machine can read every branch of the repo; the agent can push only
`alethio/<ulid>` and `alethio/snap/<ulid>/...`, and cannot move trunk. A forked
child starts from its parent's snapshot ref
`alethio/snap/<parent ulid>/<call>`.

`alethio-node repo push` and `alethio-node repo clone <name> <dest>` work only
from the home machine: the first one enrolled, or the first one enrolled after
the home machine was removed. Only `repo push` moves trunk.

Mirroring trunk to GitHub is configured with `settings.mirror`; the home
machine runs it, started with `--features mirror` and a `github/token` secret.
It is tested only against a local bare repository, because there are no GitHub
credentials here.

Packs are stored as chunks in `RepoDO`'s own SQLite on every target. R2 is not
used: the account answers `GET r2/buckets` with code 10042 "Please enable R2
through the Cloudflare Dashboard".

### Deployments and replication

Each deployment has an id and an index: `local` is 1, `cf` (Cloudflare) 2,
`celld` 3. They share a replication secret, which authenticates every
`/repl/*` call between them, and a seal key, which seals webhook secrets and
signs login links. Pass both on stdin, never in a file or argv:

```sh
printf '%s\n%s\n' "$REPL_SECRET" "$SEAL_KEY" | scripts/dev-local.sh --data .data/control-plane \
  --cp-id local --cp-index 1 --repl-secret-stdin --seal-key-stdin --outbound-via http://127.0.0.1:8792/
node scripts/egress-relay.mjs --port 8792          # local workerd's only way out
printf '%s\n%s\n' "$REPL_SECRET" "$SEAL_KEY" | CLOUDFLARE_API_TOKEN=... \
  node packages/agentctl/src/main.ts deploy cloudflare --name alethio-dev --cp-id cf --cp-index 2 \
  --repl-secret-stdin --seal-key-stdin
```

`agentctl deploy cloudflare` uploads the same `dist/worker.js` local workerd
runs and checks the module Cloudflare serves back has the same SHA-256.
`--allow-wipe-for <minutes>` opens `/admin/wipe` (behind the replication
secret) for that long; `agentctl wipe` uses it. Deploy again without the flag
and `/admin/wipe` answers 404.

With a device cookie saved by `agentctl login --cp <url> --code-stdin`:

| Command | What it does |
|---|---|
| `agentctl replicate --from <primary> --to <replica> --sync` | Adds the replica; every object's log ships to it by `seq`. `--sync` makes it the sync replica: board claims and contracts answer only once it holds them. Returns once it has caught up. |
| `agentctl status --cp <url> [--objects]` | Primary, epoch, each deployment's role and lag, the measured links, the force state and the re-issue list. |
| `agentctl promote --to <cp> --cp <primary>` | Planned hand-off: fence every object, drain to the target, the target assumes; the old primary becomes the sync replica. |
| `agentctl promote --to <cp> --cp <sync replica> --force --acknowledge-lag <n>` | Force-promote, only on the sync replica after the primary has been silent for `ALETHIO_FORCE_AFTER_MS`, with the lag `status` printed. |
| `agentctl migrate --from <url> --to <url>` | Replicate, then hand off: moves every object of the user. |
| `agentctl digest --cp <url> --repl-secret-stdin` | Each object's chain sha and per-table digests. |

When a deposed primary comes back, it parks every write it acknowledged after
the point the new primary holds, and re-sends each one by its command
(`applied` or `already_present`). A write whose command carries a secret, such
as minting an A2A token, cannot be re-sent; it is listed under **Re-issue** on
the new primary's Replication view. Nodes follow the primary on their own:
the old primary tells each node where it went (`moved`), and a node whose
primary is gone for `--cp-failover-ms` tries the others it knows.

On the phone, **Replication** shows each deployment's role, lag and sync
flag, and offers **Hand off** (two taps) on the primary and **Force-promote**
on the sync replica once the primary is silent. A replica is read-only: the
phone shows a banner naming the primary. To open another deployment, use a
login link from **Settings** or the read-only banner (`#login=<ticket>`); each
link works once, for that deployment only.

Cloudflare residuals: the account is on Workers Free (100 000 DO rows written
a day, 10 ms of Worker CPU per request), so the acceptance run budgets 25 000
rows. Celld runs the bundle as an async replica: its `inflateSync` lacks
`info`, so it cannot index pushes, and it reads bindings only from `vars`, so
its replication secret sits in the copied `wrangler.jsonc` (the acceptance run
keeps that copy outside the run directory and deletes it).

### GitHub sources

Register a `github_source` in the registry (repo, events, trigger such as
`/alethio`, allowed authors), then mint its webhook secret once with
`POST /api/sources/<name>/secret` and give it to GitHub with the URL
`<control plane>/hooks/github/<name>`. A signed `issue_comment` or
`pull_request_review_comment` from an allowed author whose body starts with
the trigger opens a work item in **Inbox**; **Start** opens New task with the
text filled in. Duplicate deliveries, bad signatures and other authors are
ignored. Real delivery from GitHub is BLOCKED here: no GitHub credentials.

## Test it

| Command | What it checks | Model calls |
|---|---|---|
| `scripts/test-all.sh` | Pins, typecheck, protocol drift, every unit suite, `dev-local.sh --check` and the PWA checks. Ends with `ALL GREEN <n> suites`. | none |
| `scripts/smoke-acp.sh --harness <h>` | One real turn of one harness (`claude-code`, `codex`, `dsh`, `pi`) through the node's supervisor, gateway and hub, with no control plane. | one turn |
| `scripts/e2e-m1.sh` | The M1 acceptance run: real workerd, the release node, Claude Code on `deepseek-flash`, and a phone-sized Chromium. Ends with `VERDICT: PASS`. | four turns |
| `scripts/e2e-m3.sh` | The M3 acceptance run: a Claude Code parent with Codex and `dsh` children coordinating through the board and a message, a send-back, caps, a deadlock, a budget kill, stuck and wall-time limits, stolen tokens and secrets, inbound and outbound A2A, and the tree on the phone. Ends with `VERDICT: PASS`. | several trees, at most $0.15 |
| `scripts/e2e-m2.sh` | The M2 acceptance run: the same task, skill and MCP server on every harness from the phone, through the gateway and the hub, plus isolation, denial and revocation checks. Ends with `VERDICT: PASS`. | one turn per harness, at most $0.02 |
| `scripts/e2e-m4.sh` | The M4 acceptance run: a second node in its own Docker container, placement and the offline queue, the container and dolt providers, a signed GitHub webhook, replication from local workerd to the `alethio-dev` Worker on Cloudflare (sync) and to Celld (async) with matching chain shas and table digests, the phone on the replica, a migration, a cross-node tree sharing code through the repo remote, a hand-off from the phone and a force-promote with park-and-resend, all under a deterministic writer. Ends with `VERDICT: PASS`. | a few turns per scenario, at most $0.10 |
| `scripts/e2e-m5.sh` | The M5 acceptance run: the `.deb` built from the tree, installed with apt and driven by `tauri-driver` as the user `alethio-e2e` under Xvfb; keys typed into the setup window and scanned for; the QR code decoded and a phone Chromium paired over the LAN; the desktop's own cookie refused on every write; a Claude Code session approved from the phone; one-word turns on Codex, Pi and `dsh`; a cold harness probe; killed sidecars; reset pairing; no process left after a quit or a crash. Ends with `VERDICT: PASS`. | a few turns, at most $0.03 |
| `scripts/e2e-m5.1.sh` | The M5.1 acceptance run: the same installed `.deb` with gnome-keyring on a private D-Bus session; the desktop's credential in the Secret Service and nowhere else; a phone paired, and a machine paired from the phone; a Claude Code conversation started in the desktop's window, approved on the phone, followed up, approved and ended from the desktop; one follow-up each on Codex, Pi and `dsh`; a same-user agent probe of every file, process, listener and the keyring that must obtain nothing; view-only and back; screen parity at phone and desktop widths; quit and crash; reset pairing; a secret scan. Prints `GAP` lines for the user to accept and ends with `VERDICT: PASS`. | a few turns, at most $0.03 |
| `scripts/e2e-remote.sh` | Two real machines: this host and a second node in its own container, enrolled with a pairing code. Work comes back to a parent on Pi, OpenCode, `dsh` and Codex (or the parent is told why not), the machine token's reach, and Remove machine clicked in the web page. A scripted model by default; `--live` uses DeepSeek. Linux only, not part of `test-all.sh`. Ends with a `VERDICT:` line; `docs/HANDOFF.md` lists what is known to fail. | none; `--live` a few turns |
| `scripts/ci-mac.sh` | Pushes `wip/m5` to run the `desktop` workflow (macOS DMGs and their smoke test), within the run and minute limits in `scripts/e2e/tools.json`; `--budget` prints what is used. | none |
| `scripts/secret-scan.sh <paths>` | Looks for provider keys, session tokens and given literals in files; `--cached` scans staged files. | none |

The acceptance scripts store the provider key the node uses as a node secret:
`DEEPSEEK_API_KEY` when it is set, and `e2e-m4.sh` reads `CLOUDFLARE_API_TOKEN`
and `CLOUDFLARE_ACCOUNT_ID` the same way. In a cloud session whose egress proxy
adds the real keys, leave them unset: the scripts then send a placeholder (`proxy-injected`, or
in `e2e-m2.sh` to `e2e-m4.sh` a random sentinel), which the proxy replaces.
`e2e-m2.sh` to `e2e-m4.sh` look for the key or sentinel in every log and
file.

The Linux-only scripts (`e2e-m1.sh` to `e2e-m5.1.sh` and `test-all.sh`'s
desktop suite) run on a Mac through `scripts/linux-box/run.sh`, which copies
the working tree into a privileged Ubuntu 24.04 container on a native x86_64
Docker engine and copies the results back to `.e2e-linux/`. Docker Desktop's
Rosetta emulation cannot run the desktop runs, so forward a Linux machine's
engine instead:

```sh
ssh -fN -L "$TMPDIR/box.sock:/var/run/docker.sock" <linux-host>
DOCKER_HOST="unix://$TMPDIR/box.sock" scripts/linux-box/run.sh -- scripts/e2e-m5.1.sh
```

The keys go in from `.env` at the repo root (git-ignored) or your shell; the
header of `run.sh` has the rest. Each run writes its logs, data and
screenshots to `.e2e/run-<timestamp>/`, `.e2e/m2-<timestamp>/` or
`.e2e/m3-<timestamp>/`, `.e2e/m4-<timestamp>/`, `.e2e/m5-<timestamp>/` or `.e2e/m51-<timestamp>/`, on a pass too. To run some scenarios only, pass `--only`
(`a,a2,r,s,b` for M1, `s,h,d` for M2, `s,t,d,a,p` for M3, `k,n,w,g,m,x,h,f,p` for M4, `i,f,k,p,v,s,h,c,r,q,w,z` for M5, `i,b,p,s,a,v,w,q,r,z` for M5.1; `--no-build` reuses the last `.deb`). `e2e-m4.sh` needs
Docker and the Cloudflare token through the proxy; it deploys `alethio-dev`,
wipes it at the end, redeploys it without the wipe window, and prints one
`TEMPORARY` line per resource it created. With `--skip-cf` it puts a second
local workerd (`l2`, on the Docker bridge, with its outbound closed as
Cloudflare's is towards local) where Cloudflare would be, prints each
Cloudflare leg as `INCONCLUSIVE quota` with the command that runs it later,
and exits 2 when everything that ran passed. `e2e-m2.sh` also takes `--harnesses`, uses port `E2E_M2_PORT`
(default 8805), and refuses a second concurrent run. To see the control plane
and node logs, pass `--log`. `e2e-m5.sh` (the view-only fallback with no
secret store) and `e2e-m5.1.sh` (the full desktop, with gnome-keyring on a
private D-Bus session) drive the installed `.deb` with `tauri-driver` under
Xvfb and both start with `scripts/e2e/desktop-preflight.sh`, which refuses a checkout
the e2e user `alethio-e2e` cannot reach (any clone under the mode-700
`/tmp/claude-0`: clone outside it), refuses when an apt package pinned in
`scripts/e2e/tools.json` is missing (`webkit2gtk-driver` provides
`/usr/bin/WebKitWebDriver`), and installs `tauri-driver` 2.1.0 into the
git-ignored tool root `.tools/` with `cargo install --locked`, checking the
crate's SHA-256 against `tools.json`. It also needs Xvfb.

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE). Third-party components keep
their own licenses; each release bundle lists them in `THIRD-PARTY-NOTICES.txt`.
Claude Code and the Claude Agent SDK are not part of this project or its
bundles.
