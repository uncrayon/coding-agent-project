# Notes for agents working in this repo

## Credentials in cloud sessions

Credentials come two ways. Check both before calling one missing:

1. **Network secrets.** The session's HTTPS proxy injects them into requests to
   their host; they never appear as env vars or files. Test with a real call.
2. **Environment variables** on the cloud environment: `CLOUDFLARE_ACCOUNT_ID`,
   `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCESS_KEY_ID`,
   `CLOUDFLARE_SECRET_ACCESS_KEY`, `CLOUDFLARE_S3_API_ENDPOINT` (R2's S3 API),
   `OPENROUTER_API_KEY`. They are set when the session's container starts, so a
   session started before they were added will not see them.

The Cloudflare test Worker `m0-2-portability` is kept on the account on purpose
for later spikes.

| Host | Used for | How to call it |
|---|---|---|
| `api.cloudflare.com` | Deploying Workers / Durable Objects (account-scoped token) | `CLOUDFLARE_API_TOKEN=proxy-injected npx wrangler … deploy`; get the account id from `GET /client/v4/accounts`. `/user/tokens/verify` rejects account-scoped tokens, so do not use it as the check. |
| `api.deepseek.com` | DeepSeek models (Anthropic- and OpenAI-format APIs) | Set the key variable the tool reads (`ANTHROPIC_AUTH_TOKEN`, `DEEPSEEK_API_KEY`, …) to `proxy-injected`. |
| `api.github.com` / `github.com` | Repo, Actions runs and artifacts, pushes | `gh api …`, `gh run list/watch/download`. The proxy injects the token, so `gh auth status` reports `GH_TOKEN` invalid even though calls work: test with `gh api repos/<owner>/<repo>` instead. |
| `openrouter.ai` | Any model through one key (OpenAI-format API; Anthropic-format for Claude Code) | `OPENROUTER_API_KEY` env var (not a network secret). |

Never print, log or commit a real key.

## Where things are

- `docs/ARCHITECTURE.md`: the design, decisions and open questions.
- `spikes/`: throwaway M0 prototypes; `spikes/README.md` is the contract.
