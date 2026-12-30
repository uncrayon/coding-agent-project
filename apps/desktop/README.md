# Desktop shell

A Tauri 2 app that runs the whole local stack from one install (docs/M5-PLAN.md).
How to install and use it is in the repo README, section "The desktop app (M5)".
This file is for whoever works on the shell.

## Entry condition

M1 deferred the desktop until either harnesses run isolated from it, or it ships
view-only. M5 shipped view-only: the desktop's device was a `viewer`. M5.1
(docs/M5.1-PLAN.md) makes it a full client without harness isolation, by
keeping its credential where a same-user agent cannot use it while the app
runs:

- The shell holds a `desktop` credential in memory and at rest only in the OS
  secret store (`src/secret_store.rs`: the login Keychain on macOS; on Linux
  the Secret Service, read out at launch and written back at quit, so it is
  readable at rest while the app is not running). Never in the webview's
  storage, a file, an environment, an argument list or a log.
- The webview reaches the control plane only through the `cp:` URI scheme
  handler in the shell process (`src/scheme.rs`), which adds the cookie and
  sends it only to the loopback listener the shell holds and passes to
  workerd as fd 3, so a killed workerd's port cannot be taken over.
- The control plane checks a permission per route (`read`, `act`, `approve`,
  `grant`, `settings`). The user's `approvals_from_phone_only` setting, on by
  default, keeps `approve` and `grant` from desktops; `settings` is a phone's
  only.
- With no secret store the shell falls back to a `viewer` credential in
  `run/viewer.cred` (mode 0600) and the setup window says why; **View only on
  this computer** chooses the same for a shared screen.

`scripts/e2e-m5.1.sh` scenario A runs `scripts/e2e/agent-probe.mjs` as the
app's user to check that none of this hands an agent a usable credential.

## What it runs

| Piece | From |
|---|---|
| workerd | `bin/workerd`, the `@cloudflare/workerd-<platform>` binary pinned in pnpm-lock.yaml |
| the control plane | `cp/worker.js` and `cp/workerd.capnp`, built from `apps/control-plane` |
| the node | `bin/alethio-node`, the release build of `apps/node` |
| Node.js | `node/bin/node`, the official v22.23.4 tarball, SHA-256 in `bundle.json` |
| harnesses | `harness/{codex,pi,dsh,opencode}`, `pnpm deploy` trees with the hoisted linker |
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
| `run/viewer.cred` | the view-only credential, only when view-only (mode 0600) |
| `desktop.json` | port, LAN switch, pairing epoch, view-only switch, `install_id` (names the secret store item) |

## Build and test

```sh
cargo test -p alethio-desktop --locked              # sidecar state machine, boot, IPC guard, key path, QR, SDK assembly
node apps/desktop/smoke.mjs --dev [--ui]           # debug shell against the repo's sidecars under Xvfb
node apps/desktop/build.mjs --bundle deb|app|dmg   # stage.mjs, then tauri build with product.json merged in; dmg adds pack-dmg.sh
apps/desktop/pack-dmg.sh <Name.app> <out.dmg>      # the DMG: one hdiutil create with LZFSE, an Applications link, seconds per phase
node scripts/check-bundle.mjs <resources> --platform <p>
node apps/desktop/smoke-app.mjs --app <executable> # an installed app (the .deb, or the .app from the DMG)
scripts/e2e-m5.sh                                  # the view-only acceptance run on the installed .deb
scripts/e2e-m5.1.sh                                # the full-client acceptance run, with gnome-keyring
scripts/ci-mac-dry-run.sh                          # the macOS job's scripts on Linux against stubbed hdiutil, codesign, xattr
scripts/ci-mac.sh [--snapshot arm64|both]          # the macOS DMGs, on GitHub's runners, within the budget
```

The crate is a workspace member but not a default member, so `cargo test
--locked` at the root builds only the node and the protocol. Windows is not
built: the shell's OS code sits behind `cfg(unix)` and uses portable std for its
lock and paths, but the node uses Unix process APIs.

## Releasing

1. Raise `version` in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and
   `../node/Cargo.toml` to the same number, run `cargo update --workspace` so
   `Cargo.lock` follows, and merge that to `main`.
2. Tag that commit `v<version>` and push the tag:
   `git tag v0.1.0 && git push origin v0.1.0`.
3. `.github/workflows/release.yml` builds the two DMGs and the `.deb` and
   creates a draft prerelease with them and `SHA256SUMS`. A tag or a crate
   version that does not match fails at once.
4. Check the files on the draft, then publish it on GitHub. Nothing publishes
   it for you.

The macOS apps are signed ad hoc unless the repository has all five of these
Actions secrets, in which case they and the DMGs are signed and notarized (some
but not all of them fails the run):

| Secret | Value |
|---|---|
| `APPLE_CERTIFICATE` | the Developer ID Application certificate and key, a `.p12`, base64 |
| `APPLE_CERTIFICATE_PASSWORD` | the password of that `.p12` |
| `APPLE_API_ISSUER` | the issuer id of the App Store Connect API key that notarizes |
| `APPLE_API_KEY` | the key id of that key |
| `APPLE_API_KEY_P8` | the text of its `.p8` file |

The signing identity is read from the certificate, which must hold exactly one
Developer ID Application identity (`scripts/ci-mac-signing.sh`).
