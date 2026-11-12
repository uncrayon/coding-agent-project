# Alethio screen implementation

## Workflow

- [x] Read the Principles section of poteto-mode.
- [x] Frame. Inspect the repository, original ten screen sources and user recordings.
- [x] Design the workflow. Ground, sketch two structures, compare and choose.
- [x] Run the loop. Build and verify each unit below.
- [x] Keep the audit trail. Append decisions and evidence as work progresses.
- [x] Verify and hand back. Inspect the running native app and screen captures.

## Units

1. Shared shell, exact design tokens, grouped directory, responsive navigation and task composer.
2. Live session, Markdown, inline approvals, agent and budget inspector, complete raw events screen.
3. Settings and machine tables, phone sessions and approval details.
4. High level start, working, result and phone views backed by sessions, events, trees and task board.
5. Native folder selection, node-local repository registration and accurate sandbox context. Resolve desktop approval recovery.
6. Screen-specific browser checks, actual native app checks, regression suites and fresh DMG.

## Done predicate

All ten reference screen states render with the reference layout at desktop and phone sizes. Controls use real application APIs. Small windows retain reachable controls. A native user can select an actual repository, start a task, receive streamed formatted messages, approve actions from an eligible device and inspect full event payloads. The selected project is usable inside the existing sandbox. No duplicate turn-result prose or literal Markdown fences. Existing login and transport checks still pass.

## Throughput checkpoint

Ten screens, one shared shell, two blocker families and one desktop bundle. Three concurrent workers at most, split by owned files. Reuse existing protocol and services. Parent owns integration, source review, app verification and final bundle. Stop adding scope when a visible control lacks a real capability; implement that capability or state the limitation clearly.

## Rigor

Visual comparisons plus behavior checks. Runtime evidence for repository and approval boundaries. Keep production user data and credentials out of test fixtures. No deployment, merge or push is part of this request.
