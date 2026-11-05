# M0 spikes

Throwaway prototypes that settle the riskiest assumptions in
[`docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) §12 before anything is built
on them. Nothing here is production code. Each spike ends in a verdict, not a
feature.

## Contract for every spike

1. **One decision.** The spike's `README.md` opens with the question it
   answers, stated as a yes/no or an A/B choice.
2. **Own directory only.** Write only inside `spikes/m0-<n>-<name>/`. Do not
   edit `docs/`, other spikes, `.claude/`, or anything outside the repo except
   tool caches.
3. **Do not commit or push.** The coordinator reviews and commits.
4. **One rerunnable lever.** A single entry point, `./run.sh`, that installs
   what it needs, runs the experiment end to end, and prints observations as
   `OBSERVE <name>: <value>` lines and a final `VERDICT: PASS|FAIL|PARTIAL
   <one line>`. It must be safe to run twice in a row.
5. **Observe the real thing.** Restart the real process, read the real
   SQLite file, run the real `git` client. No mocks standing in for the thing
   under test. If something cannot be reached from this container, say so as
   `BLOCKED <what>: <why>` and test everything else.
6. **Pin versions.** Record the exact versions of every runtime and library
   used in the spike's `README.md`.
7. **Ports.** Use only the range assigned in your brief.
8. **README sections:** Question · Setup (versions) · What run.sh does ·
   Observations (paste the real output) · Verdict · Surprises · What this
   changes in the architecture doc.

## Spikes

| # | Directory | Question |
|---|---|---|
| 1 | `m0-1-workerd-local/` | Can a workerd sidecar give us SQLite Durable Objects with alarms that survive a process restart? |
| 2 | `m0-2-portability/` | Does the same bundle run unchanged on Celld and Cloudflare? |
| 3 | `m0-3-acp/` | Can a Rust ACP client drive Claude Code (on DeepSeek) and `dsh`, and map their updates to our event shape? |
| 4 | `m0-4-replication/` | Can we replicate a DO's event log between two workerd instances with lease fencing so there is never a second writer? |
| 5 | `m0-5-baby-pando/` | Can a `RepoDO` serve `git push` and `git clone` with packs in blob storage and ref CAS? |
