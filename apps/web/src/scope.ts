// What this device may do (docs/M5.1-PLAN.md §1.1, §1.7). The control plane decides the kind and the
// permissions from the credential and enforces them on every route; the PWA only stops drawing
// controls the credential would get 403 for.
import type { HarnessInfo, MeResponse, PairKind, Permission } from "@alethio/protocol";
import { createContext } from "preact";
import { useContext } from "preact/hooks";

export interface Access {
  kind: Exclude<PairKind, "node">;
  permissions: readonly Permission[];
}

/** Before `/api/me` answers: nothing. */
export const NO_ACCESS: Access = { kind: "viewer", permissions: [] };

/** The parser refuses `kind: "node"` in a `MeResponse`. */
export const accessOf = (me: MeResponse): Access => ({ kind: me.kind as Access["kind"], permissions: me.permissions });

export const allows = (a: Access, p: Permission): boolean => a.permissions.includes(p);

/** Why a pending approval is not offered here: a viewer reads only; any other kind lacks `approve` because approvals are phone-only. */
export const approveElsewhere = (a: Access): "view" | "phone-only" => (a.kind === "viewer" ? "view" : "phone-only");

/** `refresh` asks `/api/me` again at once; the app also polls it, so a change made on another device shows within one poll. */
export const PermissionsContext = createContext<Access & { refresh: () => void }>({ ...NO_ACCESS, refresh: () => {} });

export function useCan(): (p: Permission) => boolean {
  const a = useContext(PermissionsContext);
  return (p) => allows(a, p);
}

export const useAccess = () => useContext(PermissionsContext);

export type Harness = HarnessInfo;

export type HarnessView = "ready" | "starting" | "retrying" | "broken" | "not_installed";

/** starting: broken at the first probe; retrying: broken with a next attempt scheduled; broken: neither. */
export function harnessView(h: Harness): HarnessView {
  if (h.state !== "broken") return h.state;
  if (h.probe?.attempt === 0) return "starting";
  return h.probe?.next_at ? "retrying" : "broken";
}

export const HARNESS_VIEW_LABEL: Record<HarnessView, string> = {
  ready: "ready",
  starting: "starting",
  retrying: "retrying",
  broken: "broken",
  not_installed: "not installed",
};
