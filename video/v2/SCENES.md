# Scenes (v2)

44.4 s, 1920x1080, 30 fps. One beat = 0.4 s = 12 frames; one bar = 1.6 s = 48 frames; video bar k starts at k x 1.6 s. Every shot starts on a bar line. Cut timing was measured on the encoded file (frame-difference peaks): every hard cut lands on its bar's first frame; the whip into the team shot (17.6) peaks one frame early because of its outgoing blur.

## Music edit

Source: `../assets/clear-intent.mp3` (150 BPM; source bar n starts at 1.724 + 1.6 n s). Built by `music_edit.py`. Joins are 15 ms equal-power crossfades that end exactly on the bar line.

| Video | Source | Source bars | What it is |
|---|---|---|---|
| 0.0 to 3.2 | 57.724 to 60.924 | 35 to 36 | the big-return hit, so the hook opens on energy |
| 3.2 to 22.4 | 25.724 to 44.924 | 15 to 26 | second groove, from the return after the one-bar break |
| 22.4 to 44.4 | 56.124 to 78.124 | 34 to 47, plus tail | last breakdown bar (the dip), big return, last hit at 77.324 (video 43.6), 0.8 s tail with a 0.3 s fade |

Joins sit at video 3.2 and 22.4. The dip into the laptop shot and the hit on it come from the source's own bar 34 to bar 35, so there is no join at 24.0.

Checks: the 10 ms RMS across each join tracks the source on both sides. The largest sample step at a join is 0.12 at 3.2 and 0.05 at 22.4, against 0.31 to 0.79 elsewhere in the program, so there are no clicks. The level drop at 22.4 (from -10 to -24 dB per beat) is the planned dip. librosa beat tracking on the edit gives 0.395 to 0.406 s spacing (its hop is 11.6 ms) with the same phase in all three segments (-23, -25, -25 ms), so the beat grid runs straight through both joins.

## Shots

| # | Shot | Video time | Bars | Music (source) |
|---|---|---|---|---|
| 1 | Hook: phone fills the frame and buzzes, "Codex wants to run a command"; a tap on Approve once on beat 2 | 0.0 to 1.6 | 0 | 57.724 to 59.324, bar 35 (hit) |
| 1b | Hard cut to the 2x2 wall (laptop · macOS, desktop · Windows, home-server · Linux, cloud · AWS) lighting up; "Every coding agent." / "Every machine." / "One tap." one per beat | 1.6 to 3.2 | 1 | 59.324 to 60.924, bar 36 |
| 2 | Problem: 16 config panels slam in one per beat (skills 12/11/9/12, API key pasted, spend: unknown, who changed this?), counter to "16 things to maintain"; the last row comes twice as fast; last beat collapses everything into one box reading "1" | 3.2 to 9.6 | 2 to 5 | 25.724 to 32.124, bars 15 to 18 (join at 3.2) |
| 3 | Title: "One setup." / "One record." / "One budget." one per beat, then the four harness plates one per beat | 9.6 to 12.8 | 6 to 7 | 32.124 to 35.324, bars 19 to 20 |
| 4 | Fix: one edit in Your setup (skills 12 to 13), all four targets flip to 13 skills on the downbeat, push-in, then "16 → 1" | 12.8 to 17.6 | 8 to 10 | 35.324 to 40.124, bars 21 to 23 |
| 5 | Team: camera pushes lane to lane as the lead spawns Codex on cloud, Pi on desktop, DeepSeek Harness on home-server; pulls back, costs count against budgets; cursor stops the docs branch | 17.6 to 22.4 | 11 to 13 | 40.124 to 44.924, bars 24 to 26 |
| 6a | Dip: "Close the laptop." The lid swings shut over the bar | 22.4 to 24.0 | 14 | 56.124 to 57.724, bar 34 (join at 22.4) |
| 6b | Hit: black for one beat, then "The work goes on." with the session still running on cloud, laptop lid closed, control plane: Cloudflare | 24.0 to 25.6 | 15 | 57.724 to 59.324, bar 35 (big return) |
| 7 | Record: summary, then session log, then raw event #1042 (each zooms through on a bar), approval #1051 and the git commit naming agent and harness. "Every event. One level deeper." | 25.6 to 30.4 | 16 to 18 | 59.324 to 64.124, bars 36 to 38 |
| 8 | Keys: your key, then the gateway, then four session tokens; per-call prices to a $0.138 total. "Your keys never reach the agents." | 30.4 to 33.6 | 19 to 20 | 64.124 to 67.324, bars 39 to 40 |
| 9 | Split: "Say what you want." (one sentence typed, then "Two attempts. Keep one.", Accept) beside "Choose every detail." (pickers snap on every beat) | 33.6 to 38.4 | 21 to 23 | 67.324 to 72.124, bars 41 to 43 |
| 10 | A few clicks: Install / Add machines / Pair phone, one per beat, then the platform row | 38.4 to 41.6 | 24 to 25 | 72.124 to 75.324, bars 44 to 45 |
| 11 | End: Alethio, `ALPHA_LINE`, alethio.pages.dev, @uarayon on X, one per beat; hard cut to black on the last hit | 41.6 to 43.6, black to 44.4 | 26 to 27 | 75.324 to 77.324 (last hit), tail to 78.124 |

Whip pans (motion blur over 3 frames out and 4 in): 3.2, 12.8, 25.6, 30.4, 33.6 (horizontal), and 17.6, 38.4 (vertical). Every other shot change is a hard cut.
