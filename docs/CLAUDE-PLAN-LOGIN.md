# Claude plan sign-in for the Claude Code harness: decision record

Status: **open, waiting on the owner's call on the terms (§4).** Nothing in
this record is built yet. Written 2026-11-28.

## 1. The ask

A user signs in with their Claude account (Pro or Max) from the desktop
app's Settings. Sessions on the Claude Code harness then use that plan. No
other harness (codex, pi, dsh, opencode), API helper or gateway path may use
the Claude sign-in, its models or its tokens, and the server side refuses
every other pairing, not just the picker.

## 2. Sources (read 2026-11-28)

| Source | What it says, in short |
|---|---|
| [Claude Code: Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), "Authentication and credential use" | Third-party developers may not offer Claude.ai login in their own applications, nor route requests through Free, Pro, Max or Ultra plan credentials on their users' behalf. They may not collect, store or intermediate Claude.ai credentials or session tokens; sign-in must complete through Anthropic's own flow. This does not stop an end user signing in to the unmodified Claude Code binary with their own subscription, "including where a platform hosts Claude Code". The binary must not be modified. Products may say they run Claude Code in plain text, but may not use its name or logo as their own. |
| Same page, "Can customers offer Claude Code in their products?" | Each end user authenticates with their own API key, subscription or cloud-provider credential. Customers may not pay for, resell or intermediate Claude usage for their end users. |
| [Claude Code: Authentication](https://code.claude.com/docs/en/authentication) | Pro, Max and Ultra users log in with their claude.ai account through `/login` or `claude auth login`. On macOS the credential lives in the Keychain (falling back to `~/.claude/.credentials.json`); with `CLAUDE_CONFIG_DIR` set, the file lives under that directory. `claude setup-token` prints a one-year OAuth token for `CLAUDE_CODE_OAUTH_TOKEN`, meant for CI; it saves nothing. |
| [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview) | Unless previously approved, Anthropic does not allow third-party developers to offer claude.ai login or rate limits for their products, including agents built on the Agent SDK; use API keys instead. The SDK is under the Commercial Terms, including when it powers products for end users. |
| [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) (effective 2025-10-08) | No sharing of account credentials. No automated or non-human access except through an API key or where Anthropic explicitly permits it. Silent on Claude Code, the CLI and the SDK. |
| Earlier research, `docs/M5.2-PHASE2-PLAN.md` "Facts" (read 2026-11-09) | The same two clauses; "no source addresses an orchestrator that launches the user's own `claude`" [U]. |

None of these pages mentions ACP, Zed or `claude-agent-acp`.

## 3. How Alethio runs Claude Code today

`apps/node/src/launch.rs` `claude_code()` starts Zed's `claude-agent-acp`
(built on the Agent SDK) with `CLAUDE_CODE_EXECUTABLE=<the user's own
claude>`, a throwaway session home (`HOME`, `CLAUDE_CONFIG_DIR=<home>/.claude`)
and `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN` pointing at the node's
gateway with a session token. The gateway pays with an API key the user
gave. The desktop bundle carries neither the CLI nor the SDK (ARCHITECTURE
§6.2, M5 decision).

## 4. What is clear and what is not

**Clear, and the design follows it whatever the owner decides:**

1. Alethio must not run its own Claude OAuth, and must not read, store,
   copy or forward a Claude credential: no Keychain reads, no
   `.credentials.json` copies, no `setup-token` token in env, nothing
   through the gateway. This rules out the ChatGPT design (a broker that
   holds the grant and adds the bearer).
2. The only sign-in that can be compliant is the user's own unmodified
   `claude` doing Anthropic's own flow (`claude auth login`) and storing its
   own credential in the user's Keychain.
3. Plan sessions must reach Anthropic only from the user's `claude`, with
   no `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`, so the gateway never
   sees plan traffic.
4. No "Claude Code" in Alethio's name or logo; labels may say a session
   runs Claude Code.

**Unclear — needs the owner (stop point):**

- **A. The SDK clause.** Alethio's Claude Code harness is `claude-agent-acp`,
  an agent built on the Agent SDK, and the SDK overview says such products
  may not offer claude.ai login unless Anthropic approved it. The legal
  page's end-user carve-out ("including where a platform hosts Claude
  Code") points the other way for the user's own binary. Which reading
  governs a desktop app that launches the user's binary through an
  SDK-based adapter is not stated anywhere. Unless Alethio has Anthropic's
  approval, shipping this rests on the carve-out reading at the owner's
  risk. (The Phase 2 plan already made "Commercial Terms precondition
  recorded" a gate, G2.)
- **B. "Offer Claude.ai login".** A Settings button labelled "Sign in with
  Claude" that looks like the ChatGPT one is, on a plain reading, Alethio
  offering Claude.ai login in its own app, even if the button only starts
  the user's `claude auth login`. A narrower UI reads closer to the
  carve-out: Settings shows the status that `claude auth status` reports,
  and "Sign in" opens Terminal running the user's own `claude auth login`,
  worded as Claude Code's own sign-in rather than Alethio's.
- **C. Sessions while away.** Starting plan sessions from the phone while
  nobody is at the Mac may read as automated access (Consumer Terms) or as
  routing requests on the user's behalf. The ChatGPT side has an explicit
  consent line for this; the Claude side has no matching permission in
  Anthropic's text.

## 5. Proposed design, if the owner accepts the carve-out reading

- **Policy.** `login-policy.json` gains provider `anthropic` with
  `harnesses: ["claude-code"]` and `sign_in: { "cli": "claude" }` (no
  broker); `LOGIN_PAIRS` gains `(Anthropic, "claude-code")` only. The TS and
  Rust parsers keep `claude-code` legal for `anthropic` alone.
- **Sign-in, status, sign-out (desktop Settings).** The native shell runs
  the user's `claude` only: `claude auth status --json` for status
  (account email and plan; no token in the output), Terminal running
  `claude auth login` for sign-in, and `claude auth logout` for sign-out.
  Alethio stores nothing but "on/off" for the node.
- **Plan launch.** A Claude Code session on `anthropic` drops the gateway
  variables and the per-session `CLAUDE_CONFIG_DIR`, so the user's `claude`
  finds its own Keychain item. Its cost: the session shares the user's
  `~/.claude` (settings, history) and its harness can read the Keychain
  item, which the Phase 2 plan's sandbox analysis covers (`GAP
  inner_sandbox_deny_list_only`).
- **Refusals, server side.** The control plane refuses a `ModelSource::Login
  { anthropic }` for any harness but `claude-code`; the node's `EffectivePairs`
  refuses it at launch; the gateway refuses any `anthropic` login route
  (it has no Claude credential to use anyway). Tests use the existing fake
  providers, a stub `claude` that prints canned `auth status` JSON, and no
  real sign-in.
- **Picker.** "Your Claude plan" models appear only when the harness is
  Claude Code and the node reports the login on.
