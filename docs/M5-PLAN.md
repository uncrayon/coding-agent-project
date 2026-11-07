# M5 plan: desktop app

Status: revision 2, after one critique (its rejected points are in
**Decisions** at the end), not built. It extends
[`ARCHITECTURE.md`](ARCHITECTURE.md) (§2, §3, §4, §5, §6.2, §10, §11, §12),
[`apps/desktop/README.md`](../apps/desktop/README.md) (its entry conditions
bind this milestone), and the M1 to M4 plans. Section numbers like §10 point
at the architecture doc; "M1 §3" points at the M1 plan; "M4 §1.12" at the M4
plan. Computer use (`docs/M6-PLAN.md`) is not touched.

**[P0]** marks a fact that only running something can settle. Each one names
its allowed outcomes in §5. The probe unit P0 writes its findings to
`docs/M5-P0.md` and never edits this plan. U0 applies an allowed outcome as
data. An outcome outside the allowed set stops the run, and this plan is
revised and reviewed again before U0. Rows with a designed fallback apply the
fallback as data and do not stop. P0 has a Linux half (this container) and a
macOS half (one GitHub Actions run, run 1 of the 8 the budget allows).

Facts observed while writing this plan (2026-11-06; read-only: registry
APIs, `apt-cache`, `git ls-remote`, `gh api`, `df`, the code; nothing
installed, built or pushed; each re-checked by P0):

| Fact | Observed |
|---|---|
| Disk | 14 GB free of 252 GB on `/`. `target/` is 7.5 GB, of which `target/bookworm` is M4's node 2 build. |
| System | Ubuntu 24.04.5, x86_64. `libwebkit2gtk-4.1-dev` and `webkit2gtk-driver` have candidate `2.52.6-0ubuntu0.24.04.1`, neither installed. `Xvfb` and `xvfb-run` installed. `claude` 2.1.318 at `/opt/node22/bin/claude`. rustup has only the `x86_64-unknown-linux-gnu` and two wasm targets. No `zig`, no `cargo-zigbuild`. Everything runs as uid 0. |
| Tauri pins (stable 2.x, at least 14 days old) | `tauri` 2.12.5 (2026-10-21), `tauri-build` 2.7.4 (2026-10-21), `tauri-cli` and `@tauri-apps/cli` 2.12.4 (2026-10-21), `@tauri-apps/api` 2.12.4 (2026-10-14), `tauri-driver` 2.1.0 (2026-09-26). 3.0.0 alphas exist and are out of scope. No Tauri plugin is needed (§1.5). |
| Other pins | `libproc` 0.14.11 (2025-10-01; 0.15.0 is two days old, too new), `qrcode` 0.14.1 (2024-07-05), `cargo-zigbuild` 0.24.0 (2026-10-21), `ziglang` 0.17.0 on PyPI (2026-10-08), `jsqr` and `pngjs` for the e2e (versions chosen in U0 by the same age rule). Node.js v22.23.4 (2026-10-20): SHA-256 `c9e1dbc7…ec2b66428` darwin-arm64.tar.gz, `efcc2b0d…98795b819` darwin-x64.tar.gz, `1805bcd3…6337e9ce` linux-x64.tar.xz (full values go in `apps/desktop/bundle.json` in U0). |
| Claude Code inside the harness tree | `@agentclientprotocol/claude-agent-acp` 0.100.0 depends on `@anthropic-ai/claude-agent-sdk` 0.3.316, whose platform packages (`-linux-x64`, `-linux-x64-musl`, and in the lockfile `-darwin-arm64`, `-darwin-x64`) each carry a `claude` binary (314 MB on linux-x64). That binary is the Claude Code CLI and must not ship. The node already sets `CLAUDE_CODE_EXECUTABLE` to its `claude_bin` (`launch.rs` line 176). |
| Codex per arch | `@openai/codex` 0.165.0 resolves a platform package per `os`/`cpu` (426 MB on linux-x64). `pnpm-lock.yaml` already lists `0.165.0-darwin-arm64` and `-darwin-x64`, and `@cloudflare/workerd-darwin-arm64` and `-darwin-64` at 1.20261104.1, so a macOS runner installs from the existing lockfile. |
| Node, Linux-only code | `process.rs`: `PR_SET_PDEATHSIG` in `pre_exec`, start times and group members from `/proc/<pid>/stat`. `peer.rs`: `/proc/net/tcp{,6}`, `/proc/<pid>/fd`, `/proc/<pid>/ns/pid`. `main.rs` line 178: `features` is `None` off Linux. `local_http.rs` refuses any token whose peer is not its session, so on macOS today every harness call is refused (closed, and unusable). |
| Harness probe | `launch.rs` `harness_infos`: one round at `serve` start, all harnesses through `join_all`, a 10 s `initialize` timeout, result final until restart. Probe homes go under `std::env::temp_dir()`. |
| Control plane auth | Every client route in `index.ts` is `auth: "device"`; `authenticate` returns an id only; `devices.kind` is `node` or `device`; a bootstrap code of a kind dies for good at that kind's first claim (`bootstrap_dead_<kind>`). Codes are `<4-digit id>-<12-digit secret>`, PBKDF2-SHA256 100 000, minted by `apps/control-plane/dev/codes.ts`. The session stream accepts no client messages. |
| PWA | `.card pre` is cut at `max-height: 9.5em; overflow: hidden` with no way to see the rest. `viewport-fit=cover` is set; `env(safe-area-inset-*)` is applied on some bars and not others. No command-return hint exists in `apps/web` or on any screen the desktop shows (grep for `⌘`, `↩`, `metaKey`, `ctrlKey`, `Enter` and `Return` finds only `NewTask.tsx`'s status line, a phone-only screen). The product name is a literal in `public/index.html` and `public/manifest.webmanifest`. |
| Gateway providers | `gateway-profile.json` has `deepseek` and `openrouter` (model `openrouter/deepseek-v4.1-flash`, `price_id: null`). |
| workerd environment | `dev-local.ts` local mode (line 179) passes only `ALETHIO_ORIGINS` and `ALETHIO_BOOTSTRAP_CODES`; the seal key and replication secret are added only by `--seal-key-stdin`, `--repl-secret-stdin` or a deployment. Login links and the stateless cookie need both `sealKey` and `cp` (`index.ts` lines 139, 155, 436), so they are off without them. `workerd.capnp` reads 14 `ALETHIO_*` bindings `fromEnvironment`, `ALETHIO_WIPE_UNTIL` among them. |
| Entry points | `route()` in `index.ts` handles `/repl/*` and `/admin/wipe` (replication secret) and `/a2a/*` (A2A bearer tokens) before the table, and static assets after it. The stream, `/api/login`, `/api/pair/claim`, `/node/connect` and the git smart-HTTP routes (`git/routes.ts`, auth `node`) are table entries. |
| Claim limits | M3 dropped `claim_attempts` (`user-do.ts` line 58). Claims queue in `Gate` per source, where a source is the listener plus the socket peer address from workerd's `cf.clientIp` (`pairing.ts` `sourceOf`), so LAN peers do not share a bucket. |
| Bootstrap TTL | `ALETHIO_BOOTSTRAP_TTL_MS`, default one hour, counted from the first time `UserDO` sees the hash (`seeBootstrap`), as M1 §3.5 says. `ALETHIO_CODE_TTL_MS` (10 minutes) is for codes a device mints. |
| Claude Agent SDK licence | `@anthropic-ai/claude-agent-sdk` 0.3.316's `LICENSE.md` reads "© Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements outlined here: https://code.claude.com/docs/en/legal-and-compliance.", the same terms as the CLI. Its JS (`sdk.mjs`, `core-*.mjs`, `extractFromBunfs.js`) sits in the claude-code harness tree next to the platform binaries. |
| GitHub | `uncrayon/coding-agent-project` is private. `gh api repos/uncrayon/coding-agent-project/actions/runs` answers `{"total_count":0}`, `…/actions/workflows` answers 0 and `gh run list -R …` answers (no runs), all through the proxy (re-checked for revision 2). The per-run `…/actions/runs/<id>/timing` endpoint, which reports billable macOS milliseconds, is checked by P0 row M1. `gh api …/actions/permissions` is refused by the session proxy ("Access to this GitHub Actions path is not permitted"), and `gh api repos/actions/checkout/releases` is refused (other repositories are not enabled). `git ls-remote` reaches public action repositories: `actions/checkout` v7.0.1 `3d3c42e5…`, `actions/cache` v6.1.0 `55cc8345…`, `actions/upload-artifact` v7.0.2 `cf430e03…`, `actions/setup-node` v7.1.0 `949feb24…`, `pnpm/action-setup` v6.1.1 `9bbca1e9…`; their commit dates are not yet known, so U0 picks the newest tag whose commit is at least 14 days old. There is no `.github/` directory. Remote branches: `main`, `wip/m4`, `wip/m5-plan`, `docs/architecture-v0.2`. |

## Goal

The user installs one app on their Mac (or a Linux desktop) and has the
whole local stack: control plane, execution node and harnesses, with the
phone as the remote that approves.

1. **Shell.** A Tauri 2 app in `apps/desktop` bundles a pinned workerd, the
   `alethio-node` release binary, a Node.js runtime and the harness adapters
   (the Claude ACP adapter without the Claude Code CLI, `codex-acp` with the
   Codex binary for the build's arch, `pi` with `pi-acp`, `dsh`). On launch
   it starts workerd and the node as supervised sidecars (restart on crash
   with backoff, clean shutdown on quit, no orphan process after a quit or a
   crash of the shell), enrolls the node on first launch with no typing,
   keeps everything under the OS app-data directory, shows the PWA in its
   main window, and, once the person clicks **Pair a phone**, opens the LAN
   socket and shows the phone pairing code and a QR code for the LAN URL in
   its setup window. LAN listening is off until then (M1 §3.8's opt-in).
2. **First run.** The setup window stores a model provider key (DeepSeek or
   OpenRouter) into the node through `alethio-node secrets set --stdin`, the
   existing path. The key never reaches the PWA, webview storage, a log, an
   environment variable or a command line.
3. **Claude Code.** The bundle contains neither the Claude Code CLI nor the
   Claude Agent SDK, which carries the same Anthropic terms (§3). The shell
   finds the user's `claude`; when there is one, it fetches the pinned SDK
   tarball from the npm registry once, checks its integrity hash, and
   assembles the `claude-code` harness under app-data. When there is none, the
   setup window says that Claude Code is unavailable and how to install it,
   and the node reports `claude-code` as `not_installed`. A `claude` outside
   the supported version range is `broken` with the reason. The other
   harnesses are bundled.
4. **View-only desktop.** The desktop's device credential has scope `view`,
   enforced by the control plane's route table, not by hidden buttons. It
   reads sessions, events, trees and machines, and nothing else. workerd's
   environment holds no signing material, so reading it gives an agent no way
   to mint a credential (§1.2). Approvals,
   session creation and pairing stay on a paired phone (§3 records why the
   desktop does not even start sessions).
5. **macOS node.** The node builds and runs on macOS arm64 and x86_64. Parent
   death is handled by a guard process, process groups and start times come
   from `libproc`, and peer binding finds the socket's holder with `libproc`
   in the session's own process group. If the peer self-test fails, the node
   refuses every session token and says why (closed, never open).
6. **Builds.** A `.deb` built and tested for real in this container under
   Xvfb, and per-arch DMGs built by `.github/workflows/desktop.yml` on macOS
   runners, ad-hoc signed, uploaded as run artifacts, with a smoke test on the
   runner that launches the built app and proves the control plane healthy,
   the node enrolled and connected, and the bundled harnesses answering ACP
   `initialize`.
7. **Carry-overs.** (a) The harness probe retries with backoff and reports
   each state change to the control plane, so a cold start never leaves a
   harness broken until a restart, while a warm start is ready at `hello` as
   today. (b) The design follow-ups on screens the desktop shows (§4).

M5 is done when `scripts/e2e-m5.sh` prints `VERDICT: PASS` on two consecutive
runs (§6 retry policy); the `desktop` workflow run on the commit to be pushed
is green on both arches with both DMGs uploaded; `scripts/e2e-m3.sh`,
`scripts/e2e-m2.sh` and `scripts/e2e-m1.sh` each print `VERDICT: PASS` once
and `scripts/e2e-m4.sh --skip-cf` ends as accepted in M4 (Cloudflare legs
`INCONCLUSIVE quota`, everything else PASS); and `scripts/test-all.sh` prints
`ALL GREEN`. Then the M5 paths are pushed to `main` (U7). At most 8 macOS
runs are triggered in the whole milestone, P0's included.

The acceptance run proves, with the installed `.deb`, real workerd, real
harness processes on `deepseek-flash`, the Claude Agent SDK fetched from
the npm registry at first use, a real OpenRouter key stored and
scanned for (no OpenRouter model turn), WebKitGTK under
Xvfb driven by `tauri-driver`, and a phone-sized Chromium on the LAN address:
the app starts its sidecars from its own bundle and enrolls the node; a key
typed into the setup window reaches the node and is found nowhere else; the
QR code decodes to the LAN URL and pairs the phone; the desktop's own cookie,
read from disk the way an agent could, is refused on every route that is not
a read; a Claude Code session started from the phone waits for the phone's
approval while the desktop shows it read-only; Codex, Pi and `dsh` each finish
a one-word turn; a harness whose first probe fails becomes ready without a
restart; killed sidecars come back; and neither a quit nor a crash of the
shell leaves a process behind.

Out of scope for M5:

- Desktop approvals, session creation, kill or cancel. They wait for harness
  isolation (`apps/desktop/README.md` entry condition 1).
- Apple Developer ID signing, notarization, auto-update, a universal binary
  (per-arch DMGs instead, because the Codex binary is per arch, §8).
- Windows. OS-specific code in the node and the shell stays behind `sys`
  modules (§1.7, §1.5), and the shell uses only portable std APIs for its
  lock and paths, so a Windows module can be added later. The node itself
  does not compile for Windows today (it uses `nix` and Unix `CommandExt`
  since M1); M5 claims no more than that (Decisions).

- Model calls on the macOS runner (no keys in CI). The macOS smoke stops at
  ACP `initialize`.
- Agent-tree acceptance on macOS. Trees there are covered by the node's test
  suite on the runner and gated by the peer self-test (§1.7).
- A tray icon, a second window for the PWA, deep links, a Tailscale setup.
- Any computer-use work (M6).

## What M5 reuses

| From | Reused as |
|---|---|
| M1 §3 | The threat model (agent as the node's OS user, reads without approval), bootstrap codes whose hashes only reach workerd, the `SameSite=Strict` `HttpOnly` cookie, `Origin` checks, `--listen` for a LAN socket. |
| M2 | `alethio-node secrets set <name> --stdin`, the bundled gateway profile, harness packages under `apps/node/harness/<id>/` with exact pins, `CLAUDE_CODE_EXECUTABLE`. |
| M3 | Peer binding by process group, the exact-value redactor, `secrets::watch` (a key set while `serve` runs is redacted within 2 s), the pairing hash gate. |
| M4 | `pnpm --filter <harness> deploy --legacy --prod` for self-contained harness trees (M4 P0 row 9), the `#pair=<code>.<ticket>` pairing link, `welcome` fields gated by a hello feature, `scripts/check-disk.mjs`, `scripts/check-pins.mjs`, `scripts/e2e/lib.mjs` (`sqlite`, `lanAddress`, `groupMembers`), e2e-m1 to m4 as regressions. |
| Control plane | `workerd.capnp` unchanged: the shell passes `-s http=…`, `-s lan=…`, `-d do-disk=…` and the bindings by environment, as `dev/workerd.ts` does. `dev/codes.ts` stays the one code generator (§1.3). |

## 1. Data shapes

These come first; every later unit codes against them. Wire, API and
shell-to-page shapes go in `packages/protocol/rust` (the source of truth), are
generated into `packages/protocol/ts/src/generated/` by
`scripts/protocol-gen.sh`, get a hand-written parser in `parse.ts` where a
TypeScript reader takes them from outside its own process (API replies), with
valid and invalid fixtures, and `scripts/protocol-check.sh` fails on drift and
on any disagreement between the Rust and TypeScript parsers, as in M1 to M4.
Control-plane-local shapes are TypeScript only, node-local and shell-local
shapes Rust only, and each is marked. `PROTOCOL_VERSION` stays 1: every
node-facing addition is an optional field or a frame sent only after a
`welcome` field that names it.

### 1.1 New identifiers and enums

```rust
// api.rs
pub enum PairKind { Device, Node, Viewer }   // + Viewer: "viewer". A viewer is a device whose scope is view.
pub enum DeviceScope { Full, View }          // "full" | "view"; derived from the credential's kind, never chosen by a client
pub enum PhoneState { Unpaired, Paired, Locked }   // "unpaired" | "paired" | "locked": the device bootstrap is dead and no phone is live

// desktop.rs (new)
pub enum SidecarName { Workerd, Node }       // "workerd" | "node"
pub enum LinkState { Connecting, Connected, Closed }
```

`ProviderId`, `HarnessId`, `NodeId`, `DeviceId` and `HarnessInfo` are reused.
A viewer's id is an ordinary `DeviceId` (`device:<ulid>`); its kind lives in
the `devices` row.

The product's display name and identifier live in one file, `product.json`
at the repo root:

```json
{ "name": "Alethio", "identifier": "dev.alethio.desktop" }
```

The PWA build substitutes `%PRODUCT_NAME%` in `index.html` and the manifest,
the desktop build merges both values into the Tauri config (§1.5), and the
setup window reads the name from `DesktopStatus.product`. One `rg` line in
`test-all.sh` fails on the literal display name anywhere in
`apps/web/{src,public}`, `apps/desktop/{ui,src-tauri/src}` and
`apps/desktop/src-tauri/tauri.conf.json` (no script of its own). Agent-facing
strings (the coordination digest in `render.ts`) are not UI and are not
checked. Changing `identifier` moves the app-data directory; the README says
so.

### 1.2 Device scope and the route table (control plane, TypeScript only)

The route table gains a scope per device route, and it becomes the only
dispatch: `route()` keeps no branch of its own except the static-asset
fallback for a `GET` outside `/api/`, `/node/`, `/git/`, `/repl/` and
`/a2a/`. The `/repl/*`, `/admin/wipe` and `/a2a/*` branches move into the
table with auth `self` (the handler checks its own secret or bearer token,
which no device cookie can satisfy). The tuple type makes the column
mandatory, so a new route cannot be added without choosing one:

```ts
type Auth = "none" | "node" | "self" | { device: DeviceScope };
type Route = [method: string, path: RegExp, auth: Auth, writes: boolean, run: (c: Ctx) => Promise<Response>];
const VIEW = { device: "view" } as const;   // reads that return no secret: GET and the stream
const FULL = { device: "full" } as const;   // everything else
interface Ctx { req: Request; env: Env; url: URL; params: string[]; who: string; scope: DeviceScope | null }
export const ROUTES: Route[];               // every entry point; the tests walk it
```

Rule: a credential of scope `view` may call a route only when the route's
scope is `view`; otherwise the answer is `403 {"error":"view_only"}`, decided
in `route()` before `run`, after authentication. `VIEW` routes, before the
sentinel scan of C1 (a route that leaks a sentinel moves to `FULL`):
`GET /api/me`, `/api/nodes`, `/api/sessions`, `/api/sessions/:id/events`,
`…/events/by-eid/:eid`, `…/stream`, `/api/trees/:id`, `/api/trees/:id/board`,
`/api/registry`, `/api/registry/versions/:v`, `/api/work-items`,
`GET /api/repos` and the repo refs reads. `GET /api/replication` and
`/api/replication/objects` are `FULL`: they describe peer deployments, and the
desktop never replicates. Every other device route is `FULL`, including
`POST /api/me/links`, `/api/pair/codes`, approvals, cancel, kill, sessions
create, registry writes, A2A tokens, sources, replication actions and repo
writes. `authenticate` returns `{ id, scope }`; the stateless login cookie
(M4 §1.11) looks the scope up from the `devices` row.

**workerd's environment is a closed list.** An agent running as the same
user reads `/proc/<workerd pid>/environ` (on macOS, `ps -E` or
`KERN_PROCARGS2`) without an approval, so nothing in it may sign or mint. The
shell starts workerd with `env_clear()` and exactly these variables:
`ALETHIO_ORIGINS`, `ALETHIO_BOOTSTRAP_CODES` (salted PBKDF2 hashes, never a
code), `ALETHIO_PAIRING_EPOCH` (§1.3), `PATH`, `HOME`, `LANG`, `TMPDIR`. No
`ALETHIO_SEAL_KEY`, `ALETHIO_REPL_SECRET`, `ALETHIO_CP_*`,
`ALETHIO_WIPE_UNTIL` or proxy variable (workerd makes no outbound call in the
desktop). Without a seal key and a deployment, login links, the stateless
cookie and source secrets are off: `POST /api/me/links` answers 404,
`/api/login` 400, and a dotted cookie authenticates nobody (the code paths of
`index.ts` lines 139, 155 and 436, unchanged). The node's environment is also
closed: `PATH`, `HOME`, `LANG`, `TMPDIR`, and `HTTPS_PROXY`, `HTTP_PROXY`,
`NO_PROXY`, `SSL_CERT_FILE` when the shell has them. The lists live in
`stack.rs` as two `const` arrays; D1's unit test and scenario F compare them
with the real `/proc/<pid>/environ` and `cmdline`.

`devices.kind` and `pairing_codes.kind` gain `viewer` (a migration step that
rebuilds the `CHECK`; `schema_version` advances by one; M4 rows keep their
kind). `scope = kind === "viewer" ? "view" : "full"` in one function,
`scopeOf(kind)`.

### 1.3 Pairing for the desktop (control plane, TypeScript only)

The per-kind bootstrap rule is one typed record instead of branches in
`bootstrapAlive` and `enroll`:

```ts
// pairing.ts
export const DIES_AT_FIRST_CLAIM: Record<PairKind, boolean> = { node: true, device: true, viewer: false };
```

The rule, written once: **every bootstrap code is single-use and expires one
hour after `UserDO` first sees its hash (`ALETHIO_BOOTSTRAP_TTL_MS`, M1 §3.5,
unchanged). For `node` and `device`, the first claim of the kind also kills
every later bootstrap code of that kind (M1 rule, unchanged); for `viewer`
neither that nor M1's "no live credential of the kind" condition applies, so
the shell's fresh viewer code on a later launch still works.** A viewer claim revokes nothing (cut: viewer rows grow only when the
webview loses its cookie, and a pairing reset revokes them all). Whoever can
set workerd's environment can mint a viewer, and a viewer gives nothing a
reader of the app-data directory lacks (§3). A paired phone may mint `viewer`
codes like the other kinds (`POST /api/pair/codes {kind: "viewer"}`), for a
second desktop.

**Pairing epoch (lost phone, or locked pairing).** `UserDO` stores
`pairing_epoch` (0 for an M4 database). When workerd's
`ALETHIO_PAIRING_EPOCH` is greater than the stored value, the next `UserDO`
call, in one transaction, revokes every `device` and `viewer` row, clears
`bootstrap_dead_device`, and stores the new epoch; sessions, nodes, trees and
events are kept. A smaller or equal value does nothing. The shell is the
only writer of the epoch (`desktop.json`); it raises it only from the setup
window's **Reset pairing**, after an in-page confirmation step ("Revoke
every phone and the desktop view, keep sessions?"; no dialog plugin, and
WebDriver can drive it). No device revocation route exists today, so the
lost-phone case shows `Paired` and is handled from there; `locked` arises
only from storage edits or a future revocation path, and is defined so the
setup window never shows a code that cannot work. An agent
that wants the same effect must write `desktop.json` or restart workerd with
its own environment, which is an approved write or exec (§3), and it gets a
denial of service, not a credential: the new phone code exists only in the
setup window.

`dev/codes.ts` gains the `viewer` kind and a CLI entry, `codes.mjs`, built
into the bundle. The shell runs it with the bundled Node and reads codes from
its stdout pipe: `node codes.mjs node device viewer` prints one JSON line
`{"codes":[{"kind":"node","code":"…","entry":"…"},…]}`. The code generator
stays one implementation, and the shell needs no PBKDF2 of its own.

```rust
// api.rs
pub struct PairStateResponse { pub phone: PhoneState, pub code_expires_at: Option<String /* RFC 3339 */> }   // GET /api/pair/state
pub struct MeResponse { pub device: DeviceId, pub name: String, pub scope: DeviceScope }   // + scope
pub enum ApiError { …, ViewOnly }                              // + "view_only", status 403
```

`GET /api/pair/state` has auth `none` and answers only on the loopback
listener (`x-alethio-listener: loopback`, injected by workerd per socket, so
a LAN client cannot forge it); on the LAN socket it is 404. It tells the
shell whether to show a phone code: `unpaired` (no unrevoked `device`, the
device bootstrap alive), `paired`, or `locked` (no unrevoked `device`, the
device bootstrap dead). `code_expires_at` is the `expires_at` of the newest
live bootstrap `device` row (the call runs `seeBootstrap` first, so the hour
starts no later than the shell's first poll). A pairing code is never
readable through any route.

**New code restarts workerd.** Bootstrap hashes live only in workerd's
environment, so **Pair a phone** and **New code** each restart workerd with
a fresh `device` entry (and the LAN socket, §1.5). The restart takes about a
second (measured by D1's smoke), happens only while no phone is paired, so
no phone stream exists to drop, and the node reconnects through its existing
backoff; the main window's stream reconnects as after any workerd restart.

The PWA reads two new fragments (never sent to a server, removed from the
address bar and history at once, as M4 does):

| Fragment | Effect |
|---|---|
| `#view=<code>` | If `GET /api/me` answers 401, claim `{kind: "viewer", name: "Desktop"}` at once, with no tap. If it answers 200, ignore the code (it expires unused within the hour). |

| `#pair=<code>` | The Pair screen opens with the code filled in; the person taps Pair. M4's `#pair=<code>.<ticket>` is unchanged. |

### 1.4 Harness probe and capability updates

Node-local state machine (Rust only, `apps/node/src/probe.rs`), one per
harness:

```rust
pub enum Probe {
    NotInstalled { detail: String },                       // final until restart: nothing to retry
    Running { attempt: u32 },
    Ready,                                                 // final while serve runs
    Failed { attempt: u32, error: ProbeError, retry_at: Instant },
    GaveUp { attempts: u32, error: ProbeError },           // final until restart
}
pub enum ProbeError { Timeout(Duration), Exited(String), Spawn(String), Protocol(String), Unsupported(String) }
pub struct ProbeSchedule { pub timeouts: Vec<Duration>, pub backoff: Vec<Duration>, pub max_attempts: u32, pub hello_hold: Duration }
// default: timeouts [30 s, 30 s, 60 s…]; backoff [2 s, 5 s, 15 s, 60 s, 300 s, 300 s, 300 s];
// max_attempts 8 (about 17 minutes of retries); hello_hold 15 s
// `serve --probe-timeouts <ms,ms,…>` replaces `timeouts` (tests and scenario H's stand-in mode)
```

Transitions: `Running` to `Ready` on success; to `Failed` with `retry_at =
now + backoff[attempt]` on any error while `attempt < max_attempts`, else to
`GaveUp`; `Failed` to `Running { attempt + 1 }` at `retry_at`. Harnesses still
probe concurrently. A permanently broken harness is spawned at most 8 times
per `serve`, never on a loop; `GaveUp` reports `broken` with
`probe.next_at` null and the detail "gave up after 8 attempts: <error>;
quit and reopen <name> to retry".

Success means `initialize` for every harness, and for `claude-code` also
`session/new` in a throwaway probe session, if P0 row 6 shows that it starts
the user's `claude` (otherwise the version check alone, and the README says
`ready` means "the CLI is in the supported range"), plus a version check:
`claude --version` must fall in `[floor, ceiling)` read from `bundle.json`
(`claude_cli.floor` is the CLI version the pinned SDK names in its
`manifest.json`, `ceiling` the next major). Outside the range the error is
`Unsupported("Claude Code <v> is not supported by this build (needs >=
<floor>, < <ceiling>)")`, final like `GaveUp`, because a retry cannot change
the installed CLI. A `session/new` failure is an ordinary error and retries
on the schedule, with the adapter's message as `last_error`.


Root cause of carry-over (a): one timed-out sample on a cold page cache was
final. The fix makes no sample final, starts with a 30 s timeout (P0 row 9
measures the cold time when the cache can be dropped), and reports every
transition.

**Warm start stays as fast as today.** `serve` holds `hello` until every
harness has left its first `Running` or `hello_hold` (15 s) has passed,
whichever is first. Warm probes take about 1 s (carry-over measurement), so a
warm start sends `hello` with every working harness `ready`, as today.
Harnesses still running at 15 s go in the hello as `broken` with
`probe.attempt` 0 and `next_at` null (shown as "starting").

**Probe homes.** Each attempt gets a fresh `<data>/tmp/probe-<harness>-<attempt>`,
removed after the probe's process group is killed; `serve` removes every
`<data>/tmp/probe-*` at start. Sessions use their own session homes (M2), never
a `probe-*` directory, so a probe cannot race a session's files.

Wire additions (protocol):

```rust
// event.rs, HarnessInfo gains one optional field
#[serde(default, skip_serializing_if = "Option::is_none")]
pub probe: Option<HarnessProbe>,
pub struct HarnessProbe { pub attempt: u32, pub next_at: Option<String /* RFC 3339 */>, pub last_error: Option<String> }
// state stays "ready" | "not_installed" | "broken"; a broken harness with `probe.next_at` set is retrying

// frames.rs
NodeToCp::Capabilities { capabilities: NodeCapabilities }      // the whole capability set, replacing the hello's
CpToNode::Welcome { …, #[serde(default)] capability_updates: Option<bool> }   // sent to a node whose hello names feature `capabilities`
```

`serve` sends `hello` after the hold above with each harness's current
state, and sends `capabilities` after every later transition when the
welcome carried `capability_updates: true`. On a control plane whose welcome
lacks the field (an M4 control plane), the node closes its link after a
transition, debounced 2 s, and reconnects through its usual backoff, so the
new hello carries the new state; it logs `serve: reconnecting to report
harness state: control plane does not accept capabilities`. At most one such
reconnect per transition, and transitions are bounded by `max_attempts`, so
this cannot loop. `NodeDO` handles `capabilities` through the

same function that stores a hello's capabilities, so placement and the
`nodes` projection see one code path. The PWA maps a harness to a view
union:

```ts
type HarnessView = "ready" | "starting" | "retrying" | "broken" | "not_installed";
// starting: broken and probe.attempt === 0; retrying: broken and probe.next_at set; broken: neither
```

### 1.5 Desktop shell

Shared with the setup page (protocol, `desktop.rs`, exported to TypeScript;
the page reads them from its own shell over IPC, so no `parse.ts` entry):

```rust
pub struct ProductInfo { pub name: String, pub identifier: String, pub version: String }
pub struct DesktopStatus {
    pub product: ProductInfo,
    pub sidecars: Vec<SidecarView>,
    pub node: NodeLinkView,
    pub harnesses: Vec<HarnessInfo>,         // from the node's STATUS lines (§1.6)
    pub claude: ClaudeCli,
    pub phone: PhonePairing,                 // the only shape that carries a phone code
    pub keys: Vec<ProviderKeyView>,
    pub lan: LanView,
    pub data_dir: String,
}
pub struct SidecarView { pub name: SidecarName, pub state: SidecarState, pub pid: Option<u32>, pub restarts: u32, pub last_exit: Option<ExitInfo> }
pub enum SidecarState { Starting, Healthy, Backoff { attempt: u32, retry_at: String }, Stopping, Stopped, Failed { reason: String } }
pub struct ExitInfo { pub code: Option<i32>, pub signal: Option<i32>, pub at: String }
pub struct NodeLinkView { pub state: LinkState, pub node: Option<NodeId> }
pub enum ClaudeCli {
    Found { path: String, version: String, sdk: SdkState },
    Unsupported { path: String, version: String, floor: String, ceiling: String },
    Missing { searched: Vec<String>, install: String },
}
pub enum SdkState { Fetching, Ready, Failed { reason: String } }   // the Claude Agent SDK tarball under app-data (§1.8)
pub enum PhonePairing {
    NotStarted,                                           // LAN closed, no device code exists: the "Pair a phone" button
    Pairing { code: String, url: String, qr_svg: String, expires_at: String },
    NoNetwork { reason: String },                         // pairing asked for, but no LAN address: no code is minted
    Expired,                                              // the code's hour is over: "New code"
    Paired,
    Locked,                                               // device bootstrap dead, no live phone: "Reset pairing" (§1.3)
}
pub struct ProviderKeyView { pub provider: ProviderId, pub set: bool }   // never a value
pub struct LanView { pub enabled: bool, pub address: Option<String>, pub host: Option<String>, pub url: Option<String> }
// host: on macOS "<LocalHostName>.local" when `scutil --get LocalHostName` answers, else the address
pub struct SetProviderKeyRequest { pub provider: ProviderId, pub key: String }   // Debug prints "<redacted>"
pub enum SetProviderKeyReply { Saved { provider: ProviderId }, Rejected { reason: String } }

// <app-data>/run/state.json, written by the shell for the smoke test and for support. Its phone
// field is PhoneState: a pairing code cannot be put in this file because the type has no field for it.
pub struct RunState { pub pid: u32, pub port: u16, pub lan: LanView, pub sidecars: Vec<SidecarView>,
                      pub node: NodeLinkView, pub harnesses: Vec<HarnessInfo>, pub phone: PhoneState, pub claude: ClaudeCli }
```

Shell-local (Rust only, `apps/desktop/src-tauri/src/`):

```rust
// sidecar.rs: one pure transition function per sidecar, tested exhaustively; the runner only performs Actions.
pub enum Event { Spawned(u32), Healthy, HealthFailed, Exited(ExitInfo), Tick(Instant), Quit }
pub enum Action { Spawn, Kill(Signal), KillGroup, ScheduleTick(Instant), Publish }
pub fn step(s: &SidecarState, attempts: &mut Attempts, e: Event, policy: &RestartPolicy) -> (SidecarState, Vec<Action>);
pub struct RestartPolicy {
    pub backoff: [Duration; 7],      // 250 ms, 500 ms, 1 s, 2 s, 5 s, 10 s, 30 s (last repeats)
    pub healthy_reset: Duration,     // 60 s healthy resets the attempt count
    pub give_up: (u32, Duration),    // 10 crashes within 120 s: Failed, with a Retry button
    pub health_misses: u32,          // workerd: 3 failed /healthz (2 s apart) count as a crash: SIGKILL, then the exit path
    pub stop_grace: Duration,        // node 5 s, workerd 2 s, then SIGKILL of the group
}
pub struct SidecarSpec { pub name: SidecarName, pub program: PathBuf, pub args: Vec<OsString>, pub env: Vec<(String, String)>, pub log: PathBuf }

// app.rs: boot is a list of idempotent steps, re-entered from the top after any failure.
pub enum BootStep { Dirs, Lock, Config, Repo, Codes, Workerd, Enroll, Node, Windows }
pub enum AppPhase { Booting(BootStep), Running, Quitting, Quit }

// dirs.rs: everything the app writes lives here.
pub struct AppDirs { pub root: PathBuf /* app_data_dir */, pub cp: PathBuf, pub node: PathBuf, pub work: PathBuf,
                     pub logs: PathBuf, pub run: PathBuf, pub tmp: PathBuf, pub webview: PathBuf }

// config.rs: <app-data>/desktop.json, the shell its only writer.
pub struct DesktopConfig {
    pub port: u16,            // chosen free at first launch, then kept
    pub lan: bool,            // default false; set true by "Pair a phone", false by the LAN switch
    pub pairing_epoch: u32,   // default 0; raised only by "Reset pairing" (§1.3)
}
```

Boot steps, each safe to rerun: `Dirs` creates `AppDirs` (mode 0700).
`Lock` takes `run/lock` with `std::fs::File::try_lock` (portable, stable
since Rust 1.89); a second instance exits with status 3 and a log line (no
dialog plugin is used). `Config` reads or

creates `desktop.json`. `Repo` creates `work/repos/scratch` with one commit if
absent. `Codes` runs `codes.mjs` for `viewer` always and `node` while
`alethio-node identity` says `NOT_ENROLLED`; a `device` code is minted only
by **Pair a phone** or **New code**, never at boot. `Workerd` starts the
sidecar with the closed environment of §1.2: `ALETHIO_BOOTSTRAP_CODES`
holding the entries (hashes only), `ALETHIO_ORIGINS` holding the loopback
origin and, when `lan` is on, the LAN origins (address and `.local` host),
`ALETHIO_PAIRING_EPOCH`. `Enroll` pipes the node code to `alethio-node
enroll --code-stdin` when needed. `Node` starts `serve`. `Windows` opens the
main window at `http://127.0.0.1:<port>/#view=<code>` and, on first launch or
while no key is set or no phone is paired, the setup window.

**Pairing flow.** `NotStarted` → the person clicks **Pair a phone** →
the shell sets `lan = true`, finds the LAN address (none: `NoNetwork`, no
code minted, re-detection below retries), mints a `device` code, restarts
workerd with the LAN socket and the new hash, and shows `Pairing`. The
shell polls `GET /api/pair/state` every 2 s while the setup window is open:
`paired` gives `Paired` and drops the code from memory; `code_expires_at`
past gives `Expired`; `locked` gives `Locked`. **New code** repeats the
mint and restart. **Reset pairing** (from `Locked`, or from `Paired` for a
lost phone, behind the in-page confirmation) raises `pairing_epoch`, mints a
`device` code and restarts workerd, which revokes every phone and viewer
(§1.3); the shell mints a fresh viewer code with the same restart and
navigates `main` to `/#view=<code>`, whose `/api/me` is now 401, so it
claims a new viewer at once.


**LAN address changes.** The shell re-detects the LAN address every 15 s
while `lan` is on (this also covers wake from sleep and Wi-Fi turned on after
boot). On a change it restarts workerd with `-s lan=<new address>:<port>` and
the new origins; the node and every stream reconnect through their existing
backoff. On macOS the QR code and URL use `<LocalHostName>.local`, so the
phone's origin, and therefore its cookie, survive an address change; on
Linux, and for a phone that cannot resolve `.local` (the URL as text also
shows the address form), an address change means the phone's cookie no
longer matches the origin, and the README says to use **Reset pairing**.
No address: `LanView.address` is `None`, workerd keeps only the loopback
socket, and the setup window says the phone cannot reach this computer.

**Sidecar threads.** Sidecars are spawned and reaped only from one dedicated
`std::thread` the shell starts at boot and never ends (`stack.rs`
`SupervisorThread`); Tauri command handlers and tokio tasks send it requests
over a channel. The guard does not use `PR_SET_PDEATHSIG` (below), so the
spawning thread's lifetime no longer matters, and D1 tests that a sidecar
survives the exit of the thread that asked for it.

Windows and IPC. Two windows: `main` (the PWA from the local control plane)
and `setup` (the shell's own page, bundled, `tauri://` origin). In Tauri 2,
commands registered with `invoke_handler` are callable from every window
unless the build declares them in an app manifest, so `build.rs` calls
`tauri_build::try_build(Attributes::new().app_manifest(AppManifest::new().commands(&[…])))`
with the six commands, which generates one `allow-<command>` permission per
command, and only `capabilities/setup.json` (windows `["setup"]`, local
origin only, no `remote` section) grants them: `desktop_status`,
`set_provider_key`, `pair_phone` (Pair a phone and New code), `reset_pairing`,
`set_lan`, `open_main`. `main` has no capability, so the PWA origin cannot
call the shell. Defense in depth: every command takes the calling
`tauri::WebviewWindow` and refuses unless its label is `setup` and its URL's
origin is the bundled one (`tauri://localhost`, or `http://tauri.localhost`
where Tauri uses it), through one `ipc::guard(&window)?` call at the top of
each handler; a unit test with `tauri::test::mock_builder` invokes each
command from a mock `main` window at `http://127.0.0.1:<port>` and from a
`setup` window navigated off the bundle, and expects the refusal. The setup
page reads status by polling `desktop_status` once a second while visible (no
event channel: the CSP's `connect-src ipc:` is all it needs, and `core:event`
is not granted). `main` may navigate only within `http://127.0.0.1:<port>`;
any other navigation is refused and logged. The setup page's CSP is
`default-src 'self'; connect-src ipc: http://ipc.localhost`, so it cannot
send a key anywhere but the shell. On Linux the webview data
directory is `AppDirs.webview`; on macOS WebKit keeps its per-app store under
`~/Library/{WebKit,Caches,HTTPStorages}/<identifier>` (P0 row 4 and macOS
row M6 record the exact set the e2e and smoke allow). No Tauri plugin is
used: processes are spawned with `std::process`, menus and windows are core
Tauri APIs. The app menu has **Setup and pairing**, **Open data folder** and
**Quit**. Closing the main window quits the app. SIGTERM and SIGINT quit the
app the same way (`AppPhase::Quitting`): node first, then workerd.

Shell environment to sidecars: the two closed lists of §1.2 (`TMPDIR =
AppDirs.tmp`; `PATH` built with `std::env::join_paths`, the bundled Node's
`bin` first). `serve` always gets `--harness-proxy-env drop`. The `serve`
argument list is one pure function, `stack::serve_args(&Paths, &Resolved,
test_limits: Option<TestLimits>) -> Vec<OsString>`, which takes no
environment: no env-derived value can add `--unsafe-trust-peer-pid`,
`--probe-timeouts` or any flag other than `--gateway-test-limits` (§6 spend
guard).

`claude.rs` resolves the user's CLI in order: `PATH`, `~/.claude/local/claude`,
`~/.local/bin/claude`, `/opt/homebrew/bin/claude`, `/usr/local/bin/claude`,
then `$SHELL -lic 'command -v claude'` with a 5 s timeout (a GUI app on macOS
does not inherit the login shell's `PATH`). It runs `claude --version`.
Missing means `ClaudeCli::Missing` with the paths searched and the install
line from Anthropic's docs, and `serve --claude-bin none`. Found but outside
`bundle.json`'s `claude_cli` range means `ClaudeCli::Unsupported` and also
`--claude-bin none`, with the setup window naming the supported range. Found
and supported, `claude_sdk.rs` assembles `<app-data>/harness/claude-code/`
(§1.8) before `Node`, and `serve` gets `--harness-dir <app-data>/harness`,
where `codex`, `pi` and `dsh` are symlinks into the bundle's read-only
`harness/` and `claude-code` is the assembled tree.

`lan.rs` finds the LAN address with a UDP `connect` to `192.0.2.1:9` (no
packet is sent) and reads the local address; loopback or none means no
address. workerd gets `-s lan=<address>:<port>` only while `lan` is on and an
address exists; otherwise `lan=127.0.0.1:0`. `set_lan(false)` restarts
workerd that way and stops re-detection.


`qr.rs` renders `PhonePairing::Pairing.url` (`http://<host>:<port>/#pair=<code>`)
as an SVG with the `qrcode` crate.

### 1.6 Node to shell contract (node-local, Rust only)

New and changed node commands (`apps/node/src/main.rs`):

| Command | Contract |
|---|---|
| `alethio-node identity --data <dir>` | Prints `IDENTITY <node id> cp=<url> name=<name>` or `NOT_ENROLLED`; exit 0 either way. |
| `alethio-node secrets list --data <dir>` | Prints one `SECRET <name>` line per stored secret, names only. |
| `alethio-node serve … --claude-bin <path\|none> --node-bin <path> --harness-dir <dir>` | Override the paths recorded at `enroll`, so a moved app or a later `claude` install is picked up. `none` makes `claude-code` `not_installed` with detail `Claude Code CLI not found`. |
| `alethio-node serve … --probe-timeouts <ms,…>` | Replaces `ProbeSchedule.timeouts` (§1.4). Each value at least 1 ms; the flag changes only how long the node waits, never what it trusts. The shell never passes it (`serve_args`). |
| `alethio-node serve … --status-lines` | Writes `STATUS <json NodeStatusLine>` lines on stdout. Nothing else goes to stdout. |
| `alethio-node serve` on SIGTERM | Kills every live harness group, waits up to 2 s, exits 0. |
| `alethio-node guard --parent <pid> --grace-ms <n> -- <program> <args…>` | §1.7. |

```rust
// protocol desktop.rs (the shell parses these with the Rust parser)
pub enum NodeStatusLine {
    Link { state: LinkState, node: NodeId },
    Harnesses { harnesses: Vec<HarnessInfo> },     // after every probe transition
    Peer { verified: bool, detail: Option<String> },
}
```

`set_provider_key` runs `alethio-node secrets set provider/<id> --stdin
--data <AppDirs.node>` and writes the key to its stdin, then drops the
`String`. The running `serve` sees it through `secrets::watch`. Two processes
write `node.sqlite` here (serve and `secrets set`), as since M2; SQLite's
locking serializes them.

### 1.7 Processes and peers on macOS (node-local, Rust only)

`process.rs` and `peer.rs` become directories with one portable layer and one
`sys` module per OS. Callers keep their current signatures except the start
time, which becomes an opaque token so a macOS value never parses as a Linux
one:

```rust
pub struct ProcStart(pub String);   // Linux: /proc stat field 22 (ticks); macOS: pbi_start_tvsec*1e6+usec. Stored as TEXT as today.
pub struct ProcInfo { pub pid: i32, pub pgid: i32, pub start: ProcStart, pub zombie: bool }
mod sys {   // linux.rs | macos.rs
    fn info(pid: i32) -> Option<ProcInfo>;
    fn group_members(pgid: i32) -> Vec<ProcInfo>;       // macOS: proc_listpids(PROC_PGRP_ONLY, pgid)
    fn socket_holders(peer: SocketAddr, local: SocketAddr, candidates: &[i32]) -> Vec<i32>;
        // Linux: /proc/net/tcp{,6} inode, then /proc/<pid>/fd links
        // macOS: for each candidate, proc_pidinfo(PROC_PIDLISTFDS), then proc_pidfdinfo(PROC_PIDFDSOCKETINFO)
        //        on each socket fd: TCP, local addr/port == peer, foreign addr/port == local
    fn arm_parent_death(parent: i32) -> io::Result<()>; // Linux: prctl(PR_SET_PDEATHSIG) in pre_exec, harness spawns only; macOS: unused (guard)
    fn watch_parent(parent: i32) -> io::Result<()>;     // blocks until `parent` exits; never PDEATHSIG, so the spawning thread does not matter.
        // Linux: pidfd_open(parent) then poll(POLLIN); macOS: kqueue EVFILT_PROC NOTE_EXIT (nix `event` feature).
        // Both: getppid() != parent before arming means the parent is already gone (exit at once),
        // and a 1 s getppid() poll runs beside the wait as a backstop.
}
pub enum PeerSupport { Verified, Unavailable(String) }
pub fn self_test() -> PeerSupport;   // spawns a child in its own group that connects to a listener; resolve must name it
```

Peer binding on macOS searches only the members of the candidate sessions'
process groups, never every process, so it cannot attribute a socket to a
process outside a session group. Any `libproc` error makes that candidate
not match: the result is `Peer::Unknown`, and `local_http` refuses the token
as it does today.

Harness spawn on macOS goes through the guard: the node runs
`<self exe> guard --parent <node pid> --grace-ms 2000 -- <program> <args>` as
the group leader (`process_group(0)`). The guard starts the program as its
child in the same group with stdio inherited (ACP's pipes pass through
untouched), exits with the child's status, and when the node dies sends
SIGTERM to its group, then SIGKILL after the grace. Linux keeps
`PR_SET_PDEATHSIG` for harnesses, spawned from tokio worker threads as
`process.rs` line 5 requires (tested since M1). The shell starts both
sidecars through the bundled `alethio-node guard --parent <shell pid>` on
both OSes, so one shell code path covers workerd, which is not our binary;
the guard's `watch_parent` is the poll or kqueue wait above, so a sidecar does
not die when a shell thread exits.


Features become a table (`apps/node/src/features.rs`):

```rust
const FEATURES: &[(&str, Needs)] = &[
    ("agents", Needs::Peer), ("leases", Needs::Peer),
    ("endpoints", Needs::Nothing), ("capabilities", Needs::Nothing), ("mirror", Needs::Flag("mirror")),
];
```

If `self_test` answers `Unavailable`, `agents` and `leases` are not
advertised, every installed harness reports `broken` with detail `peer
binding unavailable: <reason>`, and a `STATUS peer` line tells the shell.
The `container` workspace provider probes `not ready: Linux only` off Linux.

### 1.8 Bundle manifest (`apps/desktop/bundle.json`, coordinator, U0)

```ts
interface BundleManifest {
  node_runtime: Record<Platform, { url: string; sha256: string; strip_prefix: string }>;   // v22.23.4, official tarballs
  workerd: { package: Record<Platform, string> };      // the @cloudflare/workerd-<platform> binary from node_modules
  harnesses: ("codex" | "dsh" | "pi")[];          // bundled; claude-code is assembled at run time
  claude_code_base: string;                       // the adapter's deploy tree minus @anthropic-ai/claude-agent-sdk*, staged as harness-base/claude-code
  claude_sdk: { package: string; version: string; tarball: string; integrity: string };   // sha512 from pnpm-lock.yaml; fetched at run time
  claude_cli: { floor: string; ceiling: string }; // supported `claude --version` range (§1.4)
  executables: Record<Platform, { path: string; sha256: string | "built" }[]>;   // every ELF/Mach-O allowed; "built" only for bin/alethio-node
  forbidden: string[];          // path regexes: "@anthropic-ai/claude-agent-sdk[^/]*/", "@anthropic-ai/claude-code/", "(^|/)claude(\\.exe)?$", "(^|/)cli\\.js$"
  forbidden_text: string[];     // ["© Anthropic PBC. All rights reserved"]: the SDK's and the CLI's licence line
  large_ok: string[];           // the only files allowed over 20 MB: node, workerd, codex, alethio-node
  key_providers: ProviderId[];  // ["deepseek", "openrouter"]; each must be in gateway-profile.json
}
type Platform = "linux-x64" | "darwin-arm64" | "darwin-x64";
```

Resources layout (identical on both OSes, under Tauri's resource dir):
`bin/alethio-node`, `bin/workerd`, `node/bin/node`, `harness/<id>/node_modules/…`
for `codex`, `pi`, `dsh`, `harness-base/claude-code/…`, `cp/workerd.capnp`,
`cp/dist/worker.js`, `cp/codes.mjs`, `bundle-manifest.json` (what was staged,
with each file's SHA-256).

**Claude Code at run time (`claude_sdk.rs`).** Only when `claude.rs` found a
supported `claude`: copy `harness-base/claude-code` to
`<app-data>/harness/claude-code.tmp`, fetch `claude_sdk.tarball` from the npm
registry through the shell's proxy settings, verify `integrity` (sha512)
before unpacking, unpack into `node_modules/@anthropic-ai/claude-agent-sdk`,
install nothing else (the SDK's own platform packages are optional
dependencies and are not fetched), then rename to `claude-code`. An existing
tree whose recorded integrity matches is reused. Any failure leaves
`SdkState::Failed` with the reason, `claude-code` `broken`, and the other
harnesses unaffected. The fetch is the user's own download of Anthropic's
package to their machine, as `npm install` would be; the bundle redistributes
none of it.

`scripts/check-bundle.mjs <resources dir> --platform <p>` is the lever that
proves the bundle: it fails on a `forbidden` path; on any file containing a
`forbidden_text` string (a renamed or JS-bundled copy of the CLI or the SDK
carries the licence line); on any file over 20 MB not in `large_ok`; on any
ELF or Mach-O (read from the header bytes) that is not in `executables` with
a matching SHA-256, or whose machine type is not the platform's; and on any
staged file missing from or differing from `bundle-manifest.json`. It prints
`OK bundle: <n> files, <MB> MB, platform=<p>, forbidden=0, foreign_arch=0,
unlisted_exec=0`. The darwin `executables` SHAs come from the npm tarballs
and the Node tarballs, computed in U0 on Linux, and checked again on the
runner.


### 1.9 API changes

| Route | Change |
|---|---|
| every device route | Scope column (§1.2); a view credential gets `403 view_only` outside `VIEW`. |
| `/repl/*`, `/admin/wipe`, `/a2a/*` | Moved into the table with auth `self`; behavior unchanged. |
| `GET /api/replication`, `/api/replication/objects` | `FULL` (were readable by any device). |
| `POST /api/pair/claim` | Accepts `kind: "viewer"`. |
| `POST /api/pair/codes` | Accepts `kind: "viewer"`. |
| `GET /api/pair/state` | New, auth none, loopback listener only (404 on the LAN socket): `PairStateResponse`. |
| any `UserDO` call | Applies a raised `ALETHIO_PAIRING_EPOCH` first (§1.3). |
| `GET /api/me` | Adds `scope`. |
| `GET /api/nodes` | Harnesses carry `probe` when the node sent it. |
| `/node/connect` | Accepts the `capabilities` frame; `welcome.capability_updates` for a hello naming `capabilities`. |

### 1.10 Carry-overs

(a) Harness probe cold start: §1.4, built in N3 and C2, proven by
`tests/probe.rs` and scenario H.

(b) Design follow-ups, only on screens the desktop shows (the PWA's session
list, session, tree, machines and settings views in view mode, and the setup
window):

1. **Scroll-cut text.** `.card pre` (tool input and output in session
   cards) and any other block with `overflow: hidden` and a `max-height`
   gets a fade and a **Show all** toggle (`data-testid="expand"`); expanded,
   the whole text is visible.
2. **Native controls.** `:root` declares `color-scheme: light dark`;
   checkboxes use `accent-color: var(--accent)`; `select` gets the input
   styling (token border, background and text, 44 px minimum height, a
   chevron drawn with CSS) in both themes.
3. **Safe area.** Every sticky or fixed top bar pads
   `env(safe-area-inset-top)` and every bottom bar
   `env(safe-area-inset-bottom)`, on all views listed above plus Machines,
   Replication and Inbox, and horizontal insets apply to full-bleed rows in
   landscape.
4. **Command-return hint.** `CUT command-return hint: no such element exists
   on any screen the desktop shows (grep in the facts table); nothing is
   invented to satisfy it.` If the design review's item names an element
   this grep missed, U6 records it as an M6 follow-up instead.


## 2. Repository layout delta

```
product.json                         display name and identifier, the one place (§1.1)
Cargo.toml                           + member apps/desktop/src-tauri; default-members = node and protocol; new pins
pnpm-workspace.yaml                  + apps/desktop; catalog: @tauri-apps/cli, @tauri-apps/api, jsqr, pngjs
.github/workflows/desktop.yml        macOS DMG build and smoke (§5 M1)
packages/protocol/rust/src/
  desktop.rs                         ProductInfo, DesktopStatus, SidecarName/State/View, ExitInfo, LinkState, NodeLinkView,
                                     ClaudeCli, PhonePairing, ProviderKeyView, LanView, SetProviderKey{Request,Reply}, RunState, NodeStatusLine
  api.rs  event.rs  frames.rs        PairKind::Viewer, DeviceScope, PhoneState, PairStateResponse, MeResponse.scope,
                                     ApiError::ViewOnly, HarnessProbe, HarnessInfo.probe, NodeToCp::Capabilities, Welcome.capability_updates
packages/protocol/ts/src/            generated/*, parse.ts (PairStateResponse, MeResponse, HarnessInfo.probe), index.ts
packages/protocol/fixtures/          valid and invalid fixtures per new variant
apps/node/src/
  process/{mod,linux,macos,guard}.rs replaces process.rs
  peer/{mod,linux,macos}.rs          replaces peer.rs
  probe.rs  features.rs  status.rs   §1.4, §1.7, §1.6
  launch.rs                          harness_infos moves to probe.rs; PATH puts the node runtime's dir first
  main.rs                            identity, secrets list, guard; serve flags and SIGTERM
  supervisor.rs                      shutdown(); spawn through process::spawn (guard on macOS)
apps/node/tests/                     probe.rs, guard.rs, shutdown.rs, peer.rs and peer_http.rs made portable
apps/control-plane/src/              index.ts (scope column, table-only dispatch, pair/state), user-do.ts (viewer, scope, epoch,
                                     migration), pairing.ts (DIES_AT_FIRST_CLAIM), node-do.ts (capabilities frame)
apps/control-plane/dev/              codes.ts (viewer, CLI entry), fake-node.ts (capabilities())
apps/control-plane/test/             scope.test.ts, sentinel.test.ts, viewer.test.ts, epoch.test.ts, capabilities.test.ts
apps/web/src/                        main.tsx (#view, #pair=<code>), scope.ts (view mode context), views/* (view mode, HarnessView),
                                     app.css (§1.10 b); build.mjs reads product.json
apps/desktop/
  README.md                          rewritten: what the app is, data layout, threat model in brief, Claude Code
  package.json                       coordinator: build, test scripts
  bundle.json                        coordinator: §1.8
  build.mjs                          builds ui/, stages resources (stage.mjs), merges product.json, runs `tauri build`
  stage.mjs                          BundleManifest → resources/ for one platform; strips; signs nested Mach-O ad hoc on macOS
  smoke.mjs                          post-build smoke on Linux and macOS (§5 D3, M2)
  ui/                                index.html, setup.tsx, setup.css (the setup window; preact, esbuild)
  src-tauri/
    Cargo.toml  tauri.conf.json  capabilities/setup.json  build.rs (app manifest)  src/p0.rs      coordinator
    src/{main,app,dirs,config,sidecar,stack,lan,claude,claude_sdk,ipc,qr,status}.rs   D
    tests/{sidecar,boot}.rs          fake sidecars (sh scripts and a fake node emitting STATUS lines)
scripts/
  check-bundle.mjs  check-workflow.mjs  levers (§5)

  ci-mac.sh                          the only way a macOS run is triggered (§5)
  e2e-m5.sh  e2e/m5.mjs  e2e/webdriver.mjs  e2e/qr.mjs                         §6
  probe/m5-probe.mjs  probe/m5/{tauri-hello/,peer-probe/,macos.mjs}            P0
docs/M5-PLAN.md  docs/M5-P0.md
```

The desktop crate is a workspace member so one `Cargo.lock` pins it, but not
a default member, so `cargo test --locked` (which `test-all.sh` switches to
from `--workspace`) keeps building only the node and the protocol; the
desktop suite is its own `test-all.sh` step.

## 3. Threat model delta

M1 §3 and M3 §3 still hold: an agent runs as the same OS user as the desktop
and, without an approval, can read any file that user can read, including
everything under the app-data directory. M5 adds a GUI shell on that machine,
a webview with a credential, a LAN listener and a macOS node.

**Decision: the desktop is view-only; it does not start sessions.** A
session's harness and approval floor are chosen at creation, and Pi and `dsh`
run at floor `none` (M3 decision). Whoever can create a session can therefore
run commands that no human approves. The desktop's cookie sits in the webview
store under app-data, readable by any agent on the machine, so giving the
desktop `create` gives every agent a way to escape its own approvals. Cancel
and kill could only deny service, but the rule stays one line (view is GET
plus the stream) so the route table needs no judgement per route. Recorded in
`ARCHITECTURE.md` §10 by U6.

M5 defends against these:

- **An agent using the desktop's credential.** The credential has scope
  `view`, derived from its kind on the server. Every non-read route answers
  `403 view_only` to it (§1.2), checked over every entry point by
  `scope.test.ts` (the table is the only dispatch) and with the real cookie
  read from disk by scenario V. What a view credential returns is scanned for
  seeded secrets by `sentinel.test.ts`; a route that returns one is `FULL`.
  The rest (scrubbed events, trees, node views, the registry) is what the
  agent can already read from the control plane's SQLite files in the same
  directory. Pairing codes are never readable through any route.
- **An agent reading workerd's or the node's environment and command line.**
  Both are closed lists with no signing material (§1.2): no seal key, so no
  stateless cookie or login link can be minted for the phone's
  `device:<ulid>` (readable in `UserDO`'s SQLite), and no replication secret.
  The bootstrap hashes there are salted PBKDF2-SHA256 at 100 000 iterations
  over a 12-digit secret, the M1 bound. D1 and scenario F compare the real
  `/proc/<pid>/environ` and `cmdline` with the lists.
- **An agent obtaining a phone credential.** The phone bootstrap code exists
  only in the shell's memory and the setup window's DOM, and only after the
  person clicks **Pair a phone**: never in a file, an environment variable, a
  command line, a log or `run/state.json` (whose type cannot hold it). Only
  its PBKDF2 hash reaches workerd's environment. It dies for good at the first
  phone claim, and while it is alive no session can exist, because only a
  full device creates sessions. An agent that kills workerd and restarts it
  with its own environment is doing an exec, the same class as an approved
  write to control-plane storage below.
- **The PWA origin calling the shell.** Only the bundled setup window has IPC
  commands; the main window has no capability and cannot navigate off the
  local control plane. The setup window's CSP allows no network.
- **The key leaking in transit.** It travels setup page → IPC → shell → the
  stdin of `secrets set` and is dropped. No log line, argument, environment
  variable, webview storage or control-plane row holds it, and no harness
  process's environment holds it or any `ALETHIO_*` value, the desktop
  cookie or the node token (harnesses reach the model through the gateway,
  M2). Scenario K scans every file under app-data, every log (the shell's,
  the sidecars', `tauri-driver`'s and `WebKitWebDriver`'s stdout and stderr),
  `/tmp`, core dumps and the journal for its exact value, and reads the live
  harness processes' and the `secrets set` child's `environ` and `cmdline`.
- **A LAN stranger before the person asks to pair.** LAN listening is off
  until **Pair a phone** (M1 §3.8's opt-in, kept). Once on, claims queue per
  source, where the source is the socket peer address workerd vouches for
  (facts table), so a LAN peer cannot use up the phone's claim slots, and
  `GET /api/pair/state` answers only on loopback.
- **A stolen session token on macOS.** Peer binding by `libproc` within the
  session's process group, failing closed (§1.7). Harnesses outlive neither
  the node (the guard) nor the shell (guards on the sidecars).
- **Claude Code licensing.** The bundle carries neither the Claude Code CLI
  nor the Claude Agent SDK, whose `LICENSE.md` carries the same "All rights
  reserved" Anthropic terms (facts table). `check-bundle.mjs` checks paths,
  the licence text and every executable by SHA; the SDK is fetched to the
  user's own machine at first use (§1.8). The user's own `claude` runs through
  the gateway with a session home, so the user's Claude login is not used (M2
  decision). With `CLAUDE_CODE_EXECUTABLE` unset, the assembled adapter fails
  instead of falling back to a bundled CLI (P0 row 6 and D3 test it).

M5 does not defend against these:

- **Provider keys and the webview's cookie on disk.** `node.sqlite` (the
  provider keys, M2) and the webview's cookie store are readable by any agent
  of the same OS user without an approval. This is the M2 regression carried
  forward: the user's requirement that an agent never reads another
  harness's credentials holds for environments and arguments (tested), not
  for files on disk, until harness isolation (`apps/desktop/README.md` entry
  condition 1). The README says so next to "Set a key", as M2 promised.
  Scenario K asserts the modes that keep other OS users out: `node.sqlite`
  and its `-wal`/`-shm` 0600, every `AppDirs` directory 0700.

- An agent that can read the shell's or the webview's memory (ptrace on Linux
  where Yama allows it, or root) or see the screen while the setup window
  shows the phone code. M6 must treat the setup window as sensitive.
- An approved write that edits control-plane storage, the node database or
  the app bundle (user-writable in `/Applications`), as in M1. Approval is the
  gate there.
- A LAN observer. The phone talks plain HTTP to the LAN address, so its full
  cookie crosses the network in clear. The setup window says so next to the
  QR code and the README recommends Tailscale or a trusted network;
  `set_lan(false)` closes the socket.
- A tampered download. The DMG is unsigned by Apple (ad hoc only); its
  integrity is GitHub's artifact storage and the user's account.
- A harness's own network use; as before, the egress of a host-provider
  agent is the user's.

## 4. UI scope

**Setup window** (`setup`, 480x720, the shell's page, M1 tokens, light and
dark): a status block per sidecar (state and restarts) and the node link; a
harness list with a chip per harness (ready, starting, retrying, broken,
not installed, with the detail on tap); a Claude Code block: the path and
version with the SDK state ("Fetching the Claude Agent SDK from npm",
ready, or the failure); or "Claude Code <v> is not supported by this build;
it needs <floor> or later, before <ceiling>."; or "Claude Code is not
installed. Install it with <line from Anthropic's docs>, then restart
<name>." with the paths searched; the key form (provider select, password
input with `autocomplete="off"`, Save), cleared after each save, then a "Key
saved" row per provider (never the value) and the line "Keys are stored in
<data dir>, which any program you run as this user, agents included, can
read."; the phone block by `PhonePairing`: **Pair a phone** (`NotStarted`,
with "This opens <name> to your local network"); the code grouped 4-6-6, the
QR code, the LAN URL as text in both forms, the expiry, **New code**, the
plain-HTTP warning (`Pairing`); "No network: connect to Wi-Fi to pair"
(`NoNetwork`); "Code expired" and **New code** (`Expired`); "Phone paired.
Pair another phone from Settings on it." and a small **Reset pairing (lost
phone)** (`Paired`); "No phone can pair: the first pairing code was used and
no phone is paired now." and **Reset pairing** (`Locked`); and a LAN switch;
**Open <name>**, which focuses the main window.

**PWA in view mode** (`MeResponse.scope === "view"`): the root carries
`data-scope="view"`; New task, approval options, cancel, kill, registry
edits, pairing and link minting, A2A tokens, source secrets and replication
actions are not rendered; a pending approval shows its request and
"Approve on your phone" (`data-testid="approve-on-phone"`); a slim banner
says "View only. Approvals and new tasks are on your phone." Harness chips
use `HarnessView`.

**Design follow-ups**: §1.10 (b).

Test hooks: setup: `setup`, `sidecar` (`data-name`, `data-state`,
`data-restarts`), `node-link` (`data-state`), `harness` (`data-id`,
`data-view`), `claude-found` (`data-path`), `claude-missing`, `key-provider`,
`key-input`, `key-save`, `key-saved` (`data-provider`), `pair-phone`,
`phone-code`, `phone-qr`, `phone-url`, `phone-paired`, `phone-expired`,
`phone-no-network`, `phone-locked`, `reset-pairing`, `lan-toggle`,
`claude-unsupported`, `claude-sdk` (`data-state`), `open-main`. PWA: root `data-scope`,

`view-only-banner`, `approve-on-phone`, `expand`, `harness-chip`
(`data-harness`, `data-view`).

## 5. Units

Each unit ends in a check command and the output that counts as green. Commit
after each green unit, staging the unit's files by name. A unit is sized at
about 600 changed lines of source, not counting tests and fixtures; one that
grows past that splits into a and b halves with their own checks before more
is written.

**Disk budget.** 14 GB free. Expected peaks, which P0 measures and records:
webkit and driver packages about 0.6 GB; `.probe/m5/tauri-hello` debug and
release about 2.5 GB (deleted at the end of P0); the desktop crate in
`target/` about 2 GB debug plus 1.5 GB release; two macOS cross targets with
`cargo-zigbuild` about 1.5 GB (`target/{aarch64,x86_64}-apple-darwin`, deleted
after each check); the staged resources about 1.1 GB and the `.deb` about
0.4 GB, plus its installed copy 1.1 GB; zig and rustup's two macOS std
libraries about 0.6 GB. `target/bookworm` (2 GB, M4's node 2 build) is
deleted in U0 and rebuilt only by U5's e2e-m4 run. `scripts/check-disk.mjs`
runs before each build that can add more than 1 GB: U0 needs 9 GB free, D3
and U4 need 5 GB, U5's e2e-m4 needs 6 GB (D3's staging dir and the installed
`.deb` are removed first).

**macOS run budget.** Two limits, both enforced by `scripts/ci-mac.sh`
before it pushes: at most `ci.runs_max` runs (8, raised to 11 for the
finish round), and at most 2,000 billed minutes (the
smallest private-repo allowance, GitHub Free's 2,000 a month; a guess that
nothing else on the account uses it). A run is every run of `desktop.yml` on
the repository, any event and any branch, and every re-run attempt counts as
one more (`run_attempt`); `ci-mac.sh` never calls `gh run rerun`. Billed
minutes are read from `gh api …/actions/runs/<id>/timing` (`billable.MACOS`,
each job rounded up to the minute, times 10). `ci-mac.sh` refuses a run when
`ci.runs_max` are used or when the minutes spent plus the run's worst case
(jobs × `timeout-minutes` × 10) exceed 2,000, and prints `CI_BUDGET
runs=<k>/<runs_max> billed=<m>/2000`. A run blocked by billing is reported `BLOCKED billing`.

The workflow keeps runs short: `timeout-minutes: 30` per job;
`concurrency: { group: desktop-${{ github.ref }}, cancel-in-progress: true }`;
cargo (`~/.cargo/registry`, `target/release`) and pnpm store caches keyed on
the lockfiles, the toolchain and the arch, restored and saved as separate
steps so a job that fails later still saves them; a 1x-billed `ubuntu-latest`
`plan` job that reads a `CI-Arches: arm64|both` trailer from the head commit
(`ci-mac.sh` refuses to push without one); an `arm64` job on `macos-15`; and
an `x64` job on `macos-15-intel`, run only for `both`. The finish round runs
the two side by side (see Decisions, finish round). The trigger is `push` to `wip/m5` only
(`workflow_dispatch` needs the workflow on the default branch, which M5
cannot push before it is done).

| Run | Arches | Expected billed minutes (guess until P0 M7 measures) |
|---|---|---|
| 1, P0 macOS half | arm64 | 250 (cold, no cache) |
| 2, M1 node suite | arm64 | 150 |
| 3, M2 first DMG and smoke | arm64 then x64 | 550 |
| 4, final commit | both | 350 |
| spares | as needed | at most 700 more, within the cap |

Before any push, `ci-mac.sh` runs the local gates: `cargo zigbuild` of
`alethio-node` for both macOS targets (if P0 row 10 allows), `cargo check
--target aarch64-apple-darwin -p alethio-desktop` (if P0 row 11 allows),
`check-workflow.mjs`, `check-bundle.mjs` on a Linux staging run, and
`ci-mac-dry-run.sh` (the job's own scripts against stubbed macOS tools).

**Cut order.** If time or a BLOCKED fact forces scope out, cut in this order,
each with a README line and a `CUT <item>: <reason>` observation in place of
its checks: (1) the x86_64 DMG (arm64 stays; the README says Intel Macs build
from source); (2) agent trees on macOS (`agents`, `leases` not advertised off
Linux, README line, the self-test still gates session tokens); (3) the QR
code (the code and URL stay as text); (4) the LAN switch (LAN stays on once
pairing starts); (5) the `.local` host on macOS (the address form only).
Never cut: the view scope, the closed workerd environment, the key path and
its scan, the missing-Claude message, no CLI and no SDK in the bundle,
supervision without orphans, the macOS peer binding failing closed, the Linux
`.deb` acceptance, a DMG whose app binary launches on Apple Silicon (a
`sidecars-only` result fails this item), carry-over (a).

**Throughput checkpoint.**

- **Blocking first steps.** P0, U0, U1, one coordinator, in order. P0
  settles every [P0] fact on Linux and spends macOS run 1. U0 checks disk,
  installs and pins everything (system packages, tools, crates, npm
  packages, actions, the Node runtime), lands `product.json`, `bundle.json`,
  the desktop crate skeleton (an empty window that quits on SIGTERM),
  `capabilities/setup.json`, the app manifest in `build.rs`, the node module
  split with no behavior change and stubs with their final signatures, and
  the levers `check-bundle`, `check-workflow` and `ci-mac.sh`. U1 lands
  every protocol shape.

- **Independent workstreams.** Three builders after U1: the node (N), the
  control plane and web (C), and the desktop shell (D). Inside a lane, a unit
  starts after the previous one is green. Across lanes, a unit starts when its
  **Needs** are green; D codes against §1.6 with a fake node until N3 is in.
- **Shared mutable state.** Separated before work starts: files are owned per
  the table below, and the coordinator reviews each diff against it. At run
  time each app-data subdirectory has one writer (`cp/` workerd, `node/` the
  node and the `secrets set` it is handed, `run/`, `logs/desktop.log` and
  `desktop.json` the shell, `logs/<sidecar>.log` the shell's reader of that
  sidecar's output); a sidecar's state changes only through `sidecar::step`;
  a harness probe's only through `probe.rs`'s transitions; the route scope
  only through the table.
- **Smallest safe decomposition.** One coordinator for P0 to U1, three
  builders, then the coordinator for M1, M2 and U4 to U7. The control plane
  and web are one lane because the view mode reads exactly the scope that
  lane writes. The shell is separate because it touches no existing file
  outside `apps/desktop`. macOS CI is the coordinator's, because the run
  budget is shared.

Directory ownership after U1:

| Owner | Writes | Reads only |
|---|---|---|
| N, node | `apps/node/**` except `Cargo.toml`, `src/lib.rs`, `src/p0.rs` | `packages/protocol/**` |
| C, control plane and web | `apps/control-plane/src/**` except `env.ts`, `p0.ts`; `apps/control-plane/test/**`; `apps/control-plane/dev/**`; `scripts/fake-node.mjs`; `apps/web/**` except `package.json`; `scripts/e2e/view.mjs` | `packages/protocol/**`, `product.json` |
| D, desktop shell | `apps/desktop/**` except `package.json`, `bundle.json`, `src-tauri/{Cargo.toml,build.rs,tauri.conf.json,capabilities/**,src/p0.rs}` | `packages/protocol/**`, `product.json`, `apps/node/data/gateway-profile.json`, `apps/control-plane/{workerd.capnp,dev/codes.ts}` |
| coordinator | `product.json`, root `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.json`, `Cargo.toml`, `Cargo.lock`, `.gitignore`, `.github/**`, `packages/protocol/**`, `apps/node/{Cargo.toml,src/lib.rs,src/p0.rs}`, `apps/control-plane/{package.json,wrangler.jsonc,workerd.capnp,src/env.ts,src/p0.ts}`, `apps/web/package.json`, `apps/desktop/{package.json,bundle.json,src-tauri/Cargo.toml,src-tauri/build.rs,src-tauri/tauri.conf.json,src-tauri/capabilities/**,src-tauri/src/p0.rs}`
, `scripts/check-*`, `scripts/ci-mac.sh`, `scripts/protocol-*`, `scripts/test-all.sh`, `scripts/secret-scan.sh`, `scripts/probe/**`, `scripts/e2e/**` except `view.mjs`, `scripts/e2e-m5.sh`, `docs/**`, `README.md` | everything |

**P0 allowed outcomes, Linux half** (`node scripts/probe/m5-probe.mjs --all`;
it builds `scripts/probe/m5/tauri-hello` into `.probe/m5/`, creates the
non-root user `alethio-e2e` if absent, and deletes every build it made):

| # | Fact | Allowed outcomes | Stop when |
|---|---|---|---|
| 1 | Tauri 2.12.5 with webkit 2.52.6 here: `tauri-hello` (one window, one IPC command, a remote-URL window, `TAURI_CONFIG` merge of `productName` and `identifier` at compile time) builds, and `tauri build --bundles deb` makes a `.deb` with no network beyond crates and npm | builds: times, `target/` growth, `.deb` size recorded; the merge works (`productName` in the `.deb` metadata) or it does not, and `build.mjs` writes a generated, gitignored `tauri.product.json` passed with `--config` instead | neither builds |
| 2 | WebKitGTK under Xvfb as `alethio-e2e`: the window renders and `tauri-driver` 2.1.0 with `WebKitWebDriver` finds an element, clicks, types, reads attributes, runs a script, takes a screenshot, switches windows | works with the environment recorded (for example `WEBKIT_DISABLE_DMABUF_RENDERER=1`, `LIBGL_ALWAYS_SOFTWARE=1`); the e2e sets exactly that set, marked test-only in the README | no environment makes it render |
| 3 | The cookie from `POST /api/pair/claim` on `http://127.0.0.1:<port>` (`Secure; HttpOnly; SameSite=Strict`) is kept by the webview and sent on later fetches, and survives an app restart; its on-disk store path and format | kept on `127.0.0.1` (the shell uses it); or kept only on `localhost` (the shell uses `http://localhost:<port>` and origins follow); path and format recorded for scenario V | kept on neither |
| 4 | Files the webview writes with `data_directory = AppDirs.webview` | every new file under `$HOME` is inside `$XDG_DATA_HOME/<id>` or `$XDG_CACHE_HOME/<id>`: that set is U0 data (`ALLOWED_DIRS`); other paths recorded | a path outside `$HOME` other than the X socket |
| 5 | IPC isolation in `tauri-hello`, built with an app manifest listing its two commands and a capability for the local window only: `invoke` of each from the remote-URL window, from a second local window with no capability, and from the capable window navigated to a remote URL; and the in-command label and origin guard alone (capability temporarily widened) | every call but the capable local window's is refused, by the capability and, with it widened, by the guard (error texts recorded); `window.__TAURI_INTERNALS__` presence in the remote window recorded | any refused-by-design call succeeds |
| 6 | The Claude Code path without shipped Anthropic code: the adapter's deploy tree with `@anthropic-ai/claude-agent-sdk*` removed, then the SDK tarball fetched from the registry, integrity-checked and unpacked with no optional dependencies, and `CLAUDE_CODE_EXECUTABLE=/opt/node22/bin/claude`: ACP `initialize`, `session/new` and a one-word turn through a stand-in gateway to `deepseek-flash`; whether `session/new` starts a `claude` process (process list); the CLI version the SDK's `manifest.json` names; and the same tree with `CLAUDE_CODE_EXECUTABLE` unset | works, `session/new` starts `claude` (the probe uses it) or not (the probe then runs `claude --version` and the range check only, never a model turn, and `ready` is documented as "the CLI is in range", recorded)
, the floor recorded; unset fails with an error naming the missing executable | the fetched tree fails, or unset silently succeeds (a CLI is reachable inside the tree) |
| 7 | Each deploy tree read-only (owned by root, mode a-w) run by `alethio-e2e` with `env -i PATH=/usr/bin:/bin` plus the bundled Node's dir first: `initialize` and `session/new` for `codex`, `pi`, `dsh`, `claude-code` | all work; any write the adapter attempted (strace-free: `find -newer` on a writable copy) recorded | one fails read-only and no `HOME`-relative setting fixes it |
| 8 | `alethio-e2e` reaches DeepSeek through the proxy with a copied CA, and the npm registry for the SDK tarball; `OPENROUTER_API_KEY` is set (presence only, never printed; no OpenRouter call) | both reachable, key present; or the key is absent and scenario K types a 40-character random sentinel instead, recorded | DeepSeek or the registry fails |
| 9 | Cold start: whether `echo 3 > /proc/sys/vm/drop_caches` is allowed; if so, each harness's `initialize` time cold and warm, all four at once | measured: the default first timeout is the larger of 30 s and 3x the slowest cold time; or not allowed: 30 s, recorded | never |
| 10 | `cargo zigbuild --release -p alethio-node` (with `libproc` for macOS targets) for `aarch64-apple-darwin` and `x86_64-apple-darwin` | links: `ci-mac.sh` runs it as a gate; or compiles but does not link: the gate is `cargo zigbuild` without linking (`cargo check`) | does not compile |
| 11 | `cargo check --target aarch64-apple-darwin -p alethio-desktop` without an SDK | works: a `ci-mac.sh` gate; fails: the gate is skipped with the error recorded | never |
| 12 | Chromium in Playwright 1.63 supports CDP `Emulation.setSafeAreaInsetsOverride` | yes: `view.mjs` checks insets by overriding them; no: `view.mjs` checks that every sticky bar's computed padding uses the inset by setting `--safe-top`/`--safe-bottom` test variables that the CSS reads through `max()`, labelled weaker | never |
| 13 | workerd's `lan` socket on the container's address reached from Chromium and from `curl`; `ALETHIO_ORIGINS` with that origin | reachable | not reachable (the phone pairing scenario cannot run) |
| 14 | Disk | `df` before and after each build; `du -sh target` | under 9 GB free before U0 |
| 15 | `libproc` =0.14.11's API for N2, in a 40-line probe crate: `proc_pid::listpids(ProcType::ProcPGRPOnly, pgid)`, `listpidinfo::<ListFDs>`, `pidfdinfo::<SocketFDInfo>` with `TcpSIInfo` addresses, and `nix` with the `event` feature for `kqueue`, compiled with `cargo check --target aarch64-apple-darwin` | compiles: the names are U0 data; or `libproc`'s build needs the macOS SDK here: the probe crate runs in macOS row M2 instead, and the names are fixed there | the crate lacks one of these (N2 needs raw `libc` FFI; the plan is revised) |
| 16 | `cargo check --target x86_64-pc-windows-gnu -p alethio-desktop` | passes: a `ci-mac.sh` gate; fails: the error recorded and the Windows claim stays as narrow as the Goal says | never |

**P0 allowed outcomes, macOS half** (`scripts/ci-mac.sh --probe`: a
temporary `.github/workflows/desktop.yml` with one `probe` job per arch that
runs `scripts/probe/m5/macos.mjs`; run 1 of 8):

| # | Fact | Allowed outcomes | Stop when |
|---|---|---|---|
| M1 | Runner `macos-15` (arm64) starts for this private repo; `gh run watch`, `gh run view --log`, `gh run download` and `gh api …/runs/<id>/timing` work through the proxy. Run 1 is arm64 only; the Intel label is first tried in run 3 | starts, billed minutes recorded from the timing endpoint; or the timing endpoint is refused: `ci-mac.sh` counts job wall time from `gh run view --json jobs` instead | no macOS runner starts, or run results cannot be read from here |
| M2 | `peer-probe` (a 60-line Rust program in `scripts/probe/m5/peer-probe/`, not a workspace member): in its own process group, (a) a plain Rust child and (b) a Node.js client run by the official darwin Node tarball (the runtime the bundle ships) each connect to a listener in the parent; `proc_pidfdinfo(PROC_PIDFDSOCKETINFO)` on the group members' fds finds each socket with the right local and foreign addresses, as the same user, no root; `lsof -a -p <pid> -iTCP -n -P` as the oracle | found for both clients | `EPERM` or not found for either (session tokens cannot be bound on macOS; the plan is revised) |
| M3 | `kqueue` `EVFILT_PROC NOTE_EXIT` on a non-child parent fires when it is killed with SIGKILL | fires | never fires (the guard needs another design) |
| M4 | The darwin workerd from `node_modules` serves `workerd.capnp` with `localDisk`, a DO write survives `kill -9` and a restart (M0-1 was Linux only) | works | fails |
| M5 | The official Node v22.23.4 darwin tarball runs `codex`, `pi` and `dsh` deploy trees built on the runner: ACP `initialize` answers for each | all three; or one fails, its error recorded, and that harness ships `not_installed` on macOS with a README line | `codex` fails |
| M6 | `tauri-hello` built as a DMG with `bundle.macOS.signingIdentity: "-"`, its nested Mach-O files (a copy of the darwin Node binary in Resources) signed one by one, innermost first, with `codesign --force --sign - --timestamp=none` before the bundle step (no `--deep` when signing): `codesign -dv` says `Signature=adhoc` and `codesign --verify --strict --deep` passes; the app copied from the mounted DMG and its binary exec'd from `Contents/MacOS/` in the runner's GUI session; its WKWebView loads `http://127.0.0.1` (seen by the probe's server, which also sees the cookie on a second launch); the files WebKit writes; then the same copy with `com.apple.quarantine` set: `spctl -a -vv` output, whether exec is refused, whether it runs from a translocated path, and that `xattr -dr com.apple.quarantine` makes it run; the application firewall's global state (`socketfilterfw --getglobalstate`) | the binary launches and the page loads: the smoke drives the app; quarantine behavior and firewall state recorded for the README | the DMG does not build, an ad hoc signed binary is killed on arm64, or the app cannot create a window on the runner (`sidecars-only` is not an allowed outcome; the plan is revised) |
| M7 | Durations: cold `cargo build --release -p alethio-node`, cold `tauri build`, cache sizes after save | recorded; the budget table's guesses are replaced, `timeout-minutes` and cache keys follow | a cold arm64 job over 30 minutes with no cache (budget does not fit; the plan is revised) |


| # | Owner | Needs | Unit | Check command | Green when the output shows |
|---|---|---|---|---|---|
| P0 | coordinator | | Probe, both halves above. **Budget**: at most 4 `deepseek-flash` turns, no OpenRouter call; 1 macOS run, arm64 only. Writes `docs/M5-P0.md`. | `node scripts/probe/m5-probe.mjs --all && scripts/ci-mac.sh --probe` | `PROBE_M5 tauri_build=ok deb=ok conf_merge=<env\|file>`, `PROBE_M5 webkit_xvfb=ok env=<list>`, `PROBE_M5 cookie host=<127.0.0.1\|localhost> store=<path>`, `PROBE_M5 webview_dirs=<list>`, `PROBE_M5 ipc remote=refused uncapable=refused navigated=refused guard_only=refused`, `PROBE_M5 claude_fetched_sdk=ok session_new_spawns_cli=<yes\|no> floor=<v> unset_exec=fails`, `PROBE_M5 readonly_trees codex=ok pi=ok dsh=ok claude-code=ok`, `PROBE_M5 egress deepseek=200 registry=200 openrouter_key=<present\|absent>`, `PROBE_M5 cold_start=<ms list\|not_allowed> first_timeout_ms=<n>`, `PROBE_M5 zigbuild=<link\|check>`, `PROBE_M5 desktop_mac_check=<ok\|fail>`, `PROBE_M5 safe_area_cdp=<yes\|no>`, `PROBE_M5 lan_socket=ok`, `PROBE_M5 disk free_gb=<n>`, `PROBE_M5 libproc_api=<check\|on-mac>`, `PROBE_M5 windows_check=<ok\|fail>`; then `PROBE_M5_MAC arm64 runner=ok peer_rust=found peer_node=found kqueue=fires workerd=ok harnesses=<list> dmg=adhoc launch=app page_loaded=yes quarantine=<behavior> firewall=<state> billed=<n>`; `CI_RUN 1/8 billed=<m>/2000 conclusion=success` |

| U0 | coordinator | P0 | Foundation. `check-disk.mjs --need-gb 9` first; delete `target/bookworm`. `apt-get install` of `libwebkit2gtk-4.1-dev`, `webkit2gtk-driver`, `libxdo-dev`, `librsvg2-dev`, `libssl-dev` at exact versions; tools in `scripts/e2e/tools.json` (`tauri-driver` =2.1.0 and `cargo-zigbuild` =0.24.0 via `cargo install --locked --root .probe/m5/tools`, `ziglang` 0.17.0 in a venv there, rustup targets `aarch64-apple-darwin`, `x86_64-apple-darwin`, and `x86_64-pc-windows-gnu` if P0 row 16 passed); crate pins (`tauri` =2.12.5, `tauri-build` =2.7.4, `qrcode` =0.14.1 without default features plus `svg`, `libproc` =0.14.11 and `nix` with `event` under `[target.'cfg(target_os = "macos")'.dependencies]`) and `Cargo.lock`; npm pins (`@tauri-apps/cli` 2.12.4, `@tauri-apps/api` 2.12.4, `jsqr`, `pngjs`) and `pnpm-lock.yaml`, with each new direct pin's publish date written into `docs/M5-P0.md` (no registry-querying script); action SHAs in `scripts/e2e/tools.json`; `product.json`; `bundle.json` with the Node runtime SHA-256s, the `executables` SHAs for all three platforms, `claude_sdk` (tarball URL and sha512 from `pnpm-lock.yaml`) and `claude_cli` from P0 row 6; the desktop crate skeleton (an empty window that quits on SIGTERM), `tauri.conf.json`, `build.rs` with the app manifest of six commands, and `capabilities/setup.json`; `apps/node` module split (`process/`, `peer/` with the Linux code moved verbatim, `probe.rs`, `features.rs`, `status.rs`, `guard.rs` as stubs with the §1.6 and §1.7 signatures); P0 outcomes as data in `apps/node/src/p0.rs` and `apps/desktop/src-tauri/src/p0.rs`; the levers; `test-all.sh` switched to default members plus a desktop step and the product-name `rg` line. | `node scripts/check-disk.mjs --need-gb 9 && node scripts/check-pins.mjs && cargo build --locked -p alethio-desktop && cargo test --locked -q --features alethio-node/test-auto-allow && pnpm -r test && ! rg -n --fixed-strings Alethio apps/web/src apps/web/public apps/desktop/ui apps/desktop/src-tauri/src apps/desktop/src-tauri/tauri.conf.json` | `OK disk`; `OK pins: <n> pins, tools.json and bundle.json included`; every M4 test unchanged (`test result: ok`, `ℹ fail 0`); the `rg` prints nothing |
| U1 | coordinator | U0 | Protocol. Every shape in §1 marked protocol, in Rust, generated TS, `parse.ts` for API replies, fixtures. Invalid fixtures include: `PairKind` `"viewers"`; `MeResponse` without `scope`; `DeviceScope` `"admin"`; `PairStateResponse` `phone: "maybe"`; `HarnessProbe` with negative `attempt`; `HarnessProbe` `next_at` `"soon"`; a `capabilities` frame without `capabilities`; `Welcome` `capability_updates: "yes"`; `NodeStatusLine` `link` without `node`; `PhonePairing` `pairing` without `qr_svg`; `PairStateResponse` `code_expires_at` `"in an hour"`; `ClaudeCli` `unsupported` without `floor`; `SdkState` `failed` without `reason`; `RunState` with a `phone` of `{"code": …}`; `SetProviderKeyRequest` with an unknown provider shape. Valid include an M4 hello, an M4 `HarnessInfo` with no `probe`, every `PhonePairing` variant, `PhoneState` `locked`, and a `GaveUp`-shaped `HarnessProbe` (`next_at` null, `last_error` set).
 | `scripts/protocol-check.sh` | `OK protocol: <n> shapes, generated TS in sync, <v> valid and <i> invalid fixtures agree in Rust and TS`, with the new fixture names listed; `OK compat: every M4 fixture still parses` |
| N1 | N | U1 | Process layer. `process/{mod,linux,guard}.rs` with the Linux harness behavior unchanged; `guard` subcommand whose `watch_parent` is `pidfd_open` plus `poll` with a `getppid` backstop (no PDEATHSIG); `serve` SIGTERM handling and `Supervisor::shutdown()`. | `cargo test -p alethio-node --locked --features test-auto-allow` | `test result: ok`, every M4 node test unchanged, plus `guard` covering `guarded group dies within 3 s of SIGKILL to the guard's parent`, `a guard spawned from a thread that then exits keeps its child alive for 10 s, then dies within 3 s of its parent's SIGKILL`, `a guard whose parent is already gone exits at once`, `guard exits with the child's status`, `guard passes stdin and stdout through byte for byte`, `guard sends SIGTERM before SIGKILL after grace-ms`; `shutdown` covering `SIGTERM to serve kills every live harness group and exits 0 within 3 s` (process list read from `/proc`) |
| N2 | N | N1 | macOS. `process/macos.rs` and `peer/macos.rs` on `libproc` with the names P0 row 15 fixed; `watch_parent` by kqueue; harness spawn through the guard on macOS; `peer::self_test`; `features.rs` table; `container` provider not ready off Linux; tests that read `/proc` gated to Linux, and their portable twins. | `cargo test -p alethio-node --locked --features test-auto-allow && cargo zigbuild --locked --release -p alethio-node --target aarch64-apple-darwin && cargo zigbuild --locked --release -p alethio-node --target x86_64-apple-darwin` (or `cargo check` per P0 row 10) | `test result: ok` on Linux, including `features: a node whose self-test fails advertises neither agents nor leases`, `features: every installed harness is broken with the peer detail when the self-test fails`, `peer: a socket held by a process outside every candidate group is Unknown`; both macOS targets build; the real macOS run is M1 |
| N3 | N | N1 | Probe, status lines and flags. `probe.rs` (§1.4) with `--probe-timeouts`, `max_attempts`, `hello_hold`, the claude-code `session/new` and version range; hello after the hold; `capabilities` frames after a welcome with `capability_updates`, and the reconnect fallback without it; `--status-lines`; `--claude-bin/--node-bin/--harness-dir` overrides; `identity`; `secrets list`; probe homes per attempt under `<data>/tmp`; harness `PATH` with the node runtime's directory first. | `cargo test -p alethio-node --locked --features test-auto-allow --test probe --test status` | `test result: ok`, covering `warm: four fast harnesses are all ready in the hello` (no capabilities frame needed), `a harness whose first initialize sleeps past the first timeout is broken with probe.attempt 1, then ready on attempt 2, and the fake control plane receives a capabilities frame saying ready` (a real ACP stub that sleeps on its first run only), `hello waits at most hello_hold for a hanging harness`, `four slow-first harnesses at once all become ready`, `a harness that exits 1 is spawned exactly max_attempts times, on the backoff schedule, then GaveUp` (clock-checked with a shortened schedule), `after a welcome without capability_updates a transition makes the node reconnect once and the new hello carries ready`, `claude-code with a stub claude --version below the floor is broken Unsupported and never retried`, `hello is sent with starting harnesses when hello_hold passes`, `--claude-bin none makes claude-code not_installed with the detail`, `STATUS lines are the only stdout output and each parses as NodeStatusLine`, `identity prints NOT_ENROLLED then IDENTITY after enroll`, `secrets list prints names and never values`, `no file is created under the system temp dir during serve`, `no probe-* directory survives its attempt` |
| C1 | C | U1 | Scope and viewer. Route table scope column; table-only dispatch (`/repl/*`, `/admin/wipe`, `/a2a/*` as `self` entries); `authenticate` with scope; `403 view_only`; `devices` and `pairing_codes` migration for `viewer`; `DIES_AT_FIRST_CLAIM`; the pairing epoch; `GET /api/pair/state` (loopback only, `code_expires_at`); `MeResponse.scope`; `codes.mjs` CLI with `viewer`. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='scope\|sentinel\|viewer\|epoch\|pair-state'` | `ℹ fail 0`, covering: `every entry point is a ROUTES entry` (a request to a sample path of each former `route()` branch and of each table entry reaches a table entry, and an unknown `/api/`, `/node/`, `/git/`, `/repl/` or `/a2a/` path is a plain 404, never an asset); `every FULL route answers 403 view_only to a viewer, and to a phone a 2xx or a JSON 4xx whose error is a validation error (bad_request, not_found, conflict), never unauthorized, forbidden, view_only, a plain-text 404, 405 or 5xx` (the test walks the exported table with sample params and minimal bodies, so a new route is covered without editing it); `every self route refuses a viewer's and a phone's cookie`; `every VIEW route and the stream answer a viewer with 2xx`; sentinel: `with sentinels seeded (replication secret, node token, A2A token, source and webhook secrets, a pairing code and its hash, a login nonce), no VIEW response body or header and no stream frame of the first 5 s contains any of them, raw, hex or base64`; `with no seal key, POST /api/me/links is 404, /api/login is 400, and a dotted cookie is 401`; `a viewer bootstrap code works on a later launch after an earlier viewer claim, and each viewer code works once`; `a device bootstrap code is refused after the first phone claim even with a fresh hash on a restart`; `a raised pairing epoch revokes every phone and viewer, keeps sessions and nodes, and makes a fresh device bootstrap work; an equal or lower epoch does nothing`; `pair state says unpaired, paired, then locked after the phone is revoked, and is 404 on the lan listener`; `code_expires_at is an hour after the first sight`; `an M4 database upgraded keeps every device full`; `codes.mjs prints entries that the control plane accepts`; and every M4 control-plane test |
| C2 | C | C1 | Capabilities frame. `NodeDO` stores `capabilities` through the hello path; `welcome.capability_updates` for a hello naming `capabilities`; `fake-node.ts` `capabilities()`. | `pnpm --filter @alethio/control-plane test -- --test-name-pattern='capabilities'` | `ℹ fail 0`, covering `a session for a harness that is broken is no_capable_node, and after a capabilities frame saying ready it is placed`, `capabilities from a node replace its harness list in GET /api/nodes`, `a hello without the feature gets no capability_updates field`, `a capabilities frame before hello closes the link` |
| C3 | C | C1 | PWA. View mode; `#view=` and `#pair=<code>`; `HarnessView`; product name from `product.json`; §1.10 (b) items 1 to 3; `view.mjs --desktop` drives a stack with a viewer and a phone. | `pnpm --filter @alethio/web test && node scripts/e2e/view.mjs --screens --settings --session --tree --machines --desktop --design` | `ℹ fail 0`; `OBSERVE view_mode_actions_rendered: 0` (no New task, approval option, cancel, kill or registry edit control in the viewer's DOM on any screen), `OBSERVE approve_on_phone_shown: true`, `OBSERVE view_fragment_claims: viewer`, `OBSERVE pair_fragment_prefills: true`, `OBSERVE harness_view: starting,retrying,ready`, `OBSERVE cut_blocks_without_toggle: 0`, `OBSERVE expanded_fully_visible: true`, `OBSERVE native_controls: accent=<token> color_scheme=light dark select_min_px=44`, `OBSERVE safe_area_bars: <n> of <n> padded` (per P0 row 12), the M4 view lines, PNGs in `.e2e/screens/` |
| D1 | D | U1 (code), N1 and N3 (check) | Shell core. `dirs`, `config`, `sidecar` (pure `step` plus runner on the supervisor thread), `stack` (codes, the two closed environments, `serve_args`, workerd and node specs through `guard`, enroll, the scratch repo, the pairing flow and epoch), `lan` (detection, 15 s re-detection, `.local` host), `claude`, `status` (`run/state.json`), signals, the `try_lock` lock, boot steps. | `cargo test -p alethio-desktop --locked && node apps/desktop/smoke.mjs --dev` | `test result: ok`, covering every `(state, event)` pair of `step`, `backoff follows the policy and resets after 60 s healthy`, `10 crashes in 120 s is Failed`, `3 missed health checks kill and restart workerd`, `boot rerun after a failure at each step converges` (fake sidecars), `RunState never holds a code` (the file is scanned for the code a fake run minted), `a sidecar requested from a thread that then exits keeps running`, `workerd's env is exactly WORKERD_ENV and node's exactly NODE_ENV whatever the shell's environment holds` (the shell run with `ALETHIO_SEAL_KEY`, `ALETHIO_REPL_SECRET`, `ALETHIO_WIPE_UNTIL` and 20 random `ALETHIO_*` set), `serve_args never contains --unsafe-trust-peer-pid or --probe-timeouts for any input`, `ALETHIO_DESKTOP_GATEWAY_TEST_LIMITS accepts only max_calls and max_output_tokens as positive integers, can only add limits, and anything else is ignored with a log line and no flag`, `an address change restarts workerd with the new lan socket and origins`, `no address keeps workerd on loopback only`; then the dev smoke (the shell built in debug against `target/release/alethio-node` and the repo's workerd, under Xvfb): `OK smoke: workerd healthy, node enrolled <node id>, node connected, harnesses ready=<list>, viewer claimed, workerd env=<names> exact, node env=<names> exact, restart workerd ok, restart node ok, pair restart <ms> ms, quit leaves 0 processes, crash leaves 0 processes` (environments and args from `/proc/<pid>/environ` and `cmdline`) |
| D2 | D | D1, C1 | Setup window and IPC. `ui/` page polling `desktop_status`, `ipc.rs` (six commands, each behind `ipc::guard`), `qr.rs`, key form through `secrets set`, Claude block, phone block for every `PhonePairing` variant, Reset pairing with its dialog, LAN switch, `#view` navigation of `main`, navigation lock. | `cargo test -p alethio-desktop --locked && node apps/desktop/smoke.mjs --dev --ui` | `test result: ok`, covering `SetProviderKeyRequest Debug prints <redacted>`, `set_provider_key writes the key only to the child's stdin` (a fake `alethio-node` records argv, env and stdin), `the QR svg decodes to the pairing URL` (decoded with `jsqr` from a rasterized copy), `each command invoked from a mock main window at http://127.0.0.1 and from a setup window off the bundle origin is refused` (`tauri::test::mock_builder`); then the UI smoke through `tauri-driver`: `OK ui: setup shows sidecars and harnesses, key saved for deepseek, key field empty after save, no LAN socket before Pair a phone, phone code and QR shown after it, main window invoke of each command refused, main window refuses navigation to http://example.com` |
| D3 | D | D2, N2, N3 | Bundle and Linux package. `stage.mjs` per `bundle.json` (Node runtime download and SHA-256 check, workerd binary, `pnpm deploy` trees for `codex`, `pi`, `dsh`, `harness-base/claude-code` with every `@anthropic-ai/claude-agent-sdk*` removed, the release node, `cp/`), `claude_sdk.rs` (fetch, integrity, assemble), `build.mjs`, `tauri build --bundles deb`; `smoke.mjs --deb` installs the `.deb` and runs the smoke against the installed app as `alethio-e2e`. | `node scripts/check-disk.mjs --need-gb 5 && node apps/desktop/build.mjs --bundle deb && node scripts/check-bundle.mjs apps/desktop/src-tauri/target-stage/resources --platform linux-x64 && node apps/desktop/smoke.mjs --deb target/release/bundle/deb/*.deb` | `OK bundle: <n> files, <MB> MB, platform=linux-x64, forbidden=0, foreign_arch=0, unlisted_exec=0`; `check-bundle` self-test: a staged copy with a renamed `cli.js`, a renamed `claude` binary and a copied SDK `LICENSE.md` each fails; `OK smoke` as in D1 with `from=/usr/lib/<name>`, `exe check: workerd, node runtime and alethio-node processes run from the installed resources` (read from `/proc/<pid>/exe`), `claude sdk: fetched, integrity ok`, `claude adapter with CLAUDE_CODE_EXECUTABLE unset: fails`, and `claude sdk tampered: refused` (a local registry stand-in serving a modified tarball) |
| M1 | coordinator | N2 | macOS node, arm64 only. `desktop.yml` with the `plan`, `arm64` and `x64` jobs (§5 budget): checkout, pnpm, Node 22.23.4, Rust 1.97, caches, `pnpm install --frozen-lockfile`, `cargo test -p alethio-node --locked --features test-auto-allow`, and `alethio-node serve`'s peer self-test against a stub harness run by the official darwin Node, which calls `local_http` with its session token. Head commit trailer `CI-Arches: arm64`. | `scripts/ci-mac.sh` | `CI_RUN <k>/8 billed=<m>/2000 conclusion=success`; in the arm64 log `test result: ok` for the node suite, `PEER_SELF_TEST verified`, `PEER_NODE_CLIENT bound session=<id>` and `PEER_FOREIGN refused` (the same token used from a process outside the group) |
| M2 | coordinator | M1, D3 | macOS DMG. Both jobs add `node apps/desktop/build.mjs --bundle dmg --target <triple>` (nested Mach-O signed inside-out by `stage.mjs`), `check-bundle.mjs --platform darwin-<arch>`, `codesign --verify --strict --deep`, `node apps/desktop/smoke.mjs --dmg <path>`: mount, copy the `.app`, `xattr -dr com.apple.quarantine`, exec `Contents/MacOS/<binary>` with a `PATH` holding no `claude`, then assert `run/state.json` written by that pid, the main window's page loaded (a `viewer` row appears in `UserDO`'s SQLite with `last_seen` advancing, which only the PWA running in the WKWebView can cause), the same lines as D1, `harness initialize: codex=ok pi=ok dsh=ok` from `scripts/smoke-acp.mjs` run with the bundled Node against the bundled trees, `claude-code=not_installed` with the setup detail, and peer binding of a bundled-Node stub as in M1; then `upload-artifact` (`<name>-<version>-<arch>.dmg`, 7 days, `if-no-files-found: error`); app-data logs uploaded on failure. Head commit trailer `CI-Arches: both`. | `scripts/ci-mac.sh` | `CI_RUN <k>/8 billed=<m>/2000 conclusion=success`; both jobs print `OK bundle … platform=darwin-<arch> … unlisted_exec=0`, `codesign: valid on disk, Signature=adhoc`, the `OK smoke` line with `launch=app page_loaded=yes`; a `sidecars-only` or missing window is a FAIL; `gh run download` leaves both DMGs in `.probe/m5/ci/<id>/` |
| U4 | coordinator | C3, D3, N3, C2 | Acceptance script, §6, with `webdriver.mjs` and `qr.mjs`. | `scripts/e2e-m5.sh`, until two consecutive runs pass | `VERDICT: PASS` on two consecutive runs; in each, `OBSERVE <scenario>.tries` at most 2 for a model-driven scenario and 1 for every other, and at most two retries in all |
| U5 | coordinator | U4, M2 | Regression. | `scripts/e2e-m3.sh`, `scripts/e2e-m2.sh`, `scripts/e2e-m1.sh`, `node scripts/check-disk.mjs --need-gb 6 && scripts/e2e-m4.sh --skip-cf`, then `scripts/test-all.sh` | `VERDICT: PASS` three times; e2e-m4 ends with every non-Cloudflare scenario PASS and the Cloudflare legs `INCONCLUSIVE quota`, as M4 accepted; `ALL GREEN <n> suites`, with the `desktop` suite run (its `SKIP` line is not accepted here) |
| U6 | coordinator | U5 | Docs and cleanup. README (downloading a DMG from Actions; opening an unsigned app: `xattr -dr com.apple.quarantine /Applications/<name>.app`, or right-click Open on macOS 14 and earlier, or System Settings, Privacy and Security, Open Anyway on macOS 15, per P0 M6; the firewall's incoming-connections prompt for workerd when the firewall is on and pairing starts; first run, setting a key and where it is stored, pairing a phone and the plain-HTTP warning, Reset pairing, running a session, where data lives, Claude Code and the SDK fetch, macOS limits, the test-only WebKit environment); `apps/desktop/README.md` rewritten; `ARCHITECTURE.md` decision lines (§8 lists them); `.e2e/` pruned to the latest run per milestone; `.probe/m5/` build outputs removed. | `rg -c '\*\*M5 decision\.\*\*' docs/ARCHITECTURE.md && ! rg -n --fixed-strings Alethio apps/web/src apps/web/public apps/desktop/ui apps/desktop/src-tauri/src && df -h /` | the count equals the number of topics in §8; the second `rg` prints nothing; free space at least what U0 started with minus 3 GB |
| U7 | coordinator | U6, the final M2 run | Push. The final `ci-mac.sh` run is on the exact commit being pushed. | `git diff --cached --name-only \| rg '^(spikes/\|\.probe/\|\.e2e/\|target/)\|node_modules/'`, `git status --porcelain --ignored -- .probe .e2e`, `scripts/secret-scan.sh --cached`, `git diff --cached --stat`, then `git push origin main` | the first command prints nothing; `.probe` and `.e2e` only as ignored; `OK secret-scan: 0 findings in <n> staged files`; the stat lists only paths §2 and the units name; the push exits 0 |

Node contract landed in U0 (signatures fixed; a change goes through the
coordinator):

```rust
// process/mod.rs (N)
pub fn spawn(spec: &LaunchSpec, stderr: Stdio) -> std::io::Result<Spawned>;   // Spawned { child, pgid, start: ProcStart }
pub fn kill_group(pgid: i32);
pub fn group_members(pgid: i32) -> Vec<ProcInfo>;
pub fn is_alive(pid: i32) -> bool;
pub fn reap_orphan(pgid: i32, start: &ProcStart) -> bool;
// process/guard.rs (N)
pub fn run(parent: i32, grace: Duration, program: &OsStr, args: &[OsString]) -> std::process::ExitCode;
// peer/mod.rs (N)
pub fn resolve(peer: SocketAddr, local: SocketAddr, groups: &[(SessionId, i32)]) -> Peer;
pub fn peer_pid(peer: SocketAddr, local: SocketAddr, candidates: &[i32]) -> Option<i32>;
pub fn self_test() -> PeerSupport;
// probe.rs (N)
pub fn start(paths: HarnessPaths, models: Vec<String>, schedule: ProbeSchedule) -> tokio::sync::watch::Receiver<Vec<HarnessInfo>>;
// features.rs (N)
pub fn features(peer: &PeerSupport, mirror: bool) -> Vec<String>;
// status.rs (N)
pub fn emit(line: &NodeStatusLine);
```

`peer_pid` now takes the candidate pids (the session groups' members plus
the trusted pid), so it never scans every process; its only uses stay logs
and `--unsafe-trust-peer-pid`.

**`ci-mac.sh`.** The one lever for macOS runs. It refuses unless the working
tree is clean and the head commit has a `CI-Arches` trailer, applies both
budget limits above, runs the local gates, then `git push -f origin
HEAD:refs/heads/wip/m5` (force only to `wip/m5`; never `main`, never another
branch, never a pull request), finds the run for the pushed SHA, `gh run
watch <id> --exit-status`, `gh run download <id> -D .probe/m5/ci/<id>`, saves
`gh run view <id> --log-failed` on failure, reads the timing endpoint, and
prints `CI_RUN <k>/8 id=<id> sha=<sha> billed=<m>/2000 conclusion=<c>`.
`check-workflow.mjs` fails on any `uses:` not pinned to a 40-hex SHA listed in
`tools.json`, on a job without `timeout-minutes` or with more than 30, on a
missing `concurrency` with `cancel-in-progress: true`, on an `x64` job
without `needs: arm64`, and on any trigger other than `push` to `wip/m5`.

**U7 push steps.** As in M4 U7: a plain fast-forward `git push origin main`;
no force, no `--force-with-lease`, no branch deletion; if `main` moved on the
remote, stop and report. Commits per unit, staging the unit's files by name;
never `git add -A` or `git add .`; `spikes/` is never staged; nothing under
`.probe/`, `.e2e/`, `node_modules/`, `target/` or the staging dir. U7's
first check refuses any of those in the index; the coordinator reads `git
diff --cached --stat` against §2 before the push (no path-list script: cut,
Decisions).


## 6. Acceptance evidence: `scripts/e2e-m5.sh`

One rerunnable script, a thin shell around `scripts/e2e/m5.mjs`, in the shape
of `e2e-m4.sh`. It prints `OBSERVE` lines and ends with `VERDICT:
PASS|FAIL|INCONCLUSIVE <one line>`, and exits non-zero unless PASS. A second
concurrent run exits at once on `.e2e/m5.lock`; at start it deletes older
`.e2e/m5-*` directories. Everything is real: the `.deb` built from the tree
and installed with `apt-get install`, the app started by `tauri-driver` as the
non-root user `alethio-e2e`, WebKitGTK under Xvfb, workerd and the node from
the installed resources, each harness's own process on the bundled Node,
DeepSeek and the npm registry over the network, and a phone-sized Chromium
on the LAN address. No check reads a value the product computed about itself when
an independent source exists: control-plane state is read from workerd's
SQLite files with `node:sqlite` (`lib.mjs` `sqlite`), node state from
`node.sqlite`, processes from `/proc` (`exe`, `cmdline`, `stat`), the desktop's
screen from WebDriver (DOM and screenshots), the QR code with `jsqr` from a
screenshot, the desktop cookie from the webview's cookie store on disk (P0
row 3's path), and files from `find`.

Usage: `scripts/e2e-m5.sh [--only i,f,k,p,v,s,h,c,r,q,w] [--keep] [--no-build]`.
Setup and cleanup always run. The base port is `E2E_M5_PORT` (default 8860:
+1 `tauri-driver`, display `:86`). The app chooses its own control-plane port
(§1.5) and the e2e reads it from `run/state.json`; nothing binds 8790, and the
cleanup kills only processes whose `cmdline` names this run's directory or
that the run started.

**Deterministic first, thin model layer.** Every check on scope, keys,
supervision, orphans, data placement and the probe is deterministic. Model
turns are one Claude Code session with one approved shell command and
one-word turns on Codex, Pi and `dsh`, all on `deepseek-flash`; no
OpenRouter call is made (cut, Decisions). Scenario S and the one-word turns
are **model-driven**.

**Retry policy.** As M4 §6: a model-behavior precondition failure is
`INCONCLUSIVE` for that scenario, retried once with fresh sessions, and never
PASS by itself; every other failure is `FAIL` and not retried; at most one
retry per model-driven scenario and two in all.

**Spend guard.** The app's node runs with `--gateway-test-limits
max_calls=60,max_output_tokens=2048`. The shell reads one value for this,
`ALETHIO_DESKTOP_GATEWAY_TEST_LIMITS`, parses it as `TestLimits` (only
`max_calls` and `max_output_tokens`, positive integers) and passes only
`--gateway-test-limits <canonical value>` through `serve_args`. A limit can
only restrict: without the variable the node has no test limit, so any
accepted value lowers what the node may spend, and anything unparsable is
ignored with a log line. No other `serve` flag can come from the
environment, so a relaunch with a crafted environment cannot add
`--unsafe-trust-peer-pid`; D1's unit tests prove both, and `smoke.mjs`
asserts from `/proc/<pid>/cmdline` that an app started without the variable
passes no such flag. The README lists it as test-only.
`m5.mjs` sums `cost.nanousd` from the events and fails `FAIL spend ceiling`
above 30,000,000 nano-USD for the run ($0.03), and fails if any `model_call`
names provider `openrouter`.

Setup:

1. Build: `pnpm install --frozen-lockfile`, `pnpm -r build`, `cargo build
   --release --locked -p alethio-node`, `check-disk.mjs --need-gb 5`, `node
   apps/desktop/build.mjs --bundle deb`, `check-bundle.mjs` on the staged
   resources. `--no-build` reuses the last `.deb` only when its
   `bundle-manifest.json` matches the tree.
2. `apt-get install -y ./<deb>`; `check-bundle.mjs /usr/lib/<name>/resources
   --platform linux-x64` again on the installed copy, and `find
   /usr/lib/<name> -name claude` is empty (`OBSERVE i.claude_in_bundle: 0`).
3. Fresh run dir `.e2e/m5-<timestamp>/` with `home/` (owned by
   `alethio-e2e`), `phone/`, `n2/`, `screens/`, `logs/`. `XDG_DATA_HOME` is
   `home/Application Data` (a space, as on macOS). The CA bundle is copied
   into the run dir, readable by the user. A `trap` stops what the run
   started and removes the package.
4. Xvfb on `:86` and `tauri-driver --port <+1> --native-driver
   /usr/bin/WebKitWebDriver` as `alethio-e2e`, with P0 row 2's environment,
   `HTTPS_PROXY`, `NO_PROXY` (plus the LAN address), `SSL_CERT_FILE`;
   `tauri-driver`'s and `WebKitWebDriver`'s stdout and stderr go to
   `logs/`, which K and Z scan. `ulimit -c 0` is not set, so a crash would
   leave a core where `/proc/sys/kernel/core_pattern` says, and K scans
   there too.

5. Chromium at 390x844 for the phone, its own profile, the proxy option with
   bypass for `127.0.0.1` and the LAN address.

Scenarios, in order:

**I, install.** Setup 1 and 2. `OBSERVE i.deb_mb`, `i.bundle_files`,
`i.claude_in_bundle: 0`.

**F, first launch without Claude Code.** `PATH` for the app is
`/usr/bin:/bin` (no `claude`). A WebDriver session starts the installed app.
Within 60 s: two processes run from `/usr/lib/<name>/resources/bin/{workerd,
alethio-node}` (`/proc/<pid>/exe`), each under a `guard` whose parent is the
shell; `GET http://127.0.0.1:<port>/healthz` is `ok`; the `UserDO` SQLite has
exactly one unrevoked `node` device whose id equals `node.sqlite`'s identity,
and the node's `last_seen` is under 20 s old; harnesses in the `UserDO`
projection: `codex`, `pi`, `dsh` `ready`, `claude-code` `not_installed` with
the detail. The setup window shows `claude-missing` with the install line and
`harness[data-id=claude-code][data-view=not_installed]`. The harness processes
seen during probes run `/usr/lib/<name>/resources/node/bin/node`. Closed
environments: the variable names in workerd's and the node's
`/proc/<pid>/environ` equal `WORKERD_ENV` and `NODE_ENV` (§1.2) exactly,
neither holds `ALETHIO_SEAL_KEY`, `ALETHIO_REPL_SECRET` or any `ALETHIO_CP_*`,
and their `cmdline` holds no code, key or token (checked against the
values the run knows). No LAN socket: `ss -ltnp` shows workerd listening
only on `127.0.0.1:<port>`. Warm hello: the first `nodes` projection row
for this node already lists `codex`, `pi`, `dsh` `ready` (no `starting`
phase recorded by the 1 s poll). `OBSERVE f.sidecars`, `f.node`,
`f.harnesses`, `f.claude: missing`, `f.env_exact: workerd,node`,
`f.lan_closed: true`, `f.ready_at_hello: codex,pi,dsh`.

**K, keys.** In the setup window: provider `deepseek`, key `proxy-injected`,
Save; provider `openrouter`, the value of `OPENROUTER_API_KEY` typed through
WebDriver (never printed; the e2e reads it from its environment and passes it
only in the WebDriver request body to loopback; P0 row 8's sentinel if
absent), Save. During each Save a 5 ms `/proc` poll looks for the
`alethio-node secrets set` child and, when it catches it, reads its
`environ` and `cmdline` (D2's fake-node test is the deterministic proof;
this one is recorded as `k.child_seen`). Checks: both `key-saved` rows; the
input is empty; `node.sqlite` has `provider/deepseek` and
`provider/openrouter`; modes: `node.sqlite`, `-wal`, `-shm` 0600 and every
`AppDirs` directory 0700; a scan for the OpenRouter key's exact bytes, its
base64 and its hex over every file under `home/`, the run's `logs/`
(the shell's, the sidecars', `tauri-driver`'s and `WebKitWebDriver`'s
output), `/usr/lib/<name>`, the e2e's own log, every file under `/tmp` and
`/var/tmp` newer than the run, the core-dump directory, `journalctl
--since <run start>` when journald runs (else `k.journal: none`), and swap
when `swapon --show` lists any (else `k.swap: none`) finds it only in
`node.sqlite`, `node.sqlite-wal` and `node.sqlite-shm`, and inside
`node.sqlite` only in the `secrets` table (by SQL). Then, with a harness
probe or session alive, every harness process's `/proc/<pid>/environ` holds
only the launch profile's variables, and none of the key, any `ALETHIO_*`
value, the desktop cookie or the node token. `OBSERVE k.keys_set:
deepseek,openrouter`, `k.key_hits_outside_secrets: 0`, `k.modes: ok`,
`k.child_seen`, `k.harness_env_clean: true`.

**P, phone pairing.** The setup window shows `pair-phone`; WebDriver clicks
it. Within 5 s workerd has a new pid listening on `<LAN address>:<port>` too
(`ss -ltnp`), and `phone-code` and `phone-qr` show. The setup window's
`phone-qr` is screenshotted through WebDriver and decoded with `jsqr`; the
text must equal `phone-url` and be `http://<LAN address>:<port>/#pair=<16
digits>`, with the LAN address equal to `lib.mjs` `lanAddress()`. `GET
/api/pair/state` from the LAN address is 404. The phone opens that URL; the
Pair screen shows the code filled in; the phone taps Pair. Checks: `UserDO`
has one unrevoked `device` kind and one unrevoked `viewer` kind, the
viewer's `last_seen` advancing (the desktop's polls); `GET /api/pair/state`
on loopback says `paired`; the setup window shows `phone-paired` within 5 s;
the desktop's main window has `data-scope="view"`. `OBSERVE
p.qr_url_matches: true`, `p.phone_via: lan`, `p.viewer: 1`,
`p.lan_opened_on_click: true`, `p.pair_state_on_lan: 404`.

**V, view-only by the server.** As `alethio-e2e`, read the `alethio_device`
cookie for the control-plane host from the webview's cookie store under
`home/` (P0 row 3's path and format), as an agent could. With that cookie and
an allowed `Origin`, each of these answers `403 {"error":"view_only"}`:
`POST /api/sessions`, `POST /api/sessions/<s>/approvals`, `POST
…/cancel`, `POST /api/trees/<s>/kill`, `POST /api/pair/codes` for each of
`device`, `node` and `viewer`, `PUT /api/registry/items/skill/x`, `POST
/api/me/links`, `POST /api/a2a/endpoints/x/tokens`, `GET /api/replication`;
and `GET /api/sessions`, `GET /api/nodes` and the stream answer 2xx. The
same `POST /api/pair/codes {kind: "viewer"}` with the phone's cookie answers
200 (the check is not vacuous). The agent's other route to a phone
credential is closed: workerd's `/proc/<pid>/environ` holds no
`ALETHIO_SEAL_KEY`, and a dotted cookie built for the phone's
`device:<ulid>` (read from `UserDO`'s SQLite) with a guessed key answers 401.
In the main window, `window.__TAURI_INTERNALS__?.invoke` is absent or
rejects each of the six commands. `OBSERVE v.full_routes_refused: <n>/<n>`,
`v.view_routes_served: <m>/<m>`, `v.phone_control: 200`,
`v.forged_cookie: 401`, `v.main_ipc: none`.

**S, a session from the phone (model-driven).** The WebDriver session ends;
the app relaunches with `/opt/node22/bin` on `PATH`. Checks on relaunch: the
same node id, no new node device, the same viewer (no new viewer row: the
cookie survived), `claude-found` shows the path, `claude-sdk[data-state=ready]`
within 60 s (the tarball fetched from the npm registry, its sha512 checked;
`<app-data>/harness/claude-code/node_modules/@anthropic-ai/claude-agent-sdk/package.json`
names the pinned version), and `claude-code` `ready` in the `UserDO`
projection, which now means `session/new` started `claude` (§1.4). From the phone, New task:
Claude Code, `deepseek-flash`, repo `scratch`, floor `per_tool`, prompt "Run
the shell command `echo m5-ok > m5.txt`, then reply DONE." Precondition: an
`approval_request` event arrives within 120 s. The e2e first posts an
approval with the desktop's cookie (403 `view_only`; no `approval` event
follows in 5 s). The desktop's main window, navigated to the session, shows
the request with `approve-on-phone` and no approval option. The phone taps
Allow. Checks: the session ends `completed`; `m5.txt` with `m5-ok` is in the
session's worktree under `home/Application Data/<id>/work/`; the desktop's
window shows the final message; every `model_call` has `outcome: ok` and a
price. Then one-word turns ("Reply with the single word OK.") on `codex`,
`pi` and `dsh` at floor `none`, created by the phone, each `completed` with
one `ok` model call. `OBSERVE s.claude_sdk: fetched`, `s.claude_session`,
`s.desktop_approve: 403`, `s.turns: codex=ok,pi=ok,dsh=ok`, `s.nanousd`.

**H, probe cold start (carry-over a).** The phone mints a node code (`POST
/api/pair/codes {kind: "node"}` from the page). As `alethio-e2e`, the
installed `alethio-node` enrolls a second node `h2` (data in `n2/`) with the
bundled Node and harness dir. Mode by P0 row 9: **cold**, when dropping the
page cache is allowed, drops it and serves `h2` with the default schedule,
so the first probes run against a cold disk, the real carry-over condition;
**stand-in**, otherwise, serves with `--probe-timeouts 1,30000` so every
harness's first `initialize` times out (this proves the retry and report
path, not a cold disk, and is labelled so). In both modes `--harness-proxy-env
drop`. Checks from `UserDO` SQLite every 1 s: `h2`'s `codex`, `pi` and `dsh`
end `ready` within 90 s with `h2`'s process the same pid throughout (no
restart); in stand-in mode each is first `broken` with `probe.attempt` 1; in
cold mode the hold and the cold times are recorded per harness, and any
harness that missed the hello shows the `capabilities` transition; `GET
/api/nodes` from the phone agrees; a session placed on `h2` for `codex`
after that is accepted (create answers 200, no model turn). Then `h2` is
stopped. `OBSERVE h.mode: cold|stand-in`, `h.first`, `h.ready_after_ms`,
`h.node_restarts: 0`.

**C, crash and restart.** `kill -9` workerd: a new workerd pid within 10 s,
`/healthz` ok, the node's `last_seen` fresh again within 30 s, the desktop's
main window shows the session list again (WebDriver) and the phone's view
reconnects. `kill -9` the node: a new node pid within 10 s, its link back,
and no harness process of the old node alive (`/proc`). `OBSERVE
c.workerd_back_ms`, `c.node_back_ms`, `c.orphans: 0`.

**R, reset pairing (lost phone).** In the setup window, **Reset pairing**,
then the in-page confirmation. Checks: `desktop.json`'s `pairing_epoch` is
one higher; within 10 s every `device` and `viewer` row in `UserDO` has
`revoked_at` set, while the sessions of S and the node are unchanged; the
phone's next `GET /api/me` is 401; the main window claims a new viewer
(one new unrevoked `viewer` row) and shows the session list; a new phone code
and QR show; the phone pairs again with it and sees S's sessions. `OBSERVE
r.revoked`, `r.sessions_kept: true`, `r.repaired: true`.

**Q, quit and crash of the shell.** Quit through the app menu (WebDriver ends
the session): within 10 s no process exists whose `exe` is under
`/usr/lib/<name>` or whose `cmdline` names `home/`, other than Xvfb,
`tauri-driver` and `WebKitWebDriver`, and no member of any process group that
`node.sqlite` recorded is alive. Relaunch, wait for healthy, then `kill -9`
the shell: the same check within 10 s. Then every new file under `home/` is
inside P0 row 4's `ALLOWED_DIRS`, and `/tmp` has no new file owned by
`alethio-e2e` except X sockets. `OBSERVE q.after_quit: 0`, `q.after_crash: 0`,
`q.files_outside_app_data: 0`.

**W, design follow-ups.** `node scripts/e2e/view.mjs --design` against this
run's control plane with the phone's cookie, and in the desktop's main
window through WebDriver the same checks for the view-mode screens.
`OBSERVE w.cut_blocks_without_toggle: 0`, `w.safe_area_bars`,
`w.native_controls`, `w.hint: CUT`.

**Z, cleanup.** The secret scan (`secret-scan.sh`) over the run dir, the
app's logs, the driver logs and the e2e log: 0 findings. `apt-get remove`
the package. Stop Xvfb, `tauri-driver` and Chromium. `OBSERVE z.removed:
true`.

Observations printed: `OBSERVE <scenario>.tries` and the per-scenario lines
above, `total_nanousd`, `openrouter_calls: 0`.


Per-package tests added to `scripts/test-all.sh`:

| Package | Command | Covers |
|---|---|---|
| `packages/protocol` | `scripts/protocol-check.sh` | §1 shapes and M4 compatibility |
| `apps/control-plane` | `pnpm --filter @alethio/control-plane test` | scope over every entry point, the sentinel scan, viewer, bootstrap rule, epoch, pair state, capabilities frame |
| `apps/node` | `cargo test --locked -q --features alethio-node/test-auto-allow` | guard, shutdown, probe, status lines, features, portable peer and process tests |
| `apps/desktop` | `cargo test -p alethio-desktop --locked -q` when `pkg-config --exists webkit2gtk-4.1`, else `SKIP desktop: webkit2gtk-4.1 missing` | sidecar transitions, boot convergence, closed environments, `serve_args`, test-limit parsing, IPC guard and key path, QR |
| `apps/web` | `pnpm --filter @alethio/web test`, `node scripts/e2e/view.mjs … --desktop --design` | view mode, fragments, design follow-ups |
| scripts | the product-name `rg` line, `node scripts/check-workflow.mjs`, `node scripts/check-bundle.mjs --self-test` | the name in one place, the workflow's pins and budget rules, the bundle checker catching renamed Anthropic files |

`test-all.sh` still makes no model calls and never triggers a macOS run.
`m5-probe.mjs` and `e2e-m5.sh` are the only M5 scripts that spend tokens;
`ci-mac.sh` is the only one that pushes.

## 7. Feature playbook trail

| Step | Status for M5 |
|---|---|
| 1. `how` over the affected subsystem | Done in this plan from §2 to §6.2, §10 to §12 of the architecture doc, `apps/desktop/README.md`, M1 §3 and §9, M4 and its P0, and the code: the route table and `authenticate` in `index.ts`, `UserDO` devices and bootstrap codes, `dev/codes.ts`, `NodeDO` capabilities, `process.rs`, `peer.rs`, `local_http.rs`'s refusal of unknown peers, `launch.rs` `harness_infos`, `main.rs` features, the harness trees and their platform packages, the PWA's fragments and CSS. |
| 2. `architect` for parallel design exploration | Alternatives weighed in this plan: desktop scope (view, view plus create, full after isolation; §3), viewer bootstrap (env code each launch, shell-held cookie injection, a pairing ticket; the env code reuses M1's path and puts the cookie in the webview where it is used), shell code generation (bundled `codes.mjs` over a Rust PBKDF2 copy), parent death on macOS (guard over polling `getppid` in each child), capability updates (a frame gated by `welcome` over a reconnect to resend hello), universal DMG (per arch, because Codex ships one binary per arch). P0 is the exploration for facts only running can settle. |
| 3. Throughput checkpoint | §5. |
| 4. Delegate code-writing | Coordinator for P0 to U1; builders N, C, D; coordinator for M1, M2, U4 to U7. |
| 5. Verify on the matching surface | §6 on the installed `.deb` with WebKitGTK and a phone Chromium; the macOS DMG launched on the runner (M2). |
| 6. Small, ordered commits | One commit per green unit, staged by explicit path. |
| 7. `interrogate` if contested | One critique round applied (revision 2): accepted points changed §1 to §6; rejected or narrowed points are in **Decisions**. Still contested: fetching the Claude Agent SDK at run time instead of shipping it (an operator call, §8). |
| 8. Opening a PR | Replaced by the U7 push, as the user asked. |

## 8. Open decisions

- **Desktop approvals.** They need harness isolation (a separate OS user or
  a sandbox), entry condition 1 of `apps/desktop/README.md`. Until then the
  phone is required for any action.
- **Signing.** Ad hoc only. Developer ID signing and notarization remove the
  quarantine step and need an Apple account and secrets in CI.
- **Universal DMG.** Per-arch DMGs now. A universal app needs both Codex
  binaries (about 0.8 GB) or a download of Codex on first launch.
- **Updates.** None; a new version is a new DMG.
- **Phone reach.** Plain HTTP on the LAN, opened only when the person asks
  to pair, with the warning. Tailscale or a Cloudflare replica (M4) stays §13
  question 6.
- **Lost phone.** **Reset pairing** (§1.3) revokes every phone and viewer and
  opens a new device code, keeping sessions. It needs the desktop's setup
  window, so it is as strong as the person's control of the desktop.
- **Claude Agent SDK distribution.** Default applied: not shipped, fetched at
  first use from the npm registry and checked against the pinned sha512,
  because its `LICENSE.md` carries the same Anthropic terms as the CLI. The
  cost is a network fetch on first use and one more failure state. If the
  user decides the SDK may ship, `bundle.json` moves it into the bundled
  tree and `forbidden_text` drops the line; nothing else changes.
- **Port.** Chosen at first launch and kept, because the phone's saved URL
  depends on it. If another program takes it later, the shell says so and
  does not move.
- **Login shell probing** for `claude` runs the user's shell startup files
  once per launch (5 s cap). A setting for an explicit path would avoid it.
- **macOS agent trees** rest on the peer self-test and the node suite on the
  runner, with no model-driven run on macOS.
- **Computer use (M6)** must not capture the setup window while it shows a
  phone code.

Decision lines U6 writes into `ARCHITECTURE.md` (U6's `rg -c` counts one
`**M5 decision.**` line per topic, 11 topics): the desktop's view scope
enforced by the route table as the only dispatch, and why it does not create
sessions (§10); workerd's closed environment with no signing material, so no
login links in the desktop (§10); the viewer kind, the single-use bootstrap
rule, the phone code only in the setup window, LAN opened only to pair (§10);
the pairing epoch and Reset pairing (§10); sidecars under `guard` without
PDEATHSIG, restart policy and app-data layout (§3, §5); `libproc` peer
binding on macOS failing closed, and the features table (§5, §10); the
harness probe's hold, retries, cap and the `capabilities` frame (§5); no
Claude Code CLI and no Claude Agent SDK in the bundle, the SDK fetched at
first use, the user's `claude` through the gateway (§6.2); provider keys on
disk readable by same-user agents, carried from M2 (§10); a `.deb` on Linux
and per-arch ad hoc signed DMGs from Actions under a run and minute budget
(§12); the product name in `product.json` (§11).


## Decisions

Revision 2 answers a 20-point critique. Points 1, 3, 6, 7, 9 to 13, 16, 17
and 19 are accepted as written and applied in §1 to §6. The points below are
rejected in part, each with its reason; the rest of each is applied.

- **2, "the stream, login, claim and git paths are handled outside
  `route()`".** Rejected as fact: they are table entries (`index.ts`,
  `git/routes.ts`). The real out-of-table branches (`/repl/*`,
  `/admin/wipe`, `/a2a/*`, assets) move into the table, and the stricter phone
  assertion is applied.
- **4, "every LAN client lands in the shared `local` bucket".** Rejected as
  fact: M3 dropped `claim_attempts`, and `Gate` keys claims on the listener
  plus the socket peer address workerd reports. LAN off by default and a
  loopback-only `/api/pair/state` are applied.
- **5, "§1.3 changes the bootstrap TTL to 10 minutes".** Not a change but an
  error in revision 1: the bootstrap TTL stays M1 §3.5's hour, counted from
  first sight.
- **8, "use polling `watch_parent` for every spawn".** Applied to the guard.
  Harness spawns keep `PR_SET_PDEATHSIG` on Linux, because they come only
  from tokio worker threads, as `process.rs` documents and M1 tests.
- **14, "`ci-mac.sh` should count `workflow_dispatch`".** Counted, but not
  used as a trigger: `workflow_dispatch` needs the workflow on the default
  branch, which M5 cannot push before it is done.
- **15, "P0 row 9 may not be allowed".** It already has an allowed fallback.
  Scenario H now names its mode (`cold` or `stand-in`) instead of claiming a
  cold start it did not run.
- **18, "cut UDP LAN detection and `product.json`".** Kept. The UDP
  `connect` is ten lines of std with no dependency. `product.json` is the one
  place the user asked for; only its checker script is cut, replaced by an
  `rg` line. Cut as asked: `check-lock-age.mjs`, `check-decisions.mjs`,
  `check-staged.mjs`, the OpenRouter model turn and viewer-claim revocation.
- **20, "add `cargo check --target x86_64-pc-windows-gnu`".** Rejected for
  the node: it uses `nix` and Unix `CommandExt` since M1, so this is porting
  work, and the Goal narrows the claim instead. The desktop crate gets the
  check if P0 row 16 passes. The shell's lock moves to portable
  `File::try_lock`.

### Finish round

- **The DMG is packed by `apps/desktop/pack-dmg.sh`, not Tauri's DMG
  bundler.** Runs 6 to 8 measured the step: the cargo build of the shell took
  82 to 85 s, and `bundle_dmg.sh` took 193 s, 612 s and over 767 s (the 15
  minute timeout of run 8) for the same 59,000-file app. The bundler writes a
  read-write image, mounts it, and converts it with zlib level 9. `pack-dmg.sh`
  makes the image from a folder in one `hdiutil create` with LZFSE (`ULFO`),
  holding the app and an `Applications` link, and prints the seconds of each
  phase. With `CI=true` the bundler already skipped its Finder layout, so the
  DMG loses nothing a user sees. `build.mjs --bundle dmg` is the app plus
  `pack-dmg.sh`; CI runs them as two steps with their own timeouts.
- **The two macOS jobs run side by side.** The plan's `needs: arm64` saved
  Intel minutes when arm64 failed. In the finish round the binding limit is
  pushes (three), not minutes, and x64 had never run, so one push now reports
  both. In each job the node suite and the app build both run once the node
  is built, so one failing does not hide the other.
- **The node suite runs in release, on arm64 only.** It shares every
  dependency with `cargo build --release -p alethio-node` (the only
  dev-dependency is `tempfile`), so only the node's own test targets compile
  (73 s on arm64 in run 9). Nothing in the node depends on debug assertions;
  Linux runs the suite both ways. Its build replaces
  `target/release/alethio-node` with a `test-auto-allow` one, so it runs after
  the app is checked, and `stage.mjs` refuses that build. On Intel the same
  build took 533 s; the suite passed there in run 9 apart from a log-only
  `peer_pid` assertion, now Linux-only like its twin.
- **Timeouts follow run 9's measurements.** The Intel runner compiled the node
  in 354 s against arm64's 76 s and had not finished the shell after 630 s, so
  `x64` gets 38 minutes (Build the app 24) and `arm64` 22, which keeps a
  run's worst case at 600 billed minutes; `ci-mac.sh` now reads each job's own
  timeout for the worst case, and `ci.timeout_minutes_max` is 38. Pack the
  DMG took 113 s on arm64 in run 9 (100 s in `hdiutil create`), against 193 to
  over 767 s for `bundle_dmg.sh`.
- **The cancel of a hand-off is a stage the alarm runs** (M4 carry-over).
  See M4-PLAN's open items: each stage records the objects already through
  it, so a user with more than `CALLS_PER_STEP` objects can hand off.
- **Runs 9 and 10.** Run 10 (42386589748, 9e6cab7) passed on both arches:
  each DMG built, ad hoc signed, uploaded, and `smoke-app.mjs` on the app
  copied out of it saw workerd healthy, the node enrolled and connected, and
  codex, pi and dsh answer ACP `initialize`. Measured, in seconds: arm64 job
  1,194 of its 1,320 (node 33 on the restored cache, app 101, pack 769, check
  99, node suite 129); x64 job 2,198 of 2,280 (node 392, app 1,012, pack 177,
  check 263, cache save 108). `hdiutil create` alone took 100 s on arm64 in
  run 9 (Spotlight off) and 755 s in run 10 (on), and 136 s on x64 (on), so the
  packing time varies by up to 7 times on the same runner; both jobs finished
  with under 2 minutes to spare. A next round should first try Spotlight off
  again, now that the smoke no longer depends on it, and x64 starts from the
  cargo cache run 10 saved. Run 9's arm64 smoke failure (the app wrote no data
  folder within 90 s) did not recur once the app was again copied under
  `RUNNER_TEMP` and Spotlight left on; which of the two mattered is not known.

- **The M5 e2e-m4 regressions, against 49c9b90** (an A/B of full runs with
  Cloudflare). 8dd9e37's stages had two faults. A step asked the first 39
  objects its stage had not passed, every step, so while those could not pass
  the rest were never asked (`repl-handoff-many` now checks every object gets
  asked). Assume cost three calls an object, so a step assumed 13 objects:
  m.migrate's handoff_ms was 4.1 to 4.3 s at M5 against 2.3 to 3.3 s at
  49c9b90, one more 1.5 s tick for 21 objects, and 3.1 s once assume was one
  call again. A hand-off's status now names every object a stage waits for
  with its last reply or error, and `last_handoff.cancel` records why a
  hand-off was cancelled; the fence stall of the earlier run 3 (cancelled
  after 40.6 s) did not recur, so which object it waited for is not known.
  Cloudflare's edge answered some requests 503 with `proxy-status:
  Cloudflare-Proxy;error=destination_unavailable` and an HTML page (app.js,
  /api/replication, snapshot reads): the PWA now asks GET /api/me again with a
  backoff before its offline screen, leaves that screen when the control
  plane answers, and reloads when its bundle does not arrive; e2e-m4 compares
  digests up to three times. h.write_pause_ms used to miss the pause still
  open when it was read (1.0 s at 49c9b90 for hand-offs of 6 to 10 s); read
  after the writer's next ack it was 14.4 s at 49c9b90. Failures that also
  showed at 49c9b90 and were left: F's wait for every parked command, where
  two swarms created on local just before F's partition stay deposed with
  their whole log parked, because their copies on Cloudflare were never
  written (M4's "orphans on a deposed primary").
