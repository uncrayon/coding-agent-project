// What a device credential may do (docs/M5-PLAN.md §1.2), and the route table's shape. The scope
// comes from the credential's kind on the server, never from a client.
import type { DeviceScope, PairKind } from "@alethio/protocol";
import type { Env } from "./env.ts";

export type { DeviceScope };
export type Kind = PairKind;
export const KINDS: readonly Kind[] = ["node", "device", "viewer"];
export const isKind = (k: unknown): k is Kind => (KINDS as readonly unknown[]).includes(k);

export const scopeOf = (kind: Kind): DeviceScope => (kind === "viewer" ? "view" : "full");

/** `self`: the handler checks its own secret or bearer token, which no device cookie satisfies. */
export type Auth = "none" | "node" | "self" | { device: DeviceScope };
/** Reads that return no secret: GET and the stream. */
export const VIEW = { device: "view" } as const;
/** Everything else a device may call. */
export const FULL = { device: "full" } as const;

export interface Ctx {
  req: Request;
  env: Env;
  url: URL;
  params: string[];
  /** The authenticated device or node id; empty for `none` and `self`. */
  who: string;
  /** The device credential's scope; null for every auth but a device's. */
  scope: DeviceScope | null;
}

/**
 * `method` `*` lets the handler answer every method itself (the `self` routes). `writes`: the route
 * changes replicated state, so only the primary deployment serves it (M4 §1.11).
 */
export type Route = [method: string, path: RegExp, auth: Auth, writes: boolean, run: (c: Ctx) => Promise<Response>];

export const isDevice = (a: Auth): a is { device: DeviceScope } => typeof a === "object";
