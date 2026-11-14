# Settings visual identity

## Reproduction and cause

The user's November 12 recording and installed Alethio reproduced a visible change at Machines. Connections, This computer and Phone & access used the bundled document. Machines, Permissions and Appearance used the control-plane document with a separate sidebar, title hierarchy, content alignment, controls and footer. The native document followed the OS theme, while the web document used its own saved preference. Both copied the same palette but had different surface usage, radius values and font smoothing.

Reviewed the authoritative MVP Settings artboard and design system. The design system specifies Instrument Sans, IBM Plex Mono, a 14px body, 2/4/6px radii, graphite and verdigris surfaces, hairline boundaries and restrained brass actions.

## Design and ownership

The user selected layout A in the earlier three-layout comparison. Retain A and fix its inconsistent implementation. Compared two structural fixes. A shared stylesheet and matching shell preserve the native security boundary with few moving parts. An iframe shell adds focus, sizing, history and messaging problems. Choose shared styles.

Canonical design tokens and Settings chrome live in the bundled UI directory and are imported by both builds. One finite dark, light or system preference belongs to the desktop configuration. The control-plane document can only read or write that appearance preference through its dedicated route. Native account, key, phone and network commands still require the exact trusted document and finite theme query.

Both documents receive the finite desktop theme in their navigation URL and apply it before stylesheet paint. The web page refreshes it from desktop configuration before rendering. Client navigation preserves it. A failed read retains the native-provided value rather than a stale cache. Theme changes are persisted before changing the displayed preference. Save failures retain the current selection.

Throughput checkpoint: the native worker owns shared styles, native configuration, routes and boot checks. Root owns web markup, web appearance, integration, builds and installed-app verification. A separate test worker owns visual identity regression checks. Astra high and Terra high independently inspect both references and interact with the installed app. No concurrent agent controls the app during a review.

## Regression evidence

The new browser check first failed against the incomplete shell:

```text
native Settings keeps one design identity across categories in dark
locator.waitFor: Timeout 30000ms exceeded.
waiting for locator('.settings-header h1') to be visible
0 passed; 1 failed
```

Its next run found different wordmark rendering caused by web-only font smoothing. Shared font smoothing corrected the mismatch. The final check compares actual loaded fonts, literal design tokens, shell geometry, card and control styles, and identical navigation-chrome screenshot bytes in dark, light and system themes. It also covers appearance persistence and refused saves. Native UI checks hold status pending to verify prepaint light appearance and system changes.

The initial independent installed-app scores were Astra 5.5/10 and Terra 4/10. Both identified the shell transition as blocking.

## Verification and review corrections

- The final browser suite passed 102 checks. The identity suite includes seven checks for geometry, visual chrome, palette, fonts, controls, persistence, refused saves and prepaint appearance.
- Native UI passed 37 checks, including held-status light and system appearance before readiness and the existing first-run, login and draft behavior.
- The full native suite passed 129 checks. A real failed configuration write initially left Light in memory after returning an error. Saving a candidate before publishing it fixed that failure. All twelve boot checks and then the full suite passed. Seven final native binary checks cover authoritative appearance on startup, task return, app Settings and credential refresh, including native focus preservation. A browser-only heading regression found in review was also corrected.
- Web types, HTML safety, action metadata, JavaScript syntax and diff checks passed. No new application-code comments or lint/type suppressions were introduced.

The corrected build is installed. Its first startup requested macOS Keychain authorization; Computer Use explicitly refuses Apple SecurityAgent. The user handled the protected prompt and Alethio opened the task list. The installed bundle passed strict signing, resource and architecture checks. Its DMG passed image verification. The build remains ad hoc signed and is not notarized.

## Council review

Astra high personally reviewed the MVP Settings artboard, the design system and all six categories in the final installed app. Its Settings identity score is 9.0/10. It verified dark, light and system transitions, both Back to tasks paths and Cmd+,. Original Dark was restored. It found no persistent style jump or clipped controls. Nonblocking polish remains in the machine-card pill wrapping, executable IDs on This computer and the header's machine-count copy.

Astra's cold restart requested Keychain authorization again. A process sample confirmed the boot thread was waiting in SecretStore::get and SecItemCopyMatching, before sidecars started. The user handled the new protected prompt. Astra observed the task-list screen in Dark; root then confirmed all fourteen sessions had loaded, with zero running tasks.

Terra's interim source review found that stale web storage could disagree with the desktop before a preference fetch completed. A runtime regression reproduced dark instead of light on a failed read. Native navigation now supplies the authoritative theme on both document types, and web startup and client navigation preserve it. The new test passes along with the final browser suite.

Both reviewers accepted the exact corrected installed build after interacting with it and the references:

| Reviewer | Final Settings identity score | Live verification |
| --- | --- | --- |
| Astra, high | 9.0/10 | Hydrated task list at theme=dark, category navigation, Light across native and control-plane documents, restored Dark. No material visual regression or wrong-theme flash observed. |
| Terra, high | 9.0/10 | All six categories, Dark/Light/System across both documents, both Back to tasks paths, Cmd+,. No material blocker. |

The chosen full-window design remains more spacious than the dense MVP reference, especially Appearance and a single machine. Both reviewers treated that as consistent with the approved direction. Minor labels and machine-pill wrapping remain polish rather than blockers. Root saved final Connections and Machines screenshots, then left all fourteen sessions visible on the task list with Dark restored. Evidence is in this chat's outputs/settings-identity directory. The final installer passes signature, resource, architecture and disk-image checks.

## Principles applied

Fix Root Causes and Encode Lessons in Structure led to one shared stylesheet instead of matching two copies by hand. Model the Domain kept appearance finite and section metadata explicit. Experience First kept the approved layout stable across categories. Exhaust the Design Space compared shared chrome with a frame-based alternative and retained the simpler shared presentation. Prove It Works required real fonts, pixel comparison, failed-then-passing behavior checks and two independent installed-app reviews.
