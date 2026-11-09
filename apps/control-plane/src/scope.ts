// What a device credential may do (docs/M5.1-PLAN.md §1.1, §1.2), and the route table's shape. The
// permissions come from the credential's kind and the user's settings on the server, never from a client.
import type { DeviceScope, PairKind, Permission, UserSettings } from "@alethio/protocol";
import type { Env } from "./env.ts";

export type { DeviceScope, Permission, UserSettings };
export type Kind = PairKind;
export type DeviceKind = Exclude<Kind, "node">;
export const KINDS: readonly Kind[] = ["node", "device", "viewer", "desktop"];
export const isKind = (k: unknown): k is Kind => (KINDS as readonly unknown[]).includes(k);

/** M5 clients read `scope`: `view` exactly for a viewer. */
export const scopeOf = (kind: Kind): DeviceScope => (kind === "viewer" ? "view" : "full");

/** `approvals_from_phone_only` is on while its row is absent. */
export const DEFAULT_SETTINGS: UserSettings = { approvals_from_phone_only: true };

/** What each kind holds, sorted by name. `settings` is the phone's alone, so a stolen desktop credential cannot lift the setting. */
export function permissionsOf(kind: DeviceKind, s: UserSettings): Permission[] {
  switch (kind) {
    case "device":
      return ["act", "approve", "grant", "read", "settings"];
    case "desktop":
      return s.approvals_from_phone_only ? ["act", "read"] : ["act", "approve", "grant", "read"];
    case "viewer":
      return ["read"];
  }
}

/** `self`: the handler checks its own secret or bearer token, which no device cookie satisfies. */
export type Auth = "none" | "node" | "self" | { device: Permission };
/** Reads that return no secret, and revoking oneself. */
export const READ = { device: "read" } as const;
/** Start, steer and stop the user's own work. */
export const ACT = { device: "act" } as const;
export const APPROVE = { device: "approve" } as const;
/** Hands power or data to another principal. */
export const GRANT = { device: "grant" } as const;
export const SETTINGS = { device: "settings" } as const;

export interface Ctx {
  req: Request;
  env: Env;
  url: URL;
  params: string[];
  /** The authenticated device or node id; empty for `none` and `self`. */
  who: string;
  /** The device credential's kind; null for every auth but a device's. */
  kind: DeviceKind | null;
  permissions: Permission[];
}

/**
 * `method` `*` lets the handler answer every method itself (the `self` routes). `writes`: the route
 * changes replicated state, so only the primary deployment serves it (M4 §1.11).
 */
export type Route = [method: string, path: RegExp, auth: Auth, writes: boolean, run: (c: Ctx) => Promise<Response>];

export const isDevice = (a: Auth): a is { device: Permission } => typeof a === "object";
