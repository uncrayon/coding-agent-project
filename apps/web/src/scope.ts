// What this device may do (docs/M5-PLAN.md §1.2, §4). The control plane decides the scope from the
// credential; the PWA only stops drawing controls a view credential would get 403 for.
import type { DeviceScope, HarnessInfo } from "@alethio/protocol";
import { createContext } from "preact";
import { useContext } from "preact/hooks";

export type Scope = DeviceScope;
export const ScopeContext = createContext<Scope>("full");
export const useViewOnly = () => useContext(ScopeContext) === "view";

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
