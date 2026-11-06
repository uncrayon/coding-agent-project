// The role one replicated object holds on one deployment (docs/M4-PLAN.md §1.2), as a pure
// transition table. Every role change in replication goes through `step`; nothing else writes a role.
import type { CpId, Epoch } from "@alethio/protocol";

export type Role =
  | { role: "primary"; epoch: Epoch }
  | { role: "draining"; epoch: Epoch; target: CpId; since: string }
  | { role: "replica"; epoch: Epoch; primary: CpId }
  | { role: "deposed"; epoch: Epoch; seen: Epoch; primary: CpId }
  | { role: "fresh" };

export type RoleEvent =
  /** The first write on this deployment; `epoch` is the deployment's initial epoch. */
  | { on: "create"; epoch: Epoch }
  /** A snapshot finished importing: this deployment now follows `primary` at `epoch`. */
  | { on: "snapshot"; epoch: Epoch; primary: CpId }
  | { on: "handoff"; target: CpId; since: string }
  /** The target took over (push: it assumed; pull: this side released). */
  | { on: "handed"; primary: CpId }
  | { on: "cancel" }
  | { on: "assume"; epoch: Epoch }
  | { on: "force"; epoch: Epoch }
  /** An entry, ship or reply carried `epoch` from `primary`. */
  | { on: "epoch"; epoch: Epoch; primary: CpId };

export type Step = { ok: true; role: Role } | { ok: false; reason: string };

/** `(floor(seen / 16) + 1) * 16 + index`: the low four bits name the deployment that minted it. */
export const nextEpoch = (seen: number, index: number): Epoch => ((Math.floor(seen / 16) + 1) * 16 + index) as Epoch;

export const epochOf = (r: Role): Epoch => (r.role === "fresh" ? (0 as Epoch) : r.epoch);

const refuse = (from: Role, ev: RoleEvent): Step => ({ ok: false, reason: `${ev.on} is not allowed while ${from.role}` });

/** The §1.2 table. `null` is "no role yet": the object has never been written on this deployment. */
export function step(from: Role | null, ev: RoleEvent): Step {
  const r = from ?? ({ role: "fresh" } as const);
  switch (ev.on) {
    case "create":
      return from === null ? { ok: true, role: { role: "primary", epoch: ev.epoch } } : refuse(r, ev);
    case "snapshot":
      return r.role === "fresh" || r.role === "deposed" || r.role === "replica" ? { ok: true, role: { role: "replica", epoch: ev.epoch, primary: ev.primary } } : refuse(r, ev);
    case "handoff":
      return r.role === "primary" ? { ok: true, role: { role: "draining", epoch: r.epoch, target: ev.target, since: ev.since } } : refuse(r, ev);
    case "handed":
      return r.role === "draining" && r.target === ev.primary ? { ok: true, role: { role: "replica", epoch: r.epoch, primary: ev.primary } } : refuse(r, ev);
    case "cancel":
      return r.role === "draining" ? { ok: true, role: { role: "primary", epoch: r.epoch } } : refuse(r, ev);
    case "assume":
    case "force":
      return r.role === "replica" && ev.epoch > r.epoch ? { ok: true, role: { role: "primary", epoch: ev.epoch } } : refuse(r, ev);
    case "epoch": {
      if (r.role === "fresh") return { ok: true, role: r };
      if (ev.epoch < r.epoch) return { ok: false, reason: "stale_epoch" };
      if (r.role === "primary" || r.role === "draining") {
        if (ev.epoch === r.epoch) return { ok: true, role: r };
        return { ok: true, role: { role: "deposed", epoch: r.epoch, seen: ev.epoch, primary: ev.primary } };
      }
      if (r.role === "deposed") return { ok: true, role: ev.epoch >= r.seen ? { ...r, seen: ev.epoch, primary: ev.primary } : r };
      return { ok: true, role: ev.epoch > r.epoch ? { role: "replica", epoch: ev.epoch, primary: ev.primary } : r };
    }
  }
}

/** Only a primary takes writes. */
export const writableRole = (r: Role | null): boolean => r === null || r.role === "primary";
