# Landscape research

What we learned about other projects and platforms while designing the
architecture (November 2026). Each entry: what it is, what we take from it, and
the source. Decisions that came out of this live in `docs/ARCHITECTURE.md`; the
spike evidence lives in `spikes/`.

## Direct competitor

**Alethe Agents** (github.com/Kc1t/alethe-agents). Open source, "the
multi-agent coding workspace": a local-first Tauri desktop app that runs Claude
Code, Codex, Copilot and shells side by side, with orchestration and phone
control. About 1.1k stars. The author asserts rights to the "Alethe" name in
`TRADEMARK.md`. Closest product to ours found so far; worth a proper teardown
before M2 (what it does on multi-harness config, sub-agents, durability,
remote nodes).

## Harnesses and protocols

- **DeepSeek Harness (`dsh`)**, github.com/deepseek-ai/deepseek-harness. MIT,
  developer preview, "everything is a plugin" on Cordis. Has an ACP server
  (`dsh --profile acp`), sub-agents backed by Claude Code / Codex, a team task
  board with compare-and-set claims, MCP, skills, computer use, a remote API
  with per-peer access control. We compete one level up and support it as a
  harness (ARCHITECTURE §6.1).
- **dsh-superagent-prototype**, github.com/deepseek-ai/dsh-superagent-prototype.
  Research prototype: a proactive GitHub/Feishu-triggered agent bundle for dsh.
  Ideas taken: Sources that open work items; spend as little human attention as
  possible.
- **ACP (Agent Client Protocol)**, agentclientprotocol.com. Our harness
  interface. Claude Code via `@agentclientprotocol/claude-agent-acp` (Zed's
  packages are deprecated renames), Codex via `codex-acp`, Pi via community
  `pi-acp` forks (MVP quality), dsh built in. Stable ACP cannot show a
  harness's native sub-agents or a trustworthy cost/served model (spike M0-3).
- **A2A**, Agent2Agent protocol. v1.0 (some implementations still on 0.3);
  Agent Card at `/.well-known/agent-card.json`. We use its data model
  internally (ARCHITECTURE §8.7).

## Models and auth

- **DeepSeek** offers an Anthropic-format API at `api.deepseek.com/anthropic`,
  so Claude Code runs on it via `ANTHROPIC_BASE_URL`; it ignores
  `anthropic-beta`/`anthropic-version` and maps Claude model names to its own.
  Claude Code then reports the model as "opus" and mis-prices cost (M0-3).
- **Anthropic** forbids using a Claude subscription in third-party harnesses
  and enforces it. **OpenAI** staff have publicly encouraged using a ChatGPT
  login in third-party harnesses (Pi and OpenCode support it), but the terms do
  not say so explicitly. Hence the per-provider auth policy and the auth broker
  (ARCHITECTURE §6.2). OAuth refresh-token rotation is why tokens must not be
  copied between harnesses.
- **OpenRouter** gives any model through one key; planned as a gateway provider.

## Durable Objects runtimes

- **Celld** (celld.dev, Deno, Apache-2.0, beta v0.6.x). Self-hosted Durable
  Objects with the Cloudflare API; per-cell SQLite replicated to your bucket;
  no Windows; plaintext peer traffic; rejects Cloudflare-only config keys and
  class rename/delete migrations. Same bundle ran identically on workerd,
  Celld and Cloudflare (M0-2).
- **workerd** (Cloudflare's open-source runtime). `localDisk` DO storage is
  marked experimental but held up under kill -9 (M0-1). Ships binaries for
  macOS, Linux and Windows.
- **Cloudflare Artifacts** (beta). Git-compatible versioned storage built on
  Durable Objects, one DO per repo, git server in Wasm. Cloudflare-only, so we
  build our own portable `repo` remote instead (M0-5).

## Source control for agents

- **OpenAI Pando** ("Scaling Git at OpenAI", Nov 2026). Internal Git backend:
  pushes stored as immutable packfiles, per-ref compare-and-swap, causal
  consistency, trunk-only advertisement on push, `packfile-uri` fetches,
  LSM-style pack compaction. Built in 10 weeks with agents, conformance suite,
  deterministic simulation, TLA+/Lean. Basis of our "baby Pando" (M0-5).
- **Anthropic Scion** (anthropic.com/research/redesigning-source-control, Oct
  2026). In-house git replacement: server-side changesets in a WAL, no global
  merge lock, conflicts fixed by agents after merge, derived indexes, review
  intent over lines. Not open source.
- **Google Scion** (GoogleCloudPlatform/scion). Different project: an
  experimental multi-agent testbed giving each agent a container, worktree and
  credentials. Pattern behind our `container` workspace provider.
- **Zed DeltaDB** (delta.dev/deltadb, beta). CRDT history where every edit is
  tied to the conversation that produced it; git kept for commits/branches.
  Source of our provenance and rewind ideas; licence and embeddability not
  stated.
- **Dolt**. Versioned SQL database with branches; candidate `dolt` workspace
  provider, cannot run inside a DO.

## Computer use

- **cua** (trycua). Computer-use agents with sandboxed VMs; our CUA manager
  wraps it with VM-by-default and host control as an explicit opt-in.

## Developer tooling we adopted

- **pstack** (cursor/plugins, Lauren Tan). Claude Code plugin with the
  poteto-mode workflow; enabled for this repo in `.claude/settings.json`.
