import type { NodeDO } from "./node-do.ts";
import { parseBootstrap, type BootstrapCode } from "./pairing.ts";
import type { RegistryDO } from "./registry-do.ts";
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
  ALETHIO_ORIGINS?: string;
  ALETHIO_BOOTSTRAP_CODES?: string;
  ALETHIO_LIVENESS_MS?: string;
  ALETHIO_CODE_TTL_MS?: string;
  ALETHIO_BOOTSTRAP_TTL_MS?: string;
}

export interface Config {
  origins: Set<string>;
  bootstrap: BootstrapCode[];
  livenessMs: number;
  codeTtlMs: number;
  bootstrapTtlMs: number;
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
  };
}

export const user = (env: Env) => env.USER.get(env.USER.idFromName("user:default"));
export const session = (env: Env, id: string) => env.SESSION.get(env.SESSION.idFromName(id));
export const node = (env: Env, id: string) => env.NODE.get(env.NODE.idFromName(id));
export const registry = (env: Env) => env.REGISTRY.get(env.REGISTRY.idFromName("registry:default"));
const rootUlid = (root: string) => root.slice(root.indexOf(":") + 1);
export const swarm = (env: Env, root: string) => env.SWARM.get(env.SWARM.idFromName(`swarm:${rootUlid(root)}`));
export const board = (env: Env, root: string) => env.BOARD.get(env.BOARD.idFromName(`board:${rootUlid(root)}`));
export const topic = (env: Env, root: string, name: string) => env.TOPIC.get(env.TOPIC.idFromName(`topic:${rootUlid(root)}:${name}`));
