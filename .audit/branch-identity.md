# Project and working-copy branch identity

## Reproduction and grounding

The installed app's status report described the managed branch as the current branch and said no commits were performed, while the user's terminal correctly showed main. Direct Git inspection confirmed the original repository stayed on main and had no alethio branches; the separate local copy used alethio/01M77CAS8ZW07947E4JDYHWFFC with an automatic snapshot commit. The app's own workspace card did not display either branch before a checkpoint.

The native registration already stores source_branch and the original status at task creation. The web Project type omitted source_branch. The context response exposed only the copy path. Source metadata is immutable per snapshot, so historical tasks must label the source branch as recorded at task start rather than claim it is live.

## Choice and throughput

Use existing source_branch for the project branch and expose the actual separate copy's symbolic branch in transient context. The UI-only alternative of parsing Git status and relying on a checkpoint would miss read-only tasks and mix unrelated histories. No registration migration or new branch is needed.

Delegate native context and its Git behavior tests separately from node guidance and its compiled-instruction test. Root owns web rendering, parsing, app verification and delivery. These files do not overlap. Production builds start after both delegates release Cargo. Verify labels in the historical task and run a fresh Codex subscription status report without coaching it to use the expected wording.

## Verification

Native workspace tests passed 17 checks, including original branch/index/HEAD/status preservation, no alethio branch in the original, source branch changes after task creation, actual copy branch renaming and detached states. The real supervisor test failed on old guidance with `missing "Project branch" in compiled instructions`; all 6 supervisor checks passed with the new guidance. Focused browser checks passed for original main versus copy branch before a checkpoint, absent branch metadata and malformed native branch fields.

Historical agent messages are preserved. New tasks receive the corrected reporting guidance.

The full browser suite passed 91 tests. Web type checks, HTML safety and action metadata checks passed. Independent review found no must-fix issues. The rebuilt installed bundle passed strict signature, resource and architecture checks; its DMG passed image verification. A macOS Keychain prompt initially blocked startup. Subsequent native verification during the Settings redesign confirmed both branch labels, and fresh Codex subscription session 01M79FH4EKR70Z8D9X7YDWZ9W3 completed with explicit wording that the original project remained on main and was not switched, committed or pushed by the separate snapshot. The task made no edits or additional commits and required no approval cards.
