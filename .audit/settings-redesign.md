# One-window Settings and first run

## Product choices

The user chose main-window Settings with a first-run guide. Completed installs always open the task list. Phone pairing and additional API providers are optional. Settings gets a larger gear with a visible label.

## Grounding and design comparison

Reviewed the user's 10-second recording and the supplied Alethio design system. The current native setup is a separate 480 by 720 window. Boot treats missing API keys or an unpaired phone as unfinished setup, ignoring a usable subscription. Open Alethio focuses the main window but leaves setup open.

Three interactive throwaway layouts were rendered and compared: Connections workspace, setup dashboard, and focused tabs. Choose Connections for stable categories and direct controls. Keep its first-run guide short; the prototype's simulated successful sign-in reached Tasks in the same window. The dashboard adds navigation and the tabs make categories less scannable. Prototype sources and screenshots are in this chat's outputs/settings-design directory.

## Architecture choice

Two independent designs compared a trusted bundled settings document in the same physical main window against a narrow PWA settings adapter. Choose the bundled document. An adapter granting key, login, pairing and LAN writes to control-plane content would expand its authority. Preserve native IPC denial from cp content and all external origins. Only the exact bundled document in main may use native commands.

Use fixed page enums for native Connections, Computer and Access, and fixed app Settings sections for Machines, Permissions and Appearance. No arbitrary URL argument. The only new PWA handoff changes the visible page; existing workspace mutations retain credential and act checks. A persisted onboarding_complete value replaces inference from keys and phone state. Missing legacy fields mean completed; a newly created configuration explicitly starts incomplete.

## Throughput checkpoint

Native worker owns Rust lifecycle, onboarding persistence, IPC boundaries and tests. UI worker owns bundled settings HTML, CSS, JavaScript and UI tests. Root owns web entry, Settings navigation integration, independent review, builds and actual-app verification. File ownership is disjoint. Build only after both workers finish and release Cargo.

## Interface contract

- POST /desktop/settings accepts {page: connections | computer | access}. It navigates the existing main window to the fixed bundled settings page, even during credential recovery. It performs no settings mutation.
- desktop_status keeps existing fields and adds onboarding: {complete: boolean, ready: boolean}. Rust computes readiness from usable local access, a connected node and at least one usable model connection. No phone requirement. No API-key requirement for subscription use.
- finish_onboarding verifies readiness, persists completion and opens Tasks in the same window.
- open_main opens Tasks in the same window for everyday Settings.
- open_app_settings accepts {section: machines | permissions | general} and navigates to the fixed PWA Settings section. Native and web Settings share category names.
- Credential refresh does not navigate away from a visible bundled guide or Settings form.

## Verification target

Single window on first run, ready subscription without phone or API key, interrupted setup, normal relaunch to Tasks, native IPC denial from cp and wrong origins/paths, recovery before a full credential, focused form preservation, login consent/cancel and errors, reachable controls at small window sizes, Settings/back/section navigation and actual installed-app inspection.

## Results

- Full browser suite passed 95 tests. Final focused Settings suite passed 7 checks after restricting the native-only navigation alias, including a native-transport renderer test that checks the actual visible panel and preserves phone navigation. Web types, HTML safety and action metadata passed.
- Bundled native UI passed 35 checks. Coverage includes all existing login views and consent/cancel/revoke states, first-run completion, recovery, API key clearing, draft focus, small-window navigation, pending sign-out and retry failures. The held-sign-out retry case failed before its fix with a second completion call, then passed.
- Full desktop suite passed 124 checks. Two later focused window/IPC regressions brought current coverage to 126 checks; the final native binary suite passed all 6. All 19 privileged commands remain refused from task content or other bundled paths, including under a deliberately widened test capability.
- Independent review found and verified fixes for first-frame loading, pending-account navigation, retry bypass and repeated Settings focus. No must-fix findings remain after those changes and the native-only navigation alias correction.
- In installed Alethio, Settings opens in the same main window at Connections. Computer and Phone & access show only their own controls. A harmless unsaved key draft survived Cmd+, and was cleared without saving. Cmd+, kept the Computer category. Appearance, Machines and Permissions were each checked in the actual app after fixing the visible-panel bug caught during that check. No account, API key, phone or LAN setting was changed.
- A controlled relaunch opened the task list directly without the old setup window. The subscription remained signed in with phone pairing off.
- A fresh Codex/gpt-6.1-sol subscription inspection of name-that-llm completed as session 01M79FH4EKR70Z8D9X7YDWZ9W3, with two plan calls and no approval cards. It reported Project branch main and explicitly said Alethio's separate snapshot did not switch, commit or push the original. Its read-only Git command could not resolve an upstream inside the isolated copy, so the answer correctly used recorded source status and did not claim a fresh remote check. An independent original-repository check confirmed main, three modified tracked files, zero ahead/behind commits against locally recorded upstream, and no alethio branches. Untracked files were left intact.

Native screenshots, the completed task accessibility capture and throwaway prototypes are in the chat's outputs/settings-design directory. The installed bundle passed strict signing, resource and architecture checks, and the DMG passed image verification. The local build remains ad hoc signed and not notarized. First-run model authentication was exercised through the native UI state matrix and real boot tests; the actual installed-app check reused the user's existing subscription.
