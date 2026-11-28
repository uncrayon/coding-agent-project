// Plan logins on the control plane (docs/M5.2-PLAN.md §1.2, §1.4): which login sources a create may
// name, and the first refusal a machine's last offer gives. The node decides again at launch.
import { loginPairAllowed, LOGIN_PROVIDERS, type HarnessInfo, type LoginProvider, type LoginRefusal, type ModelSource } from "@alethio/protocol";
import type { NodeRow } from "./placement.ts";

export type LoginSource = Extract<ModelSource, { kind: "login" }>;
export const loginOf = (source: ModelSource | null | undefined): LoginSource | null => (source?.kind === "login" ? source : null);

/** `LOGINS_OFF` as a comma list. A name outside the closed set matches nothing, so it narrows nothing. */
export function parseLoginsOff(raw: string | undefined): LoginProvider[] {
  const names = (raw ?? "").split(",").map((s) => s.trim());
  return LOGIN_PROVIDERS.filter((p) => names.includes(p));
}

export const forbiddenByPolicy = (source: LoginSource, harness: string, off: readonly LoginProvider[]): boolean =>
  off.includes(source.provider) || !loginPairAllowed(source.provider, harness);

const OFFER_REFUSAL = {
  signed_in: null,
  signed_out: "signed_out",
  expired: "expired",
  not_eligible: "not_eligible",
  unavailable: "unavailable",
  no_sandbox: "no_sandbox",
  sandbox_failed: "sandbox_failed",
} as const satisfies Record<string, LoginRefusal | null>;

/** The hello features a node must name to take `provider`'s shapes: the Claude login is newer than `logins`. */
export const loginFeatures = (provider: LoginProvider): string[] => (provider === "anthropic" ? ["logins", "logins_anthropic"] : ["logins"]);

/** Whether a node naming `features` may be sent `provider`'s login shapes: an offer, a job, a `set_login`, a `logins_off` entry. */
export const speaksLogin = (features: readonly string[] | undefined, provider: LoginProvider): boolean => loginFeatures(provider).every((f) => (features ?? []).includes(f));

/** `off` as a node naming `features` can read it: without `logins_anthropic`, no `anthropic`. */
export const loginsOffFor = (off: readonly LoginProvider[], features: readonly string[] | undefined): LoginProvider[] => off.filter((p) => speaksLogin(features, p));

const hasFeature = (n: NodeRow, provider: LoginProvider = "openai") => speaksLogin(n.caps?.features, provider);

/**
 * What this machine's last offer says about running `harness` on `source` with `model`: null when it
 * can. A machine with unknown capabilities or without the provider's login feature gets no login job.
 */
export function offerRefusal(n: NodeRow, harness: string, source: LoginSource, model: string): LoginRefusal | null {
  if (n.caps === null || !hasFeature(n, source.provider)) return "node_too_old";
  const info: HarnessInfo | undefined = n.caps.harnesses.find((h) => h.id === harness);
  const offer = info?.logins?.find((o) => o.provider === source.provider);
  if (!offer) return "forbidden_by_policy";
  const byState = OFFER_REFUSAL[offer.state];
  return byState ?? (offer.models.includes(model) ? null : "unavailable");
}

/**
 * The refusal a login create answers when placement found no machine: among the machines that
 * could otherwise run it, those naming `logins` speak first, and the first of them gives its refusal.
 * `node_too_old` only when none names the feature. Null when no machine could run the harness at all.
 */
export function firstRefusal(candidates: NodeRow[], harness: string, source: LoginSource, model: string): LoginRefusal | null {
  const speaking = candidates.filter((n) => hasFeature(n, source.provider));
  const pool = speaking.length > 0 ? speaking : candidates;
  const first = pool[0];
  return first ? offerRefusal(first, harness, source, model) : null;
}
