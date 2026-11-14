# Screen implementation verification

The implementation adds all ten reference screen states and the native project workflow on top of `feat/m5-2-phase1` at `faeaf80`.

The subsequent user-feedback fixes and real-project validation are recorded in [feedback-plan.md](feedback-plan.md).

## Automated checks

| Check | Recorded result |
| --- | --- |
| Web suite, including screen sizes and alternate-attempt Stop regression | 69 passed |
| Control-plane suite, including replication simulations | 338 passed |
| Desktop Rust suite | 115 passed |
| Final workspace registration and review suite | 13 passed |
| Node debug suite before the final launch regressions | 358 passed, 2 intentionally ignored helpers |
| Final launch suite | 52 passed |
| Six fake-upstream integration targets | 204 passed, with coverage overlapping the node suite |

Web and control-plane TypeScript checks, protocol compatibility and fixtures, login-policy checks, HTML safety, UI action metadata, and dependency pins also passed. Dependency pins were checked against an exact source snapshot because the in-place scan included generated build caches.

Run these checks from the repository root:

```sh
pnpm --filter @alethio/web test
pnpm --filter @alethio/web typecheck
pnpm --filter @alethio/control-plane test
pnpm --filter @alethio/control-plane typecheck
cargo test -p alethio-desktop
cargo test -p alethio-desktop --test workspaces
cargo test -p alethio-node --features test-auto-allow
cargo test -p alethio-node --features test-auto-allow --test launch
cargo test -p alethio-node --features test-auto-allow,test-fake-upstream --test admin --test broker --test broker_crash --test features --test gateway_plan --test logins
node scripts/check-web-html.mjs
```

## Actual native app

A disposable Git project exercised the native picker, persisted selection, source snapshot refresh, and sandboxed Codex and Claude Code tasks. Accept applied exactly one reviewed line to the original README and preserved an existing untracked file. Drop kept a disposable new file out of the original project. A desktop without a paired phone answered a real tool approval. Native JSONL export downloaded all 42 events in order. Alternate attempts used separate workspaces, and Stop cancelled a fresh attempt after the route-state fix.

The macOS package check verified the installed DMG, resource hashes, architecture, production-only node switches, ad hoc signature, fresh-profile startup, ACP initialization, Keychain storage, relaunch, and crash cleanup. Its headless page-load poll was unproven; the UI was loaded and exercised separately through the native app. The final asset refresh passed bundle validation and native interaction checks.

## Scope and limits

Project import requires an initial Git commit. Symlinks and submodules are rejected explicitly. The Apple Silicon build is ad hoc signed and is not notarized. Phone layouts were exercised in browser viewports; these checks did not pair a physical phone.

The fake OAuth fixture now uses `RsaKeyPair::from_der` for the PKCS1 DER emitted by `openssl genpkey`. This corrected fixture failures before production broker logic ran.

The decision trail is in `design-screens.tsv`. Raw build and test logs remain local under `.audit/` and are excluded from the commit.
