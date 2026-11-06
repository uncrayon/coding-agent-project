// The only place the control plane fetches another deployment (§3 threat model): URLs come from
// `deployments` and `cp_links` only, rewritten through `ALETHIO_OUTBOUND_VIA` (the egress relay)
// where local workerd cannot reach the internet itself.
import { config, type Env } from "../env.ts";

export interface Reply {
  status: number;
  body: unknown;
}

export interface Net {
  /** POST `body` to `path` on the deployment at `url`; a network failure is status 0. */
  send(url: string, path: string, body: unknown): Promise<Reply>;
}

const TIMEOUT_MS = 15_000;

/** `<relay>/<encoded URL>` when a relay is configured. */
export function via(relay: string | null, url: string): string {
  return relay ? `${relay.replace(/\/$/, "")}/${encodeURIComponent(url)}` : url;
}

export function httpNet(secret: string | null, relay: string | null): Net {
  return {
    async send(url, path, body) {
      try {
        const r = await fetch(via(relay, `${url.replace(/\/$/, "")}${path}`), {
          method: "POST",
          headers: { "content-type": "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const text = await r.text();
        try {
          return { status: r.status, body: JSON.parse(text) as unknown };
        } catch {
          return { status: r.status, body: text };
        }
      } catch (e) {
        return { status: 0, body: String((e as Error).message ?? e) };
      }
    },
  };
}

export function outbound(env: Env): Net {
  const c = config(env);
  return httpNet(c.replSecret, c.outboundVia);
}
