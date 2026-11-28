A design system for a desktop and phone app that runs coding agents (Claude Code, Codex, Pi, DeepSeek Harness, OpenCode) on any model and any of the user's machines. It is built like an instrument: a calm graphite ground with a verdigris bias, hairline scales, mono figures, and one brass accent that marks where a human hand is needed.

"Alethio" is a working name. It appears only as a plain wordmark set in `heading` or `display`; nothing in the identity depends on it, so swapping the name changes text only. There is no logo mark.

## Principles

1. **Nothing hidden.** Every surface can be opened one level deeper, down to the raw event. Each card, row and message carries a depth link (`DepthLink`, `accent-ink`, mono, ending in ›) that names where it goes: "Raw event #1042 ›", "Brief ›", "3 tool calls ›". The deepest level is always the `EventRow`.
2. **Exact over friendly.** Show the command, the path, the model id and the cost as they are. Summaries sit on top of the exact thing, never instead of it.
3. **One accent, one meaning.** Brass (`accent`) is spent on the single primary action and on pending human decisions. If a screen has two brass fills, one of them is wrong.
4. **Attention is the budget.** Only `status-waiting` gets a tinted ground. Everything that does not need a person stays neutral.
5. **Provenance on everything.** Who did it (agent, harness, model), where (machine), when (time, seq) and what it cost, in `mono-figure`.

## Voice

Plain, exact, and named the way users already name things.

- Use the product names people know: Claude Code, Codex, Pi, DeepSeek Harness, OpenCode; machines by the name the user gave them ("laptop", "ec2-builder", "home-server").
- Say what happened with the subject first: "Codex wants to run a command", "tests finished: 2 failed, 141 passed", "home-server is offline. 1 task queued."
- Buttons are verbs with their scope: "Approve once", "Allow for this session", "Queue on home-server", "Open raw events". Never "OK", never "Submit".
- Sentence case everywhere except `label` (uppercase field labels). No exclamation marks, no emoji, no "Oops".
- Numbers carry units: `$0.42`, `18.3k tok`, `2m 14s`. Costs always in USD with two decimals.
- Event types, tool names and ids are shown verbatim in mono (`approval_request`, `shell`), never translated into friendlier words.
- Errors say what failed, where, and what the user can do: "Login expired for Codex on laptop. Sign in from Codex, then retry."
- Do not claim a login: harnesses own their auth. Say "Signed in through Claude Code", not "Connected your Anthropic account".

## Color

Neutrals are graphite with a verdigris (blue-green, hue 200) bias in both themes; the accent is brass. Dark is the primary theme and the daily driver; light is designed to the same rules.

- Grounds, from back to front: `bg` (window), `surface` (panels, thread), `surface-raised` (Composer, cards, menus). `surface-sunken` holds raw material: payloads, code, terminal output. `surface-hover` for hover and selection.
- Text: `ink` for primary, `ink-muted` for metadata, `ink-faint` for seq numbers and placeholders. All three hold 4.5:1 on `surface`, `surface-raised` and `surface-sunken` in both themes.
- Borders: `line` hairlines divide; `line-strong` outlines controls and draws tree guides (3:1).
- Accent: `accent` fill with `on-accent` text for the primary action; `accent-ink` for depth links and the active picker; `accent-wash` as the ground of a pending decision.
- Focus: `focus` (cyan-blue), 2px solid, offset 2px, so it lands on the surface and stays 3:1 on every ground including next to brass.

### Agent status

| Status | Token | Glyph | Meaning |
| --- | --- | --- | --- |
| Running | `status-running` | spinning arc | An agent is working. |
| Waiting for approval | `status-waiting` | filled diamond | A person must decide. The only tinted pill. |
| Blocked | `status-blocked` | barred circle | Cannot continue: budget hit, dependency, machine offline. |
| Done | `status-done` | check | Finished. |
| Failed | `status-failed` | cross | Ended with an error. |
| Cancelled | `status-cancelled` | slashed circle | Stopped on purpose. Neutral, struck through. |

The six differ in lightness as well as hue (dark theme, brightest first: waiting, running, done, blocked, failed, cancelled; light theme: waiting, done, cancelled, running, blocked, failed), and each has a distinct glyph and a word. Never show a status by colour alone. In dark, failed and cancelled are close in lightness; the cross versus slashed-circle glyph and the strikethrough carry the difference.

### Harness identity

Harnesses are told apart by name and a two-letter mono monogram on a neutral plate (`HarnessChip`: `chip-bg`, `chip-line`, `chip-ink`): CC Claude Code, CX Codex, PI Pi, DS DeepSeek Harness, OC OpenCode. No vendor logos, no vendor colours, ever. A model id follows the plate in mono when it matters.

## Type

- **Instrument Sans** (Google Fonts) for interface text: `display`, `title`, `heading`, `body`, `small`, `label`.
- **IBM Plex Mono** (Google Fonts) for everything exact: `mono` for commands and paths, `mono-log` for event rows and payloads, `mono-figure` for cost, tokens, seq and durations, `mono-plate` for harness monograms.
- Set every number that can change while streaming in `mono-figure` (tabular), so digits never jump.
- Body copy is 14px; this is a dense tool. Do not go below 11px.

## Space, shape, depth

- Spacing steps are named by their pixel value: `space-2` to `space-48`. Dense rows use `space-6` vertical padding at `size-row` (28px) height; panels use `space-16`.
- Radii are small and few: `radius-xs` (2px) for plates and wells, `radius-sm` (4px) for controls and rows, `radius-md` (6px) for cards and the Composer. `radius-full` is for status pills only. Nothing else is round.
- Boundaries are hairlines, not shadows. `shadow-pop` is for menus and popovers only.
- Cards are outlined on all four sides or not at all. No coloured left edges.
- The instrument scale: tree guides, timeline ticks and table rules use `line-strong` at 1px. This is the system's one ornament.

## Layout

- Desktop: sidebar of sessions (`size-sidebar`), central thread (max `size-thread`), Composer pinned at the bottom of the thread, a one-line status bar at the window bottom with machine, harness, cost so far and tokens.
- Low-level and high-level mode share these components. High level shows fewer rows, never different facts; each high-level row links one level down.
- Phone: one column, the same list items and the same ApprovalCard, full width, with the three answers as full-width buttons at the thumb.

## Iconography

There is no icon set yet. The status glyphs (in `StatusGlyph`) are drawn on a 12px grid with a 1.6px stroke; new icons follow that grid and stroke, single ink, `currentColor`. No emoji anywhere. Harnesses never get icons; they get plates.

## Motion

Only the running arc spins (1.1s linear). Streaming text appears without fades. Respect `prefers-reduced-motion`: the arc stops and stays legible as a quarter ring.

## Components

`Composer`, `EventRow`, `ApprovalCard`, `AgentTreeNode`, `StatusPill` (with the `HarnessChip` plate), `SessionListItem`. Helpers in the same bundle: `HarnessChip`, `StatusGlyph`, `DepthLink`, `EffortMeter`. All live on `window.Alethio` and read their values from the tokens; load `components/bundle.css` after `tokens.css`.

## Loading it

On a page or a Design canvas, load in this order: `tokens.css`, then `components/bundle.css` (it imports Instrument Sans and IBM Plex Mono from Google Fonts), then React 18 and ReactDOM 18, then `components/bundle.js`, which defines `window.Alethio`. Set `data-theme="dark"` or `data-theme="light"` on a root element; dark is the default. Components take plain props as listed in `components/index.d.ts`; markup around them uses the `var(--…)` tokens directly.
