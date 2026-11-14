# Handoff: from the cloud session to the Mac

Written 2026-11-08 (updated 2026-11-09 after M5.1 acceptance), when work moved from a Claude Code cloud session to a
local session on the user's Mac Pro. Read this first, then `CLAUDE.md`,
`README.md` and `docs/ARCHITECTURE.md`.

## 1. Where things stand

| Milestone | State | Where |
|---|---|---|
| M0 spikes | Done; all 5 pass. | `spikes/`, results in ARCHITECTURE §12 |
| M1 vertical slice | Done, verified. | `main` |
| M2 one config, every harness | Done, verified. | `main` |
| M3 agent graph, A2A | Done, verified. | `main` |
| M4 run anywhere | Done, verified (five fix rounds; see §5). | `main` at `49c9b90` |
| M5 desktop app (DMG) | Done, verified on Linux, macOS CI green on arm64 and x64. | `main` at `b9a464a` |
| M5.1 every device a full client | Done, verified (§2). | `main` at `d03b2be` |
| **M5.2 your own logins** | **Phase 1 built on `feat/m5-2-phase1`, hermetic acceptance passed, the live ChatGPT leg waits for the user.** G1 is `GO_GAP provisional` (`docs/M5.2-P0.md`): the user still answers T1's other-tools clause and the 13 standing GAPs. Passed 2026-11-11: `e2e-m5.2` hermetic twice on the Mac and on Linux; `e2e-m5.1`, `e2e-m5`, `e2e-m3` on the Evo; the DMG's `ci-mac-check`; `scripts/e2e/live-keyed.mjs` with real DeepSeek and OpenRouter keys on Codex, Pi and dsh. Next: the user signs in to ChatGPT in the DMG, then P0-L (L1 to L6), U4L, U5 and U6. Phase 2 and 3 are drafts. | `docs/M5.2-PLAN.md` (Phase 1), `docs/M5.2-P0.md`, `docs/M5.2-PHASE2-PLAN.md`, `docs/M5.2-PHASE3-PLAN.md` |
| M5.3 light and ARM | Planned (§4). | |
| M6 computer use | Plan written. | `docs/M6-PLAN.md` |
| M7 high-level mode | Not planned yet. | ARCHITECTURE §9 |

`main` on GitHub has only verified milestones plus docs. The rule from the
user: run each milestone with `/pstack:poteto-mode`, and push to `main` only
when the milestone is done and tested.

### Branches

- `main`: verified work only.
- `wip/m5.1`: M5.1 in logical commits on top of `main`, accepted (§2).
  **Push from here** once the user agrees.
- `wip/m5.1-snapshot`, `wip/m5-prerebase`, `wip/m4`, `wip/m4-fix`,
  `wip/m5`, `wip/m5-snapshot`, `wip/m5-plan`: backups from the cloud session.
  `wip/m5` is the branch whose pushes trigger the macOS workflow
  (`.github/workflows/desktop.yml`). The others can be deleted once M5.1 lands.
- `docs/architecture-v0.2`: an old branch the user may delete.

### The DMG to test now

From CI run 42386589748 at `9e6cab7` (M5, before the last hand-off and PWA
retry fixes), artifacts expire 2026-11-14:
`Alethio-0.1.0-arm64.dmg` and `Alethio-0.1.0-x64.dmg` on the run's page
(`gh run download 42386589748`). It is view-only on the desktop: new tasks and
approvals happen on a paired phone. Typing on the desktop is M5.1.

## 2. Resume M5.1

**Goal.** Every paired device is a full client: start, message, stop and
approve from the desktop; the phone keeps full control. The desktop's
full-scope credential lives in the OS secret store (macOS Keychain, Linux
Secret Service), held by the native shell, never in webview storage, files,
env, argv or logs; the webview reaches the control plane through the shell
(a Tauri custom URI scheme, not a localhost proxy another process could call).
No secret store means view-only, with the reason shown. A per-user "approvals
only from the phone" setting is enforced by the control plane. Screen parity
at phone and desktop widths is tested. Plan: `docs/M5.1-PLAN.md`; probe
results: `docs/M5.1-P0.md`.

**State (2026-11-09).** Done and accepted at `wip/m5.1` (merge `b87d606`),
all on the Evo X2 through `scripts/linux-box/run.sh` (§3):

- `e2e-m5.1` PASS twice in a row, with one gap reported to the user:
  `a.secret_service_at_rest` (the Secret Service item is readable by any
  same-user process while the app is not running; that is the OS store's
  model, not ours).
- Regressions: `e2e-m5`, `e2e-m1`, `e2e-m2`, `e2e-m3` PASS; `e2e-m4
  --skip-cf` LOCAL PASS (exit 2, `g.real_github` BLOCKED as expected).
  The full Cloudflare `e2e-m4` (deploys to and wipes `alethio-dev`) PASS
  at `29c058d`: 27 370 Durable Object rows, under its 32 000 budget. It
  first needed `29c058d`: `agentctl deploy` and the row counter had relied
  on the cloud proxy for the token and now send `CLOUDFLARE_API_TOKEN`.
- `scripts/test-all.sh` ALL GREEN (19 suites). On the Mac the control-plane
  (316 tests), desktop and node (`--features test-auto-allow`) suites pass.
- README and the roadmap in ARCHITECTURE §12 are updated.
- Code review on a different model: its two real findings are fixed. The
  Linux Secret Service session is now encrypted (Diffie-Hellman, pure-Rust
  crypto, `8c21adb`); replication resend keys name the write, not the value,
  so a write of an earlier value is no longer dropped after a force-promotion
  (`4739890`, with a true/false/true test). Its low findings are in §5.
- The attacker verification was not run in this session; decide with the
  user whether it is needed before the push.

**Left:** the user's go for the push to `main`.

## 3. Working on the Mac

### Keys

The cloud session's proxy injected keys; on the Mac nothing does. Set real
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
- **Needs Linux:** the acceptance scripts `e2e-m1` to `e2e-m5.1` (Xvfb, the
  `.deb`, `/proc`, Docker, a second Unix user, bind mounts) and parts of
  `test-all.sh`. They run on the Evo X2 inside a privileged Ubuntu 24.04
  container: `scripts/linux-box/run.sh -- scripts/e2e-m5.1.sh` with
  `DOCKER_HOST` pointing at the Evo's forwarded Docker socket (the top of
  `run.sh` has the `ssh -L` line). Rosetta cannot run the desktop runs.

### Actions budget

The repo is private and macOS minutes bill at 10x. The cloud session used
about 1 960 of the 2 000 included minutes in November. `scripts/ci-mac.sh`
refuses a push to `wip/m5` over budget. Build DMGs on the Mac instead. The
last CI run nearly hit its step limits (DMG packing 20 of 22 min on arm64,
37 of 38 on x64; Spotlight on the runner was the suspect).

## 4. Roadmap (agreed with the user, recorded in ARCHITECTURE §12)

1. **M5.1** every device a full client (§2).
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
