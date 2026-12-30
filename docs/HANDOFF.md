# Handoff: current state and how to resume

Updated 2026-12-30. Read this first, then `CLAUDE.md`, `README.md` and
`docs/ARCHITECTURE.md`. The first version (2026-11-08) moved the work from a
cloud session to the user's Mac.

## 1. Where things stand

| Milestone | State | Where |
|---|---|---|
| M0 spikes | Done; all 5 pass. | `spikes/`, results in ARCHITECTURE §12 |
| M1 vertical slice | Done, verified. | `main` |
| M2 one config, every harness | Done, verified. | `main` |
| M3 agent graph, A2A | Done, verified. | `main` |
| M4 run anywhere | Done, verified (five fix rounds; see §5). | `main` |
| M5 desktop app | Done, verified on Linux and macOS (arm64 and x64). | `main` |
| M5.1 every device a full client | Done, verified (§2). | `main`, PR 1 |
| **M5.2 your own logins** | **Phase 1 merged. Hermetic acceptance passed; the formal live ChatGPT rows are open (§2).** Phases 2 and 3 are draft plans. | `main`, PR 5; `docs/M5.2-PLAN.md`, `docs/M5.2-P0.md`, `docs/M5.2-PHASE2-PLAN.md`, `docs/M5.2-PHASE3-PLAN.md` |
| M5.3 light and ARM | Agreed, no plan written (§4). | |
| M6 computer use | Plan written, not started. | `docs/M6-PLAN.md` |
| M7 high-level mode | Not planned yet. | ARCHITECTURE §9 |

Merged after M5.2 Phase 1, outside the milestone list:

| What | PR | Design |
|---|---|---|
| Task and Settings screens, API helpers under a spending cap | 4 | `.audit/` |
| Rótulo design system: three appearances, icons, one size scale | 6 to 9, 14 | `design/rotulo/` |
| Claude plan for Claude Code, through Claude Code's own sign-in | 10 | `docs/CLAUDE-PLAN-LOGIN.md` |
| Optional Connect Cloudflare: extra agents on the user's own account | 11 | `docs/CLOUDFLARE-COMPUTE.md` |
| OpenCode as a fifth harness, on API keys only | 12 | ARCHITECTURE §6 |
| Every `test-all.sh` suite that runs on macOS passes | 15 | |

**Remote machines** (`docs/REMOTE-MACHINES-PLAN.md`) is the work in progress,
outside the milestone list. Its goal: an agent can send part of its work to
another computer that holds no model key and no login, and the work comes back.

Step 1 is done. `scripts/e2e-remote.sh` passes on two machines, with the scripted
model and with DeepSeek (`--live`):

- A repo-backed child's work is pushed before its result reaches the parent.
  The parent reads the branch and commit, or `work not returned: <reason>`.
- A machine's token reaches only the repos of its own current sessions, and
  only the home machine can import or move trunk.
- Remove machine refuses the token at once, closes the link, fails every live
  session there and tells their parents.

Next: step 2, a task on a local folder can use other machines, with the result
reviewed back into the folder; step 3, adding a machine over SSH, with model
keys kept on the user's computer behind a proxy; step 4, EC2 start and stop.

The rule from the user: run each milestone with `/pstack:poteto-mode`, and
push to `main` only what is done and tested.

### Branches

- `main`: verified work only.
- `ccr-13858f7b-mdhyji`: the second cut of the preview video, not merged.
- The old `wip/*` and `docs/*` branches are gone from GitHub. A clone may still
  show stale copies until `git fetch --prune`. `scripts/ci-mac.sh` creates
  `wip/m5` again when it runs.

### License and releases

The project is under Apache-2.0 (`LICENSE`, `NOTICE`). "Alethio" is a working
name (§5, Other).

Pushing a tag `v<version>` runs `.github/workflows/release.yml`. It builds the
two macOS DMGs and the Linux `.deb`, checks them, and creates a **draft**
prerelease. A person publishes the draft. `apps/desktop/README.md` has the
steps.

With the five Apple repository secrets set (they were added on 2026-12-29), the
workflow signs the macOS app and DMG with a Developer ID and notarizes them.
With none set it builds ad hoc. `apps/desktop/README.md` names the secrets.

## 2. Open acceptance work

**M5.2 Phase 1, live.** `docs/M5.2-P0.md` has G1 as `GO_GAP provisional`. The
user signs in to ChatGPT in the desktop app, then rows L1 to L6, U4L, U5 and U6
of `docs/M5.2-PLAN.md` run. No record of them passing exists. One real task did
finish on the user's ChatGPT subscription, with a DeepSeek helper (PR 4), so the
path works at least once. The user also still answers T1's other-tools clause
and the 13 standing GAPs.

**M5.1.** Accepted with one gap the user was told about,
`a.secret_service_at_rest`: any program of the same user can read the Secret
Service item while the app is not running. That is the OS store's model.

## 3. Working on a local machine

### Keys

The cloud session's proxy injected keys; a local machine has no proxy. Set real
keys as environment variables and log in to GitHub:

- `DEEPSEEK_API_KEY` (and the variables each tool reads, see CLAUDE.md),
  `OPENROUTER_API_KEY`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
- `gh auth login`.

The e2e scripts read `DEEPSEEK_API_KEY` and `CLOUDFLARE_API_TOKEN` and fall
back to `proxy-injected` only when they are unset. Never print or commit a
key.

### What runs where

- **On the Mac:** the builds, the PWA and control-plane test suites, the node
  suite (`cargo test -p alethio-node --features test-auto-allow`; the macOS CI
  ran it green), and the DMG (the same steps as CI, no Actions minutes):

  ```sh
  pnpm install --frozen-lockfile
  pnpm --filter @alethio/web build && pnpm --filter @alethio/control-plane build
  cargo build --release --locked -p alethio-node
  node apps/desktop/build.mjs --bundle app
  apps/desktop/pack-dmg.sh <path to Alethio.app> <out.dmg>
  scripts/ci-mac-check.sh <out.dmg> darwin-arm64 <log dir>
  ```

  Check `desktop.yml` for the exact app path. `ci-mac-check.sh` checks the
  bundle and the signature and smoke-tests the app (control plane healthy,
  node enrolled and connected, harnesses answer ACP initialize, quit and
  crash leave no processes).
- **Needs Linux:** `e2e-remote.sh` (two machines through Docker, as an ordinary
  user) and the acceptance scripts `e2e-m1` to `e2e-m5.1` (Xvfb, the
  `.deb`, `/proc`, Docker, a second Unix user, bind mounts) and parts of
  `test-all.sh`. They run on the Evo X2 inside a privileged Ubuntu 24.04
  container: `scripts/linux-box/run.sh -- scripts/e2e-m5.1.sh` with
  `DOCKER_HOST` pointing at the Evo's forwarded Docker socket (the top of
  `run.sh` has the `ssh -L` line). Rosetta cannot run the desktop runs.

### Actions budget

macOS minutes are free on standard runners now that the repository is public.
`scripts/ci-mac.sh` still counts them at the private 10x rate and refuses a push
over its limits (`ci` in `scripts/e2e/tools.json`: 40 runs, 20,000 minutes,
raised with the user's OK on 2026-12-30). `release.yml` has no such limit.

## 4. Roadmap (agreed with the user, recorded in ARCHITECTURE §12)

1. **M5.2** your own logins: the live rows (§2), then Phase 2 (a sandbox that
   lets the ChatGPT and Claude plans run on one Mac) and Phase 3 (OpenCode on
   the ChatGPT plan).
2. **M5.3 light and ARM:** a headless install of the node and workerd as a
   service (systemd, launchd); linux-arm64 builds; a client-only desktop mode
   that connects to a remote control plane instead of running sidecars;
   memory-based session limits per machine; ARM acceptance under emulation
   plus real hardware. workerd has no 32-bit ARM build, so a Pi needs a
   64-bit OS.
3. **M6** computer use in a sandbox, host by opt-in (`docs/M6-PLAN.md`,
   revision 2; it was renumbered from M5).
4. **M7** high-level mode with recipes.

User's device test order: Mac Pro (full local desktop) first, then the AMD
Evo X2 128 GB Linux box (always-on home node, multi-machine), then a MacBook
Air 8 GB (light client and low-memory local run). No ARM Linux hardware yet.

Open question for the user: for travel, is the control plane on Cloudflare
the default, or a home machine reached through Tailscale (ARCHITECTURE §13
question 6)?

## 5. Open items

**From M4 (recorded in `docs/M4-PLAN.md` open items):**

- After a force-promote, objects created on the old primary just before it,
  whose copies on the new primary were never written, stay deposed with their
  log parked and are never re-sent. Needs a design decision.
- Cloudflare's edge sometimes answers 503 `destination_unavailable` (a
  platform fault). The PWA now retries; any other single page load in
  `e2e-m4` can still fail a run.
- A replica bound to an old set cannot be force-promoted while the wiped old
  primary still answers `hello`. The set id is not secret (shared-secret
  trust boundary). A request to a never-existed object instantiates its DO
  before the `wrong_set` refusal.
- The hand-off fence stall seen once in M5 was not reproduced; hand-off
  status now names each waiting object and its last reply.

**From M5:**

- The Linux `.deb` carries `.probe` copies inside the `dsh` tree (bloat).
- The x64 macOS job does not run the node suite.
- The viewer bootstrap code stays claimable for its hour after first sight
  (M5.1 should make this moot).
- `e2e-m5` and `e2e-m5.1` cannot run from a mode-700 directory and need
  `.probe/m5/tools/bin/tauri-driver` (README has the `cargo install` line).

**From M5.1:**

- After a `kill -9` of the shell and a reclaim with a phone code, the crashed
  shell's old `desktop` row stays unrevoked: e2e-m5.1 Q observes
  `q.unrevoked_desktop_rows: 2`. Recorded, not fixed. Related: the shell
  writes its credential state back only on a clean quit, so SIGKILL, SIGHUP
  or logout leave that row behind too.
- Low findings from the code review, not fixed: the quit-time write-back can
  race a code claim or a switch to view-only (`cred_run` is not held in
  quit); `mint_and_claim` treats an expired code as a dead bootstrap; the
  `ipc.rs` test does not use the real `cp://` main window; `scanFor` skips
  unreadable or large files silently; the phone-only setting does not stop
  creating a session with no approval floor (deliberate, plan §8);
  `tests/features.rs` fails without `--features test-auto-allow`.
- Resend keys are now per write, so a client retrying `subscribe` or
  `createRepo` after a lost reply makes a second write; both look
  idempotent, not checked one by one.
- macOS: the Keychain may prompt again after an update (ad-hoc signature,
  new cdhash); whether WKWebView sends loopback through a system proxy has
  not been checked (Linux webviews use no proxy, `2fc698a`).

**From M5.2 and after (PRs 5 to 15):**

- Replica-side `UserDO`s wake every 1 to 3 ticks forever, a real Cloudflare
  cost. Needs its own review.
- The ChatGPT and Claude plans cannot be on at the same time on one Mac: Claude
  Code's login needs the Keychain, which the ChatGPT sandbox denies. Phase 2.
- While no ChatGPT grant is on, harness sessions run without a sandbox, so an
  agent could run the user's `claude` itself (`docs/CLAUDE-PLAN-LOGIN.md` §7).
- On Linux every login stays `no_sandbox`.
- The Cloudflare machine image is not published, so the bundled app cannot set
  one up. Sign-in is a pasted token until a domain allows a public OAuth client.
- A Cloudflare machine stops a session that waits for an approval longer than
  the idle limit, and work placed on an off machine waits until it is turned on.
- A machine keeps its share of a task's budget while any session of the task is
  open on it. Four or more busy agents on one machine can hold most of a small
  budget unspent, and an agent on another machine is then refused. The fix is to
  return an idle machine's share; it changes what a machine may spend offline.
- At 932x430 the Rótulo rail has no room for its session list.
- `Keychain::grant()` is still reachable in test-feature builds; no test does.

**Other:**

- Product name: "Alethio" is a working name; research in
  `docs/research/names.md` (recommendation: Iorek, checked by a lawyer).
- Design follow-ups (low): scroll-cut text in high-level panes, native
  checkbox and select styling, phone safe-area inset, the command-return hint
  contrast.
- Ideas kept for later: `docs/IDEAS.md` (a drift model that steers agents).

## 6. How the work was run

- One milestone at a time with `/pstack:poteto-mode`: name the data shape
  first, a plan with ordered units that each end in a check, an adversarial
  critique on a different model, 2 to 4 builders with disjoint write sets, one
  integrator who alone commits, one rerunnable acceptance script whose checks
  cannot pass while the feature is broken (real harnesses, real model calls,
  real workerd, a real browser), then independent verifiers on a different
  model and a fix loop. The scripts are in `docs/handoff/workflows/`.
- Commit messages end with the session's attribution lines. Never commit
  `node_modules`, `target`, `.e2e`, data dirs or secrets.
- Lessons that cost time:
  - `gh auth status` and Cloudflare's `/user/tokens/verify` both report a
    working token as invalid in some setups; test with a real call.
  - Cloudflare's GraphQL analytics serves a cached answer to a repeated
    identical query for about 25 minutes; vary each poll's query.
  - A clone that shares `target/` with another commit keeps stale artifacts
    (cargo judges freshness by mtime): `cargo clean -p` the crates that
    differ.
  - One full `e2e-m4` run writes about 25 000 Durable Object rows on
    Cloudflare (the account is on Workers Paid now).

## 7. Where things are

- `docs/ARCHITECTURE.md`: the design and decisions; §12 milestones, §13 open
  questions.
- `docs/M1-PLAN.md` to `docs/M6-PLAN.md`, `docs/M*-P0.md`: plans and probe
  results.
- `docs/research/`: landscape and names research.
- Design system artifact: https://claude.ai/artifact/42se8KSR3VGSuRbKivNkpc
- MVP screens artifact: https://claude.ai/artifact/HrUARNth355cHUdSnM7NSB
- Cloudflare: Worker `alethio-dev` is used by `e2e-m4`; `m0-2-portability`
  is kept on purpose.
