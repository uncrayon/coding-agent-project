# Project and spending controls

## Ground and sketch

The desktop registers source folders and returns their snapshot IDs. Task setup remembers the selected project; Run refreshes that folder and names the resulting snapshot. Recent entries are grouped by source path. The folder picker is a separate native operation, so cancellation must preserve the existing selection.

Use one native selector containing recent folders, the explicit practice option and Choose another folder. A custom combobox would duplicate native keyboard and accessibility behavior without adding a needed interaction.

Task limits already model an absent dollar cap as `budget.nanousd: null`. Creation, child budgets, node fences and leases preserve that value. Reuse that representation instead of adding a wire-level unlimited flag. In the UI, a limited/unlimited choice retains the amount draft so switching back restores it. The default, token limit and time limit stay unchanged.

## Throughput checkpoint

- Blocking first steps. Verify nullable dollar caps through the existing backend before changing the UI.
- Independent workstreams. One worker owns the web controls and browser checks; another owns backend behavior verification. Root owns integration, review, installed-app verification and delivery.
- Shared mutable state. Workers have disjoint file ownership. Root waits for their changes before building resources and updating the installed app.
- Smallest safe decomposition. Reuse the native selector, current folder picker and nullable budget field. No new protocol or custom menu is needed.

## Verification target

Check capped defaults, explicit unlimited submission in both experiences, restoring the previous amount, and loaded unlimited session presentation. Verify no dollar default is substituted by creation or helper inheritance, usage remains recorded, and token limits still apply. In the installed app, check recent-folder selection, native picker cancellation, the unlimited toggle and a clean final composer with the actual project selected.

## Results

- The full browser suite passed 87 tests. Both experiences submit an explicit null dollar cap; changing back restores the limited amount and validation. Loaded unlimited sessions and loading limits have distinct labels in both views.
- Real-workerd carry and conversation suites passed 27 checks. An uncapped root and its helper retained null dollar limits, received a lease above the usual dollar cap, and recorded spending. The same task still stopped at its token cap. An uncapped conversation still stopped at its wall-time limit.
- The real gateway regression passed. A null dollar fence admitted a request that the default dollar cap refused, and the completed call still recorded its cost. No backend production changes were necessary.
- Web and control-plane TypeScript, HTML safety, UI action metadata and diff checks passed. Independent review found no concrete P1/P2 issue.
- The installed macOS app showed one project selector with recent projects and Choose another folder. Keyboard selection changed the project and working copy. Cancelling the native folder picker retained the selected project. The unlimited toggle disabled the amount, showed the uncapped explanation, and restored the prior amount when unchecked.
- The app was left on a clean composer with the actual project selected and the default limited mode. No model call or source edit was needed for these native checks. The signed app and DMG passed signature, resource and image checks. Native screenshots and raw logs remain local.
