// `agentctl deploy cloudflare`: the bundle local workerd runs, uploaded unchanged (`no_bundle`) with
// apps/control-plane's installed wrangler; Cloudflare-only settings are flags, secrets go through
// `wrangler secret put` on stdin and never touch a file.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { request, type Reply } from "./client.ts";

export const APP = join(import.meta.dirname, "../../../apps/control-plane");
export const WRANGLER = join(APP, "node_modules/.bin/wrangler");
const API = "https://api.cloudflare.com/client/v4";

/** Cloudflare's API limit is counted over 5 minutes: a throttled call is retried for up to 6. */
const THROTTLE_TRIES = 13;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * CLOUDFLARE_API_TOKEN when set. Unset, requests go out with no Authorization header and wrangler gets
 * `proxy-injected`: a cloud session's proxy adds the real token (CLAUDE.md).
 */
const token = () => process.env.CLOUDFLARE_API_TOKEN || null;
const auth = (): Record<string, string> => {
  const t = token();
  return t && t !== "proxy-injected" ? { authorization: `Bearer ${t}` } : {};
};
const throttled = (status: number, text: string) => status === 429 || /"code":\s*971\b|Please wait and consider throttling/.test(text);

/** One Cloudflare API call, retried while Cloudflare throttles it (HTTP 429, error code 971). */
export async function cfRequest(url: string, waitMs = 30_000): Promise<Reply> {
  for (let i = 1; ; i++) {
    const r = await request(url, { headers: auth() });
    if (!throttled(r.status, JSON.stringify(r.body)) || i >= THROTTLE_TRIES) return r;
    await sleep(waitMs);
  }
}

export interface DeployOptions {
  name: string;
  cpId: string;
  cpIndex: number;
  bundle: string;
  replSecret: string;
  sealKey: string;
  bootstrapCodes: string | null;
  allowWipeForMinutes: number | null;
  origins: string[];
}

/** The account id (CLOUDFLARE_ACCOUNT_ID, else the token's first account) and its workers.dev subdomain. */
export async function account(): Promise<{ id: string; subdomain: string }> {
  let id = process.env.CLOUDFLARE_ACCOUNT_ID || undefined;
  if (!id) {
    const accounts = await cfRequest(`${API}/accounts`);
    id = accounts.body?.result?.[0]?.id as string | undefined;
    if (accounts.status !== 200 || !id) throw new Error(`GET /accounts: ${accounts.status} ${JSON.stringify(accounts.body).slice(0, 300)}`);
  }
  const sub = await cfRequest(`${API}/accounts/${id}/workers/subdomain`);
  const subdomain = sub.body?.result?.subdomain as string | undefined;
  if (!subdomain) throw new Error(`GET workers/subdomain: ${sub.status}`);
  return { id, subdomain };
}

async function wrangler(args: string[], accountId: string, input?: string): Promise<string> {
  for (let i = 1; ; i++) {
    const r = spawnSync(WRANGLER, args, {
      cwd: APP,
      input,
      encoding: "utf8",
      env: { ...process.env, CLOUDFLARE_API_TOKEN: token() ?? "proxy-injected", CLOUDFLARE_ACCOUNT_ID: accountId, WRANGLER_SEND_METRICS: "false", NODE_USE_ENV_PROXY: "1" },
    });
    if (r.status === 0) return r.stdout;
    const out = r.stderr || r.stdout;
    if (!throttled(0, out) || i >= THROTTLE_TRIES) throw new Error(`wrangler ${args.slice(0, 2).join(" ")}: ${out.slice(-1500)}`);
    await sleep(30_000);
  }
}

export async function deployCloudflare(o: DeployOptions): Promise<{ url: string; sha256: string; wipe_until: string | null }> {
  const { id, subdomain } = await account();
  const url = `https://${o.name}.${subdomain}.workers.dev`;
  const wipeUntil = o.allowWipeForMinutes ? new Date(Date.now() + o.allowWipeForMinutes * 60_000).toISOString() : null;
  const vars: Record<string, string> = {
    ALETHIO_CP_ID: o.cpId,
    ALETHIO_CP_INDEX: String(o.cpIndex),
    ALETHIO_CP_URL: url,
    ALETHIO_ORIGINS: [url, ...o.origins].join(","),
  };
  if (wipeUntil) vars.ALETHIO_WIPE_UNTIL = wipeUntil;
  if (o.bootstrapCodes) vars.ALETHIO_BOOTSTRAP_CODES = o.bootstrapCodes;
  const args = ["deploy", o.bundle, "--name", o.name, "--no-bundle", "--config", join(APP, "wrangler.jsonc")];
  for (const [k, v] of Object.entries(vars)) args.push("--var", `${k}:${v}`);
  await wrangler(args, id);
  await wrangler(["secret", "put", "ALETHIO_REPL_SECRET", "--name", o.name, "--config", join(APP, "wrangler.jsonc")], id, o.replSecret);
  await wrangler(["secret", "put", "ALETHIO_SEAL_KEY", "--name", o.name, "--config", join(APP, "wrangler.jsonc")], id, o.sealKey);
  return { url, sha256: createHash("sha256").update(readFileSync(o.bundle)).digest("hex"), wipe_until: wipeUntil };
}

/** The `worker.js` part Cloudflare serves back for `name` (P0 row 3), and its SHA-256. */
export async function deployedSha(name: string, module = "worker.js"): Promise<string> {
  const { id } = await account();
  let r = await fetch(`${API}/accounts/${id}/workers/scripts/${name}/content/v2`, { headers: auth() });
  for (let i = 1; r.status === 429 && i < THROTTLE_TRIES; i++) {
    await sleep(30_000);
    r = await fetch(`${API}/accounts/${id}/workers/scripts/${name}/content/v2`, { headers: auth() });
  }
  const boundary = r.headers.get("content-type")?.match(/boundary=("?)([^";]+)\1/)?.[2];
  const body = Buffer.from(await r.arrayBuffer());
  if (!boundary) return createHash("sha256").update(body).digest("hex");
  const sep = Buffer.from(`--${boundary}`);
  let at = body.indexOf(sep);
  while (at >= 0) {
    const next = body.indexOf(sep, at + sep.length);
    if (next < 0) break;
    const part = body.subarray(at + sep.length, next);
    const headEnd = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, headEnd).toString();
    if (head.includes(`name="${module}"`)) return createHash("sha256").update(part.subarray(headEnd + 4, part.length - 2)).digest("hex");
    at = next;
  }
  throw new Error(`no ${module} part in the deployed script`);
}

export async function scriptSettings(name: string): Promise<{ migration_tag: string | null; classes: string[] }> {
  const { id } = await account();
  const r = await cfRequest(`${API}/accounts/${id}/workers/scripts/${name}/settings`);
  const bindings = (r.body?.result?.bindings ?? []) as { type: string; class_name?: string }[];
  // The settings answer omits the migration tag; the script list carries it.
  const list = await cfRequest(`${API}/accounts/${id}/workers/scripts`);
  const tag = ((list.body?.result ?? []) as { id: string; migration_tag?: string }[]).find((s) => s.id === name)?.migration_tag ?? null;
  return { migration_tag: tag, classes: bindings.filter((b) => b.type === "durable_object_namespace").map((b) => b.class_name!).sort() };
}
