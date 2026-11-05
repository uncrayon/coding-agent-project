import type { NodeDO } from "./node-do.ts";
import type { SessionDO } from "./session-do.ts";
import type { UserDO } from "./user-do.ts";

/** Bindings as workerd hands them over. Every string var comes from the process environment. */
export interface Env {
  USER: DurableObjectNamespace<UserDO>;
  SESSION: DurableObjectNamespace<SessionDO>;
  NODE: DurableObjectNamespace<NodeDO>;
  ALETHIO_ORIGINS?: string;
  ALETHIO_BOOTSTRAP_CODES?: string;
  ALETHIO_LIVENESS_MS?: string;
  ALETHIO_CODE_TTL_MS?: string;
  ALETHIO_BOOTSTRAP_TTL_MS?: string;
  ALETHIO_CLAIM_WINDOW_MS?: string;
}

export interface Config {
  origins: Set<string>;
  bootstrap: Map<string, "node" | "device">;
  livenessMs: number;
  codeTtlMs: number;
  bootstrapTtlMs: number;
  claimWindowMs: number;
}

function ms(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return v && Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function config(env: Env): Config {
  const bootstrap = new Map<string, "node" | "device">();
  for (const entry of (env.ALETHIO_BOOTSTRAP_CODES ?? "").split(",")) {
    const [hash, kind] = entry.trim().split(":");
    if (hash && /^[0-9a-f]{64}$/.test(hash) && (kind === "node" || kind === "device")) bootstrap.set(hash, kind);
  }
  return {
    origins: new Set((env.ALETHIO_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
    bootstrap,
    livenessMs: ms(env.ALETHIO_LIVENESS_MS, 45_000),
    codeTtlMs: ms(env.ALETHIO_CODE_TTL_MS, 10 * 60_000),
    bootstrapTtlMs: ms(env.ALETHIO_BOOTSTRAP_TTL_MS, 60 * 60_000),
    claimWindowMs: ms(env.ALETHIO_CLAIM_WINDOW_MS, 10 * 60_000),
  };
}

export const user = (env: Env) => env.USER.get(env.USER.idFromName("user:default"));
export const session = (env: Env, id: string) => env.SESSION.get(env.SESSION.idFromName(id));
export const node = (env: Env, id: string) => env.NODE.get(env.NODE.idFromName(id));
