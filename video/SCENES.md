# Scenes

## Soft Architecture (default)

About 99.5 BPM (a beat every 0.600 s), 74.344 s. The timing slips about a third of a beat near 28 s, so cuts sit on detected beats rather than a fixed grid.

| # | Scene | Start | Music |
|---|---|---|---|
| 1 | The problem | 0.000 | intro, off the grid |
| 2 | Title | 6.478 | groove enters |
| 3 | One setup | 12.481 | phrase |
| 4 | One record | 19.691 | the drop (bass jumps from -68 to -13 dB) |
| 5 | Keys | 26.889 | phrase |
| 6 | Teams of agents | 31.289 | pulls back, builds to a hit at 36.688 |
| 7 | Every machine | 39.079 | phrase |
| 8a | Say what you want | 44.489 | falls into the breakdown |
| 8b | Choose every detail | 51.107 | deepest point |
| 9 | A few clicks | 57.678 | big return |
| 10 | Approvals on the phone | 62.497 | phrase, peak at 65.480 |
| 11 | End card | 69.079 to 74.344 | groove ends, tail |

## Clear Intent

Music: "Clear Intent" (`assets/clear-intent.mp3`), 150 BPM, 4/4. One beat = 0.4 s, one bar = 1.6 s; bars start at 1.724 + 1.6 n s (the track opens with a pickup).
Total: 78.924 s, to the end of the track's tail. Every cut is a hard cut on one of the track's bar lines, at its section changes:
intro hit 6.524, full groove 12.924, one-bar break 24.124 to 25.724, breakdown 44.924, big return 57.724, last hit 77.32.
Scene timelines were authored on a 96 BPM grid (A(bar, beat) in `index.html`) and are scaled to each scene's real length (`CUTS`).

| # | Scene | Start to end | Music | On screen | Energy |
|---|---|---|---|---|---|
| 1 | The problem | 0.000 to 6.524 s | intro | "Every new agent adds another setup to maintain." Three cards build in on beats: each harness keeps its own copy (skill counts that disagree), each machine is an island, nobody can say what happened. | calm |
| 2 | Title | 6.524 to 12.924 s | rise on the intro hit | "One setup, one record, one budget for every coding agent." in four phrases, then the four harness plates (CC, CX, PI, DS). | calm, rising |
| 3 | One setup | 12.924 to 19.324 s | full groove | One registry (skills, MCP, instructions, knowledge, policy) written into each harness's own paths. One skill is added; all four targets update to 13. | building |
| 4 | One record | 19.324 to 25.724 s | groove, one-bar break at the end | Summary rows open down to the raw events log (seq, actor, type, payload), the approval payload opens, then the git commit naming agent and harness. | building |
| 5 | Keys | 25.724 to 30.524 s | return after the break | Harness to gateway to provider flow, short-lived session token, per-call prices and total, one tool policy for all four harnesses. | building |
| 6 | Teams of agents | 30.524 to 38.524 s | full | Claude Code lead with Codex (cloud), Pi (desktop) and a docs agent. Costs count up against budgets, result checked, a cursor clicks Stop on one branch (cancelled glyph, struck name). | peak |
| 7 | Every machine | 38.524 to 44.924 s | full | laptop, desktop, home-server, cloud list. The laptop lid closes; the control plane moves to Cloudflare and the session keeps running on cloud. | calm |
| 8a | Say what you want | 44.924 to 51.324 s | breakdown | Intent typed, recipe and estimate, cursor clicks Start, then "Two attempts. Keep one." with attempts A and B; cursor clicks Accept (the only brass fill). | building |
| 8b | Choose every detail | 51.324 to 57.724 s | breakdown, building | Intent typed, pickers (harness, model, effort, machine, workspace) fill in and change, "Open raw events". | building |
| 9 | A few clicks | 57.724 to 62.524 s | big return | Install bar, one-time code, QR-style pairing graphic, platform list. | building |
| 10 | Approvals on the phone | 62.524 to 70.524 s | full | Phone: push banner, Sessions list, approval card ("Codex wants to run a command"), cursor taps Approve once, card becomes "Approved once", Codex keeps running. | peak |
| 11 | End card | 70.524 to 78.924 s | last phrase, last hit 77.32, tail | Wordmark "Alethio", tagline, "Alpha opening soon", alethio.pages.dev, @uarayon on X, trademark line. | resolve |

A row of 49 hairline ticks at the bottom of every frame marks the current bar of the music.
