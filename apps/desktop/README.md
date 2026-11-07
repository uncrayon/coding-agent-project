# Desktop shell

A Tauri 2 app that runs the whole local stack from one install (docs/M5-PLAN.md).
How to install and use it is in the repo README, section "The desktop app (M5)".
This file is for whoever works on the shell.

## Entry condition

M1 deferred the desktop until either harnesses run isolated from it, or it ships
view-only. M5 takes the second: the desktop's device is a `viewer`, and the
control plane refuses every route but the reads to it (`403 view_only`). An agent
runs as the same OS user and can read the webview's cookie, so the desktop holds
nothing that approves, creates a session or mints a pairing code. Approvals and
pairing stay on a paired phone. Desktop approvals wait for harness isolation.

## What it runs

| Piece | From |
|---|---|
| workerd | `bin/workerd`, the `@cloudflare/workerd-<platform>` binary pinned in pnpm-lock.yaml |
| the control plane | `cp/worker.js` and `cp/workerd.capnp`, built from `apps/control-plane` |
| the node | `bin/alethio-node`, the release build of `apps/node` |
| Node.js | `node/bin/node`, the official v22.23.4 tarball, SHA-256 in `bundle.json` |
| harnesses | `harness/{codex,pi,dsh}`, `pnpm deploy` trees with the hoisted linker |
| Claude Code | `harness-base/claude-code`: the ACP adapter without the Claude Agent SDK. With the user's own supported `claude`, the shell fetches the pinned SDK from npm at first use and checks its sha512 (`src-tauri/src/claude_sdk.rs`). No Claude Code CLI or SDK is ever bundled. |

Both sidecars run under `alethio-node guard --parent <shell pid>`, so they die
with the shell, even after a crash. Their environments are closed lists
(`src-tauri/src/stack.rs`); workerd's holds no signing material.

## Data

Everything is under the OS app-data directory for `product.json`'s identifier:

| Dir | Writer |
|---|---|
| `cp/` | workerd's Durable Object storage |
| `node/` | the node (`node.sqlite`: identity, outbox, provider keys) |
| `work/` | session worktrees and the `scratch` repo |
| `harness/` | links to the bundle's harnesses and the assembled claude-code tree |
| `logs/` | `desktop.log`, `workerd.log`, `node.log` |
| `run/` | `state.json` (status for support and the smoke tests; it has no field for a pairing code) and the instance lock |
| `webview/` | WebKitGTK's store on Linux (macOS uses `~/Library/WebKit`, `Caches`, `HTTPStorages`) |
| `desktop.json` | port, LAN switch, pairing epoch |

## Build and test

```sh
cargo test -p alethio-desktop --locked              # sidecar state machine, boot, IPC guard, key path, QR, SDK assembly
node apps/desktop/smoke.mjs --dev [--ui]           # debug shell against the repo's sidecars under Xvfb
node apps/desktop/build.mjs --bundle deb|app|dmg   # stage.mjs, then tauri build with product.json merged in; dmg adds pack-dmg.sh
apps/desktop/pack-dmg.sh <Name.app> <out.dmg>      # the DMG: one hdiutil create with LZFSE, an Applications link, seconds per phase
node scripts/check-bundle.mjs <resources> --platform <p>
node apps/desktop/smoke-app.mjs --app <executable> # an installed app (the .deb, or the .app from the DMG)
scripts/e2e-m5.sh                                  # the acceptance run on the installed .deb
scripts/ci-mac-dry-run.sh                          # the macOS job's scripts on Linux against stubbed hdiutil, codesign, xattr
scripts/ci-mac.sh [--snapshot arm64|both]          # the macOS DMGs, on GitHub's runners, within the budget
```

The crate is a workspace member but not a default member, so `cargo test
--locked` at the root builds only the node and the protocol. Windows is not
built: the shell's OS code sits behind `cfg(unix)` and uses portable std for its
lock and paths, but the node uses Unix process APIs.
