# Reservation-aware helper admission

## User-reported failure

The latest parent was 01M79VVES986BSBX37W244AA90, on the ChatGPT subscription with a $2 task allowance and a human-set $0.50 helper ceiling. It created Claude Code / deepseek-flash child 01M79VW1DF0PX4F45A3BW1EQQ5 at $0.50. Child event 10 recorded `session_budget_reached_nanousd`, zero tokens or cost, zero response bytes and no TTFB. The DeepSeek key was not the cause. The parent confused a separate unavailable OpenRouter route with the native DeepSeek route and received no cancellation reason from wait or inbox.

The failed premise was that a catalog target marked available could start under the selected helper limit. A rerunnable, provider-key-free census is saved in the chat workspace at `outputs/latest-helper-failure/census.py`; the before census records the helper's $0.50 fence with zero spend and reserves. Raising a test cap had previously proved one special-case success, not usability under the user's selected limits.

## Chosen contract

Astra high investigated the actual conversation and implemented the backend fix. A separate reviewer checked the contract and changes. The catalog now distinguishes provider, display name, canonical identifier and upstream identifier, and advertises the conservative request reservation. Preflight refuses an impossible budget before creating a child or launch job. Each runtime refusal retains its original reason, scope and cap across cancellation, subsequent SDK rejections, wait and inbox. Inbox preserves structured message data instead of stripping it.

The gateway computes enforcement and advertised reservation from one function. Current official [model metadata](https://api-docs.deepseek.com/api/list-models/) gives 1,048,576 context tokens and 393,216 maximum output tokens. The [Anthropic compatibility guide](https://api-docs.deepseek.com/guides/anthropic_api/) documents output-limit exceptions in thinking mode and recovery of omitted thinking content from tool-call IDs. Request-body size alone therefore cannot establish a rigorous token bound for these requests. The chosen policy keeps independent full bounds at peak prices rather than guessing a smaller amount. The resulting reserve is $0.786432 per request, not an estimated provider charge. A cent-denominated helper cap must be at least $0.79. No human cap was raised by the fix.

Alternatives considered were a request-body token estimate and a tighter joint-context bound. The former could undercount provider-recovered history; the latter would require a new reservation policy and would still exceed the actual $0.50 ceiling. Neither was needed to repair discovery and admission safely.

## Product behavior

New task setup shows provider/model identity and the required reservation. When paid helpers are enabled but none fits the explicit helper and task limits, Run is disabled with an actionable explanation. Turning paid helpers off restores subscription-only operation. The saved $1 task / $0.25 helper defaults remain unchanged; the app no longer presents those defaults as sufficient for this DeepSeek target.

Eligibility matches pricing and the agents, leases and mixed-funding capabilities. Unknown or invalid reservation metadata is unavailable. Machine checks respect remote-repository support and explicit permission to use other machines. When task placement is automatic but helpers must stay on the placed machine, every eligible parent must support a fitting helper. Ineligible parent machines do not block a valid placement.

The conversation keeps the human explanation and removes the unhelpful `[data]` placeholder. A supervisor stop already explained by the same dollar-limit notice is omitted from the conversation; its full raw event remains in Events. Coordination instructions require checking reservation and provider identity before spawn and reporting structured budget refusals accurately.

## Verification

- Actual failure reproduced from the installed app and supplied screenshots; no new paid request or key change during investigation.
- All 357 control-plane checks passed, including preflight with no child/jobs, provider-specific key availability, persisted reasons in wait/inbox, and preservation against later SDK rejection.
- Focused node checks passed: 38 API gateway, 64 subscription gateway, eight leases and three reservation checks.
- Protocol checks passed 44 tests, canonical regeneration and cross-language agreement across 661 fixtures. The generated GatewayModel union line retains canonical ts-rs whitespace; no suppression or manual regeneration edit was added.
- An earlier browser suite passed 111 checks and TypeScript checking passed. Coverage includes the actual $0.50 mismatch, unchanged defaults, unknown metadata, pricing/features, permitted remote helpers, eligible automatic parent placement, one human notice and retained raw events.
- One early browser test attempted to click a pointer-disabled desktop trigger in the phone layout. The corrected test uses the visible inline machine options; no product workaround was added for that test error.

## Additional integration findings

The rebuilt app displayed the exact reservation and blocked the actual $2 task / $0.50 helper configuration before launch. The user then approved one read-only $1 helper test inside a $2 task allowance. Parent 01M79XN13KTW1FY59WHH8W2QWN launched native DeepSeek helper 01M79XNPQCPF3SE3W9VB3381PJ. DeepSeek calls succeeded and the helper read README and Git state, proving the key and route worked.

This test did not complete successfully. Claude Code requested approval for a combined read-only Git command, and a subsequent metadata command requested approval again. The helper reached its 180-second wall limit before returning its final report. Exactly one read command was approved once; no permanent permission was granted. Its durable ledger records 8,738,256 nanousd of usage ($0.008738256), 88,739 tokens and zero remaining reservations. This failed run is not counted as a completed report or an approval-free run. No further paid attempt was authorized by that one-helper consent.

Astra traced the permission issue to the native SDK policy. Alethio's `none` floor retains harness defaults, and Claude Code starts in its default permission mode; Alethio had no Git command classifier. The chosen correction uses narrow session-local native SDK rules, allowing its parser and safety checks to remain authoritative. It does not enable bypass mode or host-side unconditional approval. Offline validation against the pinned CLI covers the exact recorded read commands and hostile substitutions, writes, Git configuration/working-directory overrides and unsafe AWK forms.

The review also identified an older direct-API-root limitation, separate from strict subscription helpers. That path estimates reservations and cannot guarantee an in-flight request stays below its amount. Direct API setup and inspector now call this a best-effort stopping threshold and disclose possible overshoot. An unpriced route cannot launch with a finite threshold; the user must explicitly select Unlimited or choose a priced route. No automatic switch to unlimited is made. Strict API-helper limits and labels are unchanged. A true direct-root hard cap remains a separate backend unit; this change does not claim it exists.

The intermediate browser run for these truthful labels and unpriced-route checks passed all 113 tests and TypeScript checking. Installation and completed paid verification follow after the SDK permission correction is proven. Another paid helper requires explicit authorization because the first one-helper test was already used.

## Native SDK read permissions

The pinned native Claude SDK reproduced both approval requests offline. Five exact, session-local permission rules at floor None let both recorded inspection commands execute without prompts. Ten hostile variants still request approval and are denied, including outside-workspace directory changes, substitutions, writes and unsafe AWK. PerTool still asks and explicit deny rules still block execution. No supervisor bypass, wildcard Bash permission or global Claude setting was introduced. The rerunnable probe is `scripts/probe/claude-read-approvals.mjs`. All 52 node launch tests passed in the complete serial run; a prior fixture-contention timeout also passed independently. The final browser delivery suite passed all 114 tests, with TypeScript checks passing. Overlapping runs are not summed.

## Final live verification authorization

The user explicitly approved one additional read-only Claude Code / DeepSeek helper, capped at $0.99 within a $2 task allowance. The earlier attempt cost $0.008738256, so the combined authorized test bound is $0.998738256. Saved defaults are unchanged. Parent `01M79ZTCBVJHHR6V6PA0F2JG6D` was started through the installed app with Codex on the ChatGPT subscription. This entry records authorization and startup, not completion.

## Second live attempt: completed, but not approval-free

The $0.99 helper `01M79ZTZMXGS3A7Z48YEK6EGR5` and subscription parent `01M79ZTCBVJHHR6V6PA0F2JG6D` both finished. The helper returned STATUS_REVIEW_COMPLETE and the response validator accepted it. Its durable fence records 11,791,740 nanousd ($0.011791740), 183,532 processed tokens, and zero reserved tokens or dollars. The two current attempts together used $0.020529996, with no outstanding reservations.

This run still failed the approval-free criterion. Seven approval requests are visible at child event sequences 18, 43, 80, 93, 98, 148 and 169. The first was the compound `GIT_OPTIONAL_LOCKS=0 git status` / `git branch -vv` inspection; native SDK matching does not strip that environment variable. Several later prompts concerned searches outside the child's workspace for Alethio metadata. These outside-scope reads must not be broadly allowed. One exact read was approved by the root agent; further approval selections were observed during user interaction, including persistent similar-command choices. No new global permission was added by the implementation.

Astra traced the metadata search to source facts being injected only into NodeLocal root instructions. SessionFork intentionally excluded parent-generated instructions but received no fresh source context. The replacement resolves the managed Git repository's selected-project record for roots and forks and injects fresh context for each harness. It does not copy the parent's instruction file or authorize application-data searches.

After the second run, original main, HEAD, scoped dirty status, index and all 113 file hashes still match the before-test manifest. The app also briefly invented a main/DS/Agent identity and gateway charge while session metadata loaded. The UI now displays a loading state until it knows the agent and funding source; a browser test covers both the unknown state and the arrival of actual Codex/subscription metadata. The full browser suite passed all 115 tests and typechecking.

## Revised inspection and context fix

The initial five-rule policy was insufficient and is superseded by exact canonical inspection recipes, including exact `GIT_OPTIONAL_LOCKS=0` forms. Automatic review rejected broader wildcard proposals; none were applied. The final policy contains no wildcard Git/Bash family or arbitrary environment assignment. The pinned SDK reproduces both old and both new approval cases under the baseline, then executes seven representative inspections without prompts under the final policy. Twenty-one hostile or unknown variants still ask and are denied. PerTool asks for all seven inspections; explicit deny rules block all applicable commands. Unknown benign forms can still prompt.

All 52 launch and ten supervisor tests pass in a combined serial run. The source-context test follows three generations across Codex and Claude Code, including after a parent ends, and proves fresh own-harness instructions receive the same original facts without inheriting the parent-generated file or another project's facts. Injected instructions explicitly qualify pending-push conclusions as captured source state, not current remote verification, and disallow fetches unless requested. The root primer now suggests the brief README / canonical Git status workflow instead of metadata discovery or exhaustive file counts. Evidence is in the chat workspace at `outputs/latest-helper-failure/astra/inspection-context-v2.json` and adjacent probe/test logs.

## Approval-free live result

The user separately approved one final $0.97 helper within a $2 task allowance, then handled the rebuilt app's protected macOS Keychain prompt. Codex parent `01M7A0YX4NBGF8QB4FQGGHWDHZ` created exactly one Claude Code / native DeepSeek child `01M7A0ZSSVBKPV0X5R75QSRHWG`. The child read README and executed `git status --short --branch`, reported the original main and modified/untracked source state, and qualified pending-push information as captured rather than live remote verification. STATUS_REVIEW_COMPLETE was accepted. Both node session states are done. The child Events page shows 65 events and zero approval_request events; no approval was selected in this run.

The node's dollar fence accounts for $0.793045416 within the explicit $0.97 ceiling. Provider-reported response usage totals $0.006613416. Closing the accepted helper interrupted a separate SDK request before usage could be confirmed; event 64 is client_aborted and pessimistically settles its $0.786432 maximum-cost amount. That amount remains counted but is not a confirmed provider charge. Across the three current attempts, reported usage is $0.027143412 and the accounted bound including uncertainty is $0.813575412, below $1. No further paid test is authorized or required for this correction.

Original main, HEAD, scoped dirty status, Git index and all 113 project hashes still match the before-test manifest. Exact fences, statuses and zero-approval UI evidence are in `outputs/latest-helper-failure/final-test-proof.json` and adjacent screenshots/AX records in the chat workspace.

The final web suite passes 116 tests and typechecking. It also prevents generated brief hashes from appearing as Session/Events titles while metadata is unavailable, including a later human prompt. A packaging identity check caught a stale embedded web bundle before delivery: desktop build now synchronously builds web, embeds it through control-plane build, then stages resources. Explicit --no-stage retains its intentional reuse behavior. The final package is rebuilt through that entry point; runtime asset hashes and unchanged node bytes are checked after installation.

## Final installed build and independent review

The final running app serves web SHA-256 `038870ed52becdc8f77459b73c59d1fa93f3e5f09fdea5c4ab8534f92bcdb2e9`, matching the current web build on both local worker ports. The installed control plane matches its build. The installed node SHA-256 `fcb73f195e95bbb991405a5124faef817f5948ddbcecb89d61f2a879b9d2145e` is byte-for-byte identical to the node used for the successful paid test. Resource and architecture verification passed for 59,038 files with no forbidden, foreign-architecture or unlisted executable findings. Strict signature verification and DMG image verification passed. The download copy matches installer SHA-256 `3e7ac12cce5909400210960f0b78175342ef395f3a42c311e619100b31bda2bd`. The build remains ad hoc signed and not notarized.

A separate Astra high reviewer inspected the full diff, official design system and MVP images, then interacted with the installed app. Its final score is 9.0/10 for the subscription-to-native-DeepSeek helper correction, with no confirmed must-fix finding. It verified a nonempty draft is blocked at $0.25 and $0.50, enabled at $0.79, and never silently raises the limit. It viewed the completed reads, accepted result, child Events with 65 total and zero approval requests, parent Plan usage and $2 allowance, and active provider status. It cleared the draft, disabled paid helpers and left the completed parent open.

The review distinguishes the conservative accounted amount from a confirmed invoice. Stable child inspector metadata was not observed during hidden native polling, while the assigned $0.97 was visible on the parent spawn card and in the durable fence. Foreground navigation loaded the directory correctly; no serializer defect was found. The reviewer does not claim every benign shell form is approval-free. The full review and screenshots are saved in the chat workspace at `outputs/latest-helper-failure/astra-final/`.
