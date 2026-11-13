# Subscription tasks with API helpers

## Workflow and completion gate

- [x] Read Poteto Mode principles and ground the existing MCP, source inheritance, leases, key storage and installed failure.
- [x] Ground and sketch. Astra high independently compared extending the existing MCP with adding a service. Root compared a separate API allowance field with reusing the canonical tree dollar budget behind explicit authorization.
- [x] Agree and implement the chosen types and boundaries.
- [x] Verify each unit through protocol, control-plane, gateway, native and browser behavior tests.
- [x] Verify the installed app with a subscription-funded Codex parent and a capped Claude Code / DeepSeek helper on name-that-llm.
- [x] Obtain independent architecture and final-work review and inspect the complete diff.

Delivery uses `feat/design-screens` and existing PR 4, retaining prerequisite base `feat/m5-2-phase1`.

Completion means the recorded parent source is OpenAI login, the child's source is gateway, the helper has a finite recorded cap under an explicitly enabled aggregate allowance, the read-only helper returns a project-status result, and budget exhaustion does not terminate the subscription parent. Saved key cards must expose only presence and sanitized health, with write-only update and confirmed deletion. Existing keys and original project files remain intact during verification.

## Throughput checkpoint

- Blocking first steps. Reproduce the recorded source refusal and consult Astra before choosing protocol changes. Establish one protocol owner before parallel edits.
- Independent workstreams. Control-plane/protocol funding and catalog, node budget execution, and native key lifecycle have distinct owners. Root owns task and Settings UI integration.
- Shared mutable state. Protocol generation has one owner. Node gateway changes have one owner; credential-health integration uses an agreed hook. Build, installation, real-app control and paid verification remain serialized with root.
- Smallest safe decomposition. Three implementation seams preserve independent review without duplicating schema edits. Paid descendants below an API helper are refused in this release because existing leases do not synchronously enforce intermediate subtree caps.

## Design decision

The existing authenticated session-scoped Alethio MCP is shared by the harnesses. Extend it with an executable target catalog and explicit funding selection. A second MCP daemon duplicates identity, replay and launch authorization.

Keep the tree's dollar amount as the sole aggregate API allowance. A new explicit `api_helpers` authorization prevents legacy subscription requests from accidentally authorizing API spending. Subscription calls charge no API dollars. Each API helper must supply its own positive cap. Omission inherits the immediate parent's source and never silently falls back to an API key.

For provider management, compare a single editable provider form with persistent per-provider cards. Choose cards so saved presence, service problems, update and deletion remain visible per service. Replacement fields start empty; no API returns an existing key or suffix. Saved and successfully used are distinct states.

## Decision trail

| Decision | Evidence | Result |
| --- | --- | --- |
| Extend the shared MCP. | Existing hub/compiler already injects authenticated session tools into every harness; Astra independently recommended it. | Add discovery to existing coordination path. |
| Require new human authorization. | Legacy login requests previously discarded positive dollar limits. | A previously ignored cap cannot become permission to spend. |
| Require mixed-funding lease capability. | Astra found reservations without a tree could fail open. | Mixed helpers require fail-closed first reservation and priced targets. |
| Keep subscription parent alive. | Existing root dollar exhaustion killed a whole tree. | Exhaust helper API allowance while retaining plan conversation. |
| Refuse paid delegation below API helpers. | Existing synchronous reservations cover session and root, not every intermediate subtree. | Explicit first-release limitation instead of an unproven spend guarantee. |

## Verification checkpoint

The full control-plane suite passed 350 tests. A separately added default-helper refusal check passed. Protocol checks passed 43 tests and typechecking. The complete browser suite passed 103 tests; the final allowance and Settings identity checks passed 18 tests, and the chosen $1 task / $0.25 helper defaults passed the targeted browser check. Native tests passed 132 checks and the Settings UI suite passed 39.

Node checks passed 116 library tests with one process helper intentionally ignored, 34 gateway tests, eight lease tests and three reservation tests. Coverage includes durable returned-credit handling, recovery of session and tree reservations, accepted requests that disconnect before response headers, completion after teardown, and authenticated requests whose bodies arrive after drain. Stable machine refusal codes remain separate from actionable response details.

Astra high independently identified and re-reviewed older-node delivery and movement, credit return ordering, ambiguous network failure accounting, unused subscription-node credit and the per-helper ceiling. Root additionally identified mutable request policy after teardown. All findings were fixed and the independent code review was cleared. A fresh comment review found no suppressions or unenforced constraints. Two redundant comments were removed; catalog and primer wording was scoped to subscription tasks.

User selected defaults of $1 per task and $0.25 per helper. A DeepSeek call reserves its advertised full context and output bounds at peak prices, currently $0.7608, so the default helper cap refuses it before upstream. The user separately approved a $1 helper within a $1 task allowance for one live verification. Paid delegation beneath API helpers remains explicitly unavailable in subscription tasks.

## Installed-app findings

The first installed attempt created an explicitly gateway-funded Claude Code / DeepSeek helper under the subscription parent, but its requested shared workspace was rejected by the existing login sandbox. It sent no provider request. Astra advised retaining the restriction. Subscription-tree catalog targets now advertise fork only, and shared requests are refused before creating a child. Forty-two focused control-plane checks passed after this correction. The primer teaches the same rule.

The next installed forked helper started, but its first request was refused at the approved $1 ceiling. Operational event and budget-ledger queries showed zero provider cost, an outstanding $0.7608 session reservation, and no tree grants. The cause is independent of the amount. The connector mistook an optional replication deployment ID in Welcome for lease support, although the standalone desktop control plane implements leases. Its pending unsent request also blocked later subscription calls. Concurrent Claude Code requests exposed a separate temporary-reservation contention issue.

The corrective unit explicitly negotiates lease support independently of replication identity and serializes capped calls within a helper through response completion. Its proof uses a real standalone control plane, Rust connector and gateway with a local upstream fixture, without pre-seeded grants or paid calls. Two concurrent requests completed under the task and helper limits. The final node checks passed 35 gateway, eight lease, three reservation and three native MCP checks; 26 focused control-plane and 44 protocol checks passed. Protocol compatibility and exact regeneration agreed across 302 shapes and 658 fixtures. The full browser suite passed 104 checks; native Rust passed 132 and bundled Settings passed 39. Counts overlap earlier runs and are not additive.

The installed provider cards showed the existing DeepSeek key as saved and unchecked, and OpenRouter as missing. Update opened an empty password field. Delete required confirmation, which was cancelled. No existing user key was read back, changed or deleted. The original selected project was recorded on main at c3f7abde93af64f40c156d8c387eefd24f3f88c7. A later pre-retry manifest records 113 file hashes, HEAD, branch, scoped status and Git index for final comparison.

An installation retry initially ran the previous executable despite the replaced bundle. The process had restarted before the swap and mapped the backup inode. Stopping all old processes immediately before launching the installed bundle resolved the verification mistake. The mapped executable path and served app.js hash were then checked against the installed and built resources; checking the on-disk manifest alone was insufficient.

The verified runtime completed parent 01M79RA3CC22GJCPYS26MY72KR on the ChatGPT subscription with Claude Code / deepseek-flash API helper 01M79RBAGTAWHZ27EQNH0YMZVQ. Its finite task and helper limits were each $1 for the approved test. The helper returned STATUS_REVIEW_COMPLETE and a read-only README/Git report for name-that-llm. Reported API cost was 9,143,640 nanousd ($0.009143640); Codex used the subscription and no approval cards appeared. DeepSeek became Key active after the successful request. The report explicitly distinguished original main and dirty files from Alethio's automatic separate snapshot.

A follow-up helper at the saved $0.25 default was refused before upstream: event 10 reported rejected_budget / session_budget_reached_nanousd, status 429, no tokens or cost, zero response bytes and no TTFB. Codex continued responding on the subscription. This exposed incorrect control-plane attribution: comparing ancestor spend fractions selected the previously used $1 root instead of the fresh helper's own $0.25 fence. Astra scored the otherwise working installed flow 8.5/10 pending that correction. A stale agent-list observation was not treated as a confirmed bug because background visibility suspends polling.

After the live runs, all 113 selected-project file hashes, original main, HEAD, scoped dirty status and Git index matched the pre-run manifest exactly. No original work moved or became committed. The read-only operational outbox was already ACK-deleted; an empty outbox was not used as evidence of zero requests. Saved evidence instead combines the visible event details and narrowly scoped durable budget records. Key values were never queried.

## Final corrective unit

Session limits are now stored exactly as sent to the node. A session-fence refusal selects the sender and its direct spending, without guessing from ancestor utilization. Older child rows without the exact fence receive a scoped refusal without an invented amount. A tree reservation failure stops the offending API helper and explains the shared allowance failure while leaving the subscription parent available. Five focused checks and 37 adjacent budget/replication checks passed after reproducing the incorrect $1 attribution with the old code.

The successful live helper also left a $0.7608 reservation outstanding after it finished. A real regression reproduced the cause: dropping an HTTP handler while it awaited upstream headers skipped settlement. A guard now releases known-unsent reservations when a future is cancelled while waiting for a lease. A separate dispatched-call guard records and settles the conservative full reserve when provider usage is unknown. It also covers cancellation while reading subscription error bodies. The actual raw-HTTP disconnect regression leaves zero outstanding reservations. Final node runs passed 38 API gateway, 64 subscription gateway, eight lease and three reservation checks. Historical user ledgers were not manually refunded or rewritten.

The live response usage reported $0.009143640. Together with the interrupted request's $0.7608 uncertain reserve, the accounted upper bound remains $0.769943640 within the authorized $1 test. The reserve is not evidence of a provider charge. Root read projections use per-node maxima of known model-event spending and reported lease spending, avoiding double counting and combining distinct nodes. Reports may lag active work; exact reconciliation after crash recovery would require watermarked reports. UI labels explicitly say reported usage and retained reserves, and pre-dispatch task/helper caps remain authoritative. Astra reviewed and accepted these reported-usage semantics without claiming exact real-time billing.

The final browser run passed all 104 checks and the actual bundled Settings runner passed all 39. Web and control-plane typechecks passed. Canonical ts-rs regeneration retains its existing touched union-line whitespace; no suppression or unrelated generated-file churn was added.

## Final installed verification

The final corrected build was installed only after all old Alethio processes exited. Its running executable mapped `/Applications/Alethio.app/Contents/MacOS/alethio-desktop`. The served app.js matched the current build at SHA-256 46d12855180b6c4deb784badd8226aecc01115840b87c30a30e14d4cb072fcb5; control-plane dist and installed worker matched at 321e37ba4b566b71199d21a8267fb5722ebb2d9e2ee5404812f073093e32da92. The intentional restart closed the earlier idle parent; its completed helper result remains recorded.

A fresh subscription parent 01M79SM3VYS2Z17YBA3FBDMX8S tested the saved $1 task / $0.25 helper defaults against name-that-llm without another paid provider request. Child 01M79SMHFHCJWRV726QE6R64XP was refused at zero tokens, zero API spending and zero remaining reservation. The parent showed one correctly scoped notice: "API spending cap stopped a helper. $0.0000 used of $0.25." Codex completed its response after seven plan calls, remained idle with follow-up enabled, and produced no approval cards. The final source-file, branch, HEAD, status and index manifest again matched exactly.

The installed app passed deep strict codesign verification and the resource/architecture check: 59,038 files, 1,337 MB, no forbidden files, foreign architectures or unlisted executables. The final 435 MB DMG passed image verification; the delivered copy matched SHA-256 6518df520176fe0a686006543fd2d5acbc981b44139a8bff7064aade76049415. This is an ad hoc signed local build, not a notarized release.

Astra high's final installed-app recheck scored **9.0/10**, with no remaining must-fix for this scope. It interacted with the new parent and child, confirmed one correctly scoped $0.25 refusal, the surviving subscription parent, distinct helper/task limits, reported-usage wording and the active-key card. It had directly reviewed the earlier successful paid helper and both MVP/design-system references. No additional paid requests or credential changes were made during review. Final screenshots and the verdict are saved locally under `outputs/mixed-funding/astra` in the chat workspace.
