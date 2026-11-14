# User feedback fixes

## Bug fix workflow

1. Reproduce it yourself on the matching surface via the control skill.
2. Binary-search the cause.
3. Plan the fix.
4. Verify on the same surface.
5. Stage the commits so the failing repro lands before the fix in git history.
6. Run Opening a PR.

## Throughput checkpoint

Three disjoint implementation slices plus root integration. Chat worker owns presentation and scroll behavior. Setup worker owns visible budgets and project selection. Workspace worker owns selected Git subdirectories and regression fixtures. Root owns native routes, task context, coordination routing, installed-app verification and package refresh. All start from 195c434. No worker changes another slice's files.

## Ground and sketch

The event log remains authoritative and immediate. Two presentation choices were compared: smooth scrolling alone, or paced appended answer text plus bounded scroll following. Choose paced answer presentation because desktop transport delivers a page of up to one second of text at once. Approvals and semantic state remain immediate.

The task setup chooses between per-run modal confirmation and a persistent explicit project and spend-limit strip. Choose the strip so both facts stay visible without another dialog. Keep backend caps unchanged and send a user-visible explicit limit.

Git subdirectory imports choose between cloning a parent's history and an independent snapshot containing only the selected subtree. Choose the independent snapshot so sibling blobs are unavailable even through Git history.

## Evidence and done predicate

- Native installed picker reproduced rejection of name-that-llm with Choose the repository's root folder. The real Git root is kaggle-projects.
- Browser replay reproduced an instantaneous scroll jump after one desktop event batch; answer DOM node identity remained stable.
- Low-level task creation omits limits and silently inherits DEFAULT_LIMITS nanousd100000000 from the control plane.
- Internal noargument read calls are shown as raw empty objects. Preserve approval policy, explain requests and remove unnecessary coordination from simple task guidance.
- Done when a native task selects name-that-llm, reports original dirty Git status accurately, keeps the source unchanged, streams without abrupt jumps, offers a visible editable cap and readable approval purpose, and the updated app and regressions pass.

## Results

- The installed app selected the real nested project. Its completed read-only task reported the original main branch, three modified tracked files and 72 untracked entries. It described the actual competition code and distinguished the original repository from the isolated snapshot. No board or helper-status calls appeared.
- Source-file and Git-index SHA-256 hashes, plus scoped Git status, matched the before-test baseline. No Accept operation was performed on the real project.
- The matching after-test check was saved at 00:18 local time. A final check later found one existing untracked notebook had changed at 00:26, including cell sources and outputs; the Git index and scoped status still matched. That later source change was left in place. The preservation claim above describes the matching after-test check, not the entire subsequent session.
- The reported historical approvals now show List task board and Check helper status, their read purpose, and No arguments required. Decisions and original event data remain intact.
- Browser regressions passed 83 tests, including intermediate scroll positions, reading-position preservation, reduced motion, first-answer pacing, historical hydration, cross-view approval decisions, and switching sessions. Web types and HTML/action checks passed.
- Desktop tests passed 118 checks, including nested snapshot isolation, selected-folder Accept, sibling preservation and stale-source rejection. Node compiler tests passed 7 checks; final launch tests passed 52 and sandbox tests passed 43.
- Native verification exposed one more blocker. Zsh heredocs ignored TMPDIR and wrote through the default TMPPREFIX=/tmp/zsh. The real sandbox regression failed before the fix. Setting TMPPREFIX inside the session scratch directory made it pass while outside writes stayed denied. No sandbox policy was widened.
- The final installed app also executed the exact heredoc through Claude Code. It printed the expected marker, exited successfully and completed the task.
- A one-cent task stopped before its first request because hard API reservation exceeded that cap. The existing inbound-task policy already uses five cents for this reason. Task setup now accepts $0.05 through $2.00, explains the lower boundary and blocks smaller caps before creation. The default remains $0.10. No selected cap is increased silently.
- The refusal previously lost its dollar or token dimension. At zero spend the control plane guessed tokens. Gateway refusals now retain the actual dimension, and the control plane uses it for the limit notice. All 25 gateway checks and 6 real-workerd coordination checks passed, including first-request refusals in both dimensions. Reservation arithmetic and enforcement are unchanged.
- Independent review found one session-switching state leak. Keying SessionScreen by session fixed it, and the browser regression verifies complete historical output on navigation. No remaining concrete P1/P2 findings were reported.

The package check validates resource hashes, architecture, production-only switches, ad hoc signatures, Keychain recovery and process cleanup. Its headless page-load poll remains unproven; the installed UI was separately exercised through native controls. During an incremental local install, overwriting a signed executable in place triggered macOS code-signature validation kills despite disk verification passing. Installing a fresh bundle resolved it. Use fresh files for subsequent local updates. Raw logs and user-specific native evidence remain local. The signed build and DMG are generated artifacts, not repository content.
