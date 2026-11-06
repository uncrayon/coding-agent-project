// Node's fetch uses HTTPS_PROXY only with NODE_USE_ENV_PROXY=1 (docs/M4-P0.md row 6). agentctl
// re-runs itself once with it set, so Cloudflare is reached through the session's proxy while
// loopback stays direct (NO_PROXY).
import { spawnSync } from "node:child_process";

export function ensureEnvProxy(): void {
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  if (!proxy || process.env.NODE_USE_ENV_PROXY === "1") return;
  const noProxy = [process.env.NO_PROXY ?? process.env.no_proxy ?? "", "127.0.0.1", "localhost"].filter(Boolean).join(",");
  const r = spawnSync(process.execPath, process.argv.slice(1), { stdio: "inherit", env: { ...process.env, NODE_USE_ENV_PROXY: "1", NO_PROXY: noProxy } });
  process.exit(r.status ?? 1);
}
