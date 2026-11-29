// Plan logins in the PWA (docs/M5.2-PLAN.md §4): which model groups a harness shows, the one reason a
// group is off, the default pick, and the words for every refusal and failure. Every string that
// names the provider comes from the login policy's labels; this file holds no provider name.
import type { SetLoginResult } from "./api.ts";
import { loginPairAllowed, loginPolicy, LOGIN_PROVIDERS, type LoginFailure, type LoginProvider, type LoginRefusal, type LoginState, type ModelSource, type NodeView } from "@alethio/protocol";

export type SourceKey = "gateway" | LoginProvider;

export const sourceKey = (s: ModelSource | null | undefined): SourceKey => (s?.kind === "login" ? s.provider : "gateway");
export const sourceOf = (k: SourceKey): ModelSource => (k === "gateway" ? { kind: "gateway" } : { kind: "login", provider: k });

type Vars = Record<string, string | number | undefined>;

/** A label with its `{name}` parts filled. A missing `{time}` drops the clause that held it, any other missing part drops itself. */
export function label(p: LoginProvider, key: string, vars: Vars = {}): string {
  const raw = loginPolicy.labels[p]?.[key];
  let text = typeof raw === "string" ? raw : "";
  for (const k of new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!))) {
    const v = vars[k];
    if (v !== undefined) text = text.replaceAll(`{${k}}`, String(v));
    else if (k === "time") text = text.replace(/[;,]?\s*[^.;]*\{time\}[^.;]*/, "");
    else text = text.replace(new RegExp(` ?\\{${k}\\}`), "");
  }
  return text;
}

export const manageUrl = (p: LoginProvider): string => label(p, "manage_url");

export type ReasonCode = LoginState | "no_key";

export interface Reason {
  code: ReasonCode;
  text: string;
  /** The gateway model a `no_key` reason is about. */
  model?: string;
}

export interface Chip {
  slug: string;
  enabled: boolean;
}

export interface Group {
  source: SourceKey;
  title: string;
  note: string | null;
  chips: Chip[];
  enabled: boolean;
  reasons: Reason[];
}

export interface Selected {
  source: SourceKey;
  model: string;
}

/** Which states say more than others when several machines disagree and none is signed in. */
const RANK: LoginState[] = ["expired", "signed_out", "unavailable", "sandbox_failed", "not_eligible", "no_sandbox"];

interface Offered {
  node: NodeView;
  state: LoginState;
  models: string[];
}

function reasonFor(p: LoginProvider, offers: Offered[], o: { any: boolean; paired: number }): Reason {
  const top = [...offers].sort((a, b) => RANK.indexOf(a.state) - RANK.indexOf(b.state))[0]!;
  const name = top.node.name;
  switch (top.state) {
    case "signed_out":
      return { code: "signed_out", text: o.paired === 1 ? `Sign in on ${name}'s ${document.title} window` : o.any ? "Sign in on one of your computers" : `Not signed in on ${name}` };
    case "expired":
      return { code: "expired", text: `Sign-in expired on ${name}` };
    case "not_eligible":
      return { code: "not_eligible", text: label(p, "not_eligible") };
    case "unavailable":
      return { code: "unavailable", text: `No models available on ${name} right now` };
    case "no_sandbox":
      return { code: "no_sandbox", text: "Not available on Linux yet" };
    case "sandbox_failed":
      return { code: "sandbox_failed", text: `The sandbox check failed on ${name}` };
    case "signed_in":
      throw new Error("a signed-in offer is not a reason");
  }
}

export interface GroupInput {
  harness: string;
  gateway: string[];
  /** Gateway models no machine in the pool has a key for. */
  keyless: ReadonlySet<string>;
  /** The machines this task may land on. */
  pool: NodeView[];
  any: boolean;
  /** Machines the account has paired, online or not. */
  paired: number;
}

/**
 * The groups of chips for one harness: the gateway's, then one per login provider the policy lets
 * this harness use and some online machine offers. A login group is on when some machine offers it
 * signed in, and then lists the slugs those machines offer; off, it lists none and gives one reason.
 */
export function modelGroups(i: GroupInput): Group[] {
  const groups: Group[] = [
    {
      source: "gateway",
      title: "Provider keys",
      note: null,
      chips: i.gateway.map((slug) => ({ slug, enabled: !i.keyless.has(slug) })),
      enabled: i.gateway.some((m) => !i.keyless.has(m)),
      reasons: i.gateway.filter((m) => i.keyless.has(m)).map((m) => ({ code: "no_key" as const, text: `${m}: No key on this computer`, model: m })),
    },
  ];
  for (const p of LOGIN_PROVIDERS) {
    if (!loginPairAllowed(p, i.harness)) continue;
    const offers: Offered[] = i.pool
      .filter((n) => n.online)
      .flatMap((node) => {
        const offer = node.capabilities.harnesses.find((h) => h.id === i.harness && h.state === "ready")?.logins?.find((l) => l.provider === p);
        return offer ? [{ node, state: offer.state, models: offer.models }] : [];
      });
    if (offers.length === 0) continue;
    const slugs = [...new Set(offers.filter((x) => x.state === "signed_in").flatMap((x) => x.models))];
    groups.push({
      source: p,
      title: label(p, "group"),
      note: label(p, "picker_note"),
      chips: slugs.map((slug) => ({ slug, enabled: true })),
      enabled: slugs.length > 0,
      reasons: slugs.length > 0 ? [] : [reasonFor(p, offers, i)],
    });
  }
  return groups;
}

/** What is picked: the person's pick if still on, else the last used with this harness if still on, else the first gateway model, else the first plan model. */
export function selectModel(groups: Group[], want: Selected | null, last: Selected | null): Selected | null {
  const on = (s: Selected | null): s is Selected => !!s && !!groups.find((g) => g.source === s.source)?.chips.some((c) => c.slug === s.model && c.enabled);
  if (on(want)) return want;
  if (on(last)) return last;
  for (const g of [...groups].sort((a, b) => Number(b.source === "gateway") - Number(a.source === "gateway"))) {
    const chip = g.chips.find((c) => c.enabled);
    if (chip) return { source: g.source, model: chip.slug };
  }
  return null;
}

function store<T>(read: (s: Storage) => T, fallback: T): T {
  try {
    return read(localStorage);
  } catch {
    return fallback;
  }
}

const lastKey = (harness: string) => `alethio.model.${harness}`;

export function readLast(harness: string): Selected | null {
  return store((s) => {
    const v = JSON.parse(s.getItem(lastKey(harness)) ?? "null") as Partial<Selected> | null;
    const source = v?.source === "gateway" || LOGIN_PROVIDERS.includes(v?.source as LoginProvider) ? (v!.source as SourceKey) : null;
    return source && typeof v?.model === "string" ? { source, model: v.model } : null;
  }, null);
}

export function writeLast(harness: string, s: Selected): void {
  store((st) => st.setItem(lastKey(harness), JSON.stringify(s)), undefined);
}

const firstUseKey = (p: LoginProvider) => `alethio.first-use.${p}`;
export const firstUseSeen = (p: LoginProvider): boolean => store((s) => s.getItem(firstUseKey(p)) === "1", false);
export const markFirstUse = (p: LoginProvider): void => store((s) => s.setItem(firstUseKey(p), "1"), undefined);

export interface MachineLogin {
  provider: LoginProvider;
  state: LoginState;
  /** The harnesses this login serves on the machine, in the machine's order. */
  harnesses: string[];
}

/** A machine's logins: one row per provider and state, listing the harnesses that share it. */
export function machineLogins(n: NodeView): MachineLogin[] {
  const rows: MachineLogin[] = [];
  for (const h of n.capabilities.harnesses) {
    for (const l of h.logins ?? []) {
      const row = rows.find((r) => r.provider === l.provider && r.state === l.state);
      if (row) row.harnesses.push(h.id);
      else rows.push({ provider: l.provider, state: l.state, harnesses: [h.id] });
    }
  }
  return rows;
}

export const STATE_WORDS: Record<LoginState, string> = {
  signed_in: "signed in",
  signed_out: "signed out",
  expired: "expired",
  not_eligible: "not eligible",
  unavailable: "unavailable",
  no_sandbox: "no sandbox",
  sandbox_failed: "sandbox failed",
};

/** Sign-out is offered wherever a grant may be stored, Check wherever a recheck can change the state. */
export const canSignOut = (s: LoginState): boolean => s === "signed_in" || s === "expired" || s === "not_eligible" || s === "unavailable" || s === "sandbox_failed";
export const canCheck = (s: LoginState): boolean => s === "unavailable" || s === "sandbox_failed";

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** A refusal in words, for a 409 at create, a session the node refused at start and a `SetLogin` the node refused. */
export function refusalWords(p: LoginProvider, why: LoginRefusal, machine: string): string {
  switch (why) {
    case "forbidden_by_policy":
      return "Plan usage is turned off for this harness.";
    case "node_too_old":
      return `Update ${document.title} on ${machine} to use a plan sign-in.`;
    case "busy":
      return `Too many plan sessions on ${machine} right now`;
    case "signed_out":
      return `Not signed in on ${machine}`;
    case "expired":
      return `Sign-in expired on ${machine}`;
    case "not_eligible":
      return label(p, "not_eligible");
    case "unavailable":
      return `No models available on ${machine} right now`;
    case "no_sandbox":
      return "Not available on Linux yet";
    case "sandbox_failed":
      return `The sandbox check failed on ${machine}`;
    case "locked":
      return `${machine}: ${label(p, "locked")} "Sign out anyway" is in that computer's ${document.title} window.`;
    case "excludes_other_login":
      return `${machine}: ${label(p, "excludes_other_login")}`;
    case "unsandboxed_sessions_live":
    case "already_signed_in":
      return `${machine} cannot do that right now (${why.replaceAll("_", " ")}).`;
  }
}

const REFUSALS: readonly LoginRefusal[] = ["forbidden_by_policy", "node_too_old", "busy", "signed_out", "expired", "not_eligible", "unavailable", "no_sandbox", "sandbox_failed", "unsandboxed_sessions_live", "already_signed_in", "locked", "excludes_other_login"];

/** The refusal in a failed status's `detail`, `login_unavailable <why>`, or null for any other detail. */
export const refusalOf = (detail: string | undefined): LoginRefusal | null => REFUSALS.find((r) => detail === `login_unavailable ${r}`) ?? null;

/** The node refuses a body over the plan route's size limit with this `param`. */
const TOO_LONG_PARAM = "body_too_large";

export interface LoginNotice {
  seq: number;
  failure: LoginFailure | null;
  /** From a session the node refused at start: `failed` with detail `login_unavailable <why>`. */
  refusal: LoginRefusal | null;
  /** The provider's request id of the failed call, for the person to quote. */
  requestId: string | null;
  /** Plan calls the turn made before it failed. */
  turnCalls: number;
}

export interface Words {
  code: string;
  text: string;
  /** Show the manage link before the text. */
  manage: boolean;
  requestId: string | null;
}

export function failureWords(p: LoginProvider, n: LoginNotice, machine: string): Words {
  const words = (code: string, text: string, extra: Partial<Words> = {}): Words => ({ code, text, manage: false, requestId: null, ...extra });
  if (n.refusal) return words(`refused_${n.refusal}`, refusalWords(p, n.refusal, machine));
  const f = n.failure;
  if (!f) return words("unknown", "");
  switch (f.kind) {
    case "expired":
      return words("expired", label(p, "expired"));
    case "signed_out":
      return words("signed_out", `Signed out on ${machine}`);
    case "off":
      return words("off", `Turned off on ${machine}`);
    case "sandbox_failed":
      return words("sandbox_failed", `The sandbox check failed on ${machine}`);
    case "not_eligible":
      return words("not_eligible", label(p, "not_eligible"));
    case "rate_limited":
      return words(f.until ? "usage_limit" : "usage_limit_no_time", f.until ? label(p, "usage_limit", { time: clock(f.until) }) : label(p, "usage_limit_no_time"), { manage: true });
    case "unavailable":
      return words("unavailable", label(p, "unavailable"), { requestId: n.requestId });
    case "call_cap":
      return f.scope === "turn"
        ? words("turn_cap", label(p, "turn_cap", { n: n.turnCalls || undefined }))
        : words("hourly_cap", label(p, "hourly_cap", { time: f.until ? clock(f.until) : undefined }));
    case "unsupported_request":
      return f.param === TOO_LONG_PARAM ? words("too_long", label(p, "too_long")) : words("refused", label(p, "refused", { param: f.param }));
  }
}

export interface CallWords {
  code: string;
  text: string;
  ok: boolean;
  manage: boolean;
}

/** The answer to a `SetLogin` from the Machines screen. */
export function callWords(action: "sign_out" | "check", r: SetLoginResult, p: LoginProvider, machine: string): CallWords {
  if (r.ok) {
    if (action === "sign_out" && r.revoke_failed) return { code: "revoke_failed", text: label(p, "revoke_failed"), ok: true, manage: true };
    return { code: "ok", text: action === "sign_out" ? `Signed out on ${machine}.` : `Checked ${machine}.`, ok: true, manage: false };
  }
  const f = r.failure;
  const no = (code: string, text: string): CallWords => ({ code, text, ok: false, manage: false });
  switch (f.error) {
    case "login_unavailable":
      return no(f.why === "locked" ? "locked" : `refused_${f.why}`, refusalWords(p, f.why, machine));
    case "node_offline":
      return no("node_offline", `The request did not reach ${machine}. Try again.`);
    case "node_timeout":
      return no("node_timeout", `${machine} did not answer in time; it may still finish. Check shows the result.`);
    case "network":
      return no("network", "Can't reach the control plane. Try again.");
    case "not_found":
      return no("not_found", `${machine} is no longer paired.`);
    case "view_only":
    case "forbidden":
    case "permission_denied":
      return no("forbidden", "This device may not do that.");
    default:
      return no(f.error, `Could not do that (${f.error}).`);
  }
}
