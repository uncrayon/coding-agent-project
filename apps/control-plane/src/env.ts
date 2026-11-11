import type { LoginProvider } from "@alethio/protocol";
import { parseLoginsOff } from "./logins.ts";
import type { NodeDO } from "./node-do.ts";
import { parseBootstrap, type BootstrapCode } from "./pairing.ts";
import type { RegistryDO } from "./registry-do.ts";
import type { RepoDO } from "./repo-do.ts";
import type { SessionDO } from "./session-do.ts";
import type { SwarmDO } from "./swarm-do.ts";
import type { TaskBoardDO } from "./board-do.ts";
import type { TopicDO } from "./topic-do.ts";
import type { UserDO } from "./user-do.ts";

/** Bindings as workerd hands them over. Every string var comes from the process environment. */
export interface Env {
  USER: DurableObjectNamespace<UserDO>;
  SESSION: DurableObjectNamespace<SessionDO>;
  NODE: DurableObjectNamespace<NodeDO>;
  REGISTRY: DurableObjectNamespace<RegistryDO>;
  SWARM: DurableObjectNamespace<SwarmDO>;
  BOARD: DurableObjectNamespace<TaskBoardDO>;
  TOPIC: DurableObjectNamespace<TopicDO>;
  REPO: DurableObjectNamespace<RepoDO>;
  ALETHIO_ORIGINS?: string;
  ALETHIO_BOOTSTRAP_CODES?: string;
  ALETHIO_LIVENESS_MS?: string;
  ALETHIO_CODE_TTL_MS?: string;
  ALETHIO_BOOTSTRAP_TTL_MS?: string;
  /** This deployment's id, index (1..15, the low bits of every epoch it mints) and public URL. */
  ALETHIO_CP_ID?: string;
  ALETHIO_CP_INDEX?: string;
  ALETHIO_CP_URL?: string;
  /** Shared by the user's deployments; a secret (fromEnvironment locally, `wrangler secret` on Cloudflare). */
  ALETHIO_REPL_SECRET?: string;
  ALETHIO_SEAL_KEY?: string;
  /** `/admin/wipe` answers only while now is before this ISO time. */
  ALETHIO_WIPE_UNTIL?: string;
  /** M5: raised by the desktop shell's Reset pairing; revokes every phone and viewer (docs/M5-PLAN.md §1.3). */
  ALETHIO_PAIRING_EPOCH?: string;
  ALETHIO_FORCE_AFTER_MS?: string;
  ALETHIO_REPL_TICK_MS?: string;
  /** The egress relay other deployments are reached through, as `<relay>/<encoded URL>`. */
  ALETHIO_OUTBOUND_VIA?: string;
  /** M5.2: login providers turned off for every node, comma separated (docs/M5.2-PLAN.md §1.2). Only narrows. */
  LOGINS_OFF?: string;
  /** How long the phone's SetLogin waits for the node's answer before 504; 60 s unless a test shortens it. */
  ALETHIO_SET_LOGIN_TIMEOUT_MS?: string;
}

export interface Config {
  origins: Set<string>;
  bootstrap: BootstrapCode[];
  livenessMs: number;
  codeTtlMs: number;
  bootstrapTtlMs: number;
  cp: { id: string; index: number; url: string } | null;
  replSecret: string | null;
  sealKey: string | null;
  wipeUntil: number | null;
  forceAfterMs: number;
  replTickMs: number;
  outboundVia: string | null;
  loginsOff: LoginProvider[];
  setLoginTimeoutMs: number;
}

function ms(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return v && Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function config(env: Env): Config {
  return {
    origins: new Set((env.ALETHIO_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
    bootstrap: parseBootstrap(env.ALETHIO_BOOTSTRAP_CODES),
    livenessMs: ms(env.ALETHIO_LIVENESS_MS, 45_000),
    codeTtlMs: ms(env.ALETHIO_CODE_TTL_MS, 10 * 60_000),
    bootstrapTtlMs: ms(env.ALETHIO_BOOTSTRAP_TTL_MS, 60 * 60_000),
    cp: deployment(env),
    replSecret: env.ALETHIO_REPL_SECRET || null,
    sealKey: env.ALETHIO_SEAL_KEY || null,
    wipeUntil: env.ALETHIO_WIPE_UNTIL && Number.isFinite(Date.parse(env.ALETHIO_WIPE_UNTIL)) ? Date.parse(env.ALETHIO_WIPE_UNTIL) : null,
    forceAfterMs: ms(env.ALETHIO_FORCE_AFTER_MS, 30_000),
    replTickMs: ms(env.ALETHIO_REPL_TICK_MS, 1_000),
    outboundVia: env.ALETHIO_OUTBOUND_VIA || null,
    loginsOff: parseLoginsOff(env.LOGINS_OFF),
    setLoginTimeoutMs: ms(env.ALETHIO_SET_LOGIN_TIMEOUT_MS, 60_000),
  };
}

/** The deployment's identity, or null when the three bindings are not all set (an M3-style single deployment). */
function deployment(env: Env): Config["cp"] {
  const index = Number(env.ALETHIO_CP_INDEX);
  if (!env.ALETHIO_CP_ID || !env.ALETHIO_CP_URL || !Number.isInteger(index) || index < 1 || index > 15) return null;
  return { id: env.ALETHIO_CP_ID, index, url: env.ALETHIO_CP_URL };
}

export const user = (env: Env) => env.USER.get(env.USER.idFromName("user:default"));
export const session = (env: Env, id: string) => env.SESSION.get(env.SESSION.idFromName(id));
export const node = (env: Env, id: string) => env.NODE.get(env.NODE.idFromName(id));
export const registry = (env: Env) => env.REGISTRY.get(env.REGISTRY.idFromName("registry:default"));
const rootUlid = (root: string) => root.slice(root.indexOf(":") + 1);
export const swarm = (env: Env, root: string) => env.SWARM.get(env.SWARM.idFromName(`swarm:${rootUlid(root)}`));
export const board = (env: Env, root: string) => env.BOARD.get(env.BOARD.idFromName(`board:${rootUlid(root)}`));
export const repo = (env: Env, name: string) => env.REPO.get(env.REPO.idFromName(`repo:default:${name}`));
export const topic = (env: Env, root: string, name: string) => env.TOPIC.get(env.TOPIC.idFromName(`topic:${rootUlid(root)}:${name}`));
