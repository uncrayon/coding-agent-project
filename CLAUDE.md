# Notes for agents working in this repo

## Credentials in cloud sessions

API credentials are configured on the cloud environment as **network secrets**.
The session's HTTPS proxy injects them into requests to their host, so they
never appear as environment variables or files. Do not report a credential as
missing because an env var is empty.

| Host | Used for | How to call it |
|---|---|---|
| `api.cloudflare.com` | Deploying Workers / Durable Objects (account-scoped token) | `CLOUDFLARE_API_TOKEN=proxy-injected npx wrangler … deploy`; get the account id from `GET /client/v4/accounts`. `/user/tokens/verify` rejects account-scoped tokens, so do not use it as the check. |
| `api.deepseek.com` | DeepSeek models (Anthropic- and OpenAI-format APIs) | Set the key variable the tool reads (`ANTHROPIC_AUTH_TOKEN`, `DEEPSEEK_API_KEY`, …) to `proxy-injected`. |

Never print, log or commit a real key.

## Where things are

- `docs/ARCHITECTURE.md`: the design, decisions and open questions.
- `spikes/`: throwaway M0 prototypes; `spikes/README.md` is the contract.
