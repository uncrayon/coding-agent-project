// `packages/protocol/data/login-policy.json` (docs/M5.2-PLAN.md §1.2): the table that can only
// narrow which harness may run on which login. `packages/protocol/rust/src/login_policy.rs` is
// its Rust mirror, and the node's compiled `LOGIN_PAIRS` bound both. The control plane and the
// PWA read this file to refuse and to label; the node decides.

import type { LoginProvider } from "./generated/index.ts";
import bundled from "../../data/login-policy.json" with { type: "json" };

export const LOGIN_PROVIDERS: readonly LoginProvider[] = ["openai", "anthropic"];

/** The harnesses a login can serve. Closed: a new one is a code change, not data. Phase 2 adds `claude-code` and Phase 3 `opencode`. */
export const LOGIN_HARNESSES: readonly string[] = ["codex", "pi", "dsh"];

/** The harnesses the Claude login can serve: Claude Code and nothing else, whatever the table says (docs/CLAUDE-PLAN-LOGIN.md). `LOGIN_HARNESSES` is the OpenAI login's closed set. */
export const CLAUDE_LOGIN_HARNESSES: readonly string[] = ["claude-code"];

/** The closed set of harnesses `provider`'s login may ever serve. */
export const loginHarnesses = (provider: LoginProvider): readonly string[] => (provider === "anthropic" ? CLAUDE_LOGIN_HARNESSES : LOGIN_HARNESSES);

/** How a provider signs in: the node's broker holds the grant, or the harness CLI holds its own. */
export type SignInPolicy = { broker: "chatgpt" } | { cli: "claude" };

export interface ProviderPolicy {
  harnesses: string[];
  max_live: number;
  sign_in: SignInPolicy;
}

/** Label values are strings, except lists of strings such as `breaks`. */
export type LoginLabels = Record<string, string | string[]>;

export interface LoginPolicy {
  providers: Partial<Record<LoginProvider, ProviderPolicy>>;
  labels: Partial<Record<LoginProvider, LoginLabels>>;
}

type Obj = Record<string, unknown>;

function obj(v: unknown, path: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${path}: expected an object`);
  return v as Obj;
}

function provider(key: string): LoginProvider {
  if (!LOGIN_PROVIDERS.includes(key as LoginProvider)) throw new Error(`provider ${JSON.stringify(key)} is not in the closed set ${LOGIN_PROVIDERS.join(", ")}`);
  return key as LoginProvider;
}

function signIn(p: LoginProvider, v: unknown, path: string): SignInPolicy {
  const o = obj(v, path);
  const keys = Object.keys(o).join(",");
  if (p === "openai" && keys === "broker" && o.broker === "chatgpt") return { broker: "chatgpt" };
  if (p === "anthropic" && keys === "cli" && o.cli === "claude") return { cli: "claude" };
  throw new Error(`${path}: ${JSON.stringify(o)} is not this provider's sign_in`);
}

function providerPolicy(p: LoginProvider, v: unknown, path: string): ProviderPolicy {
  const o = obj(v, path);
  if (!Array.isArray(o.harnesses)) throw new Error(`${path}.harnesses: expected an array`);
  const closed = loginHarnesses(p);
  const harnesses = o.harnesses.map((h, i) => {
    if (typeof h !== "string" || !closed.includes(h)) throw new Error(`${path}.harnesses[${i}]: ${JSON.stringify(h)} is not in the closed set ${closed.join(", ")}`);
    return h;
  });
  if (new Set(harnesses).size !== harnesses.length) throw new Error(`${path}.harnesses: a harness is listed twice`);
  if (typeof o.max_live !== "number" || !Number.isSafeInteger(o.max_live) || o.max_live < 0) throw new Error(`${path}.max_live: expected a non-negative integer`);
  return { harnesses, max_live: o.max_live, sign_in: signIn(p, o.sign_in, `${path}.sign_in`) };
}

function labels(v: unknown, path: string): LoginLabels {
  const out: LoginLabels = {};
  for (const [k, x] of Object.entries(obj(v, path))) {
    if (typeof x === "string" || (Array.isArray(x) && x.every((y) => typeof y === "string"))) out[k] = x as string | string[];
    else throw new Error(`${path}.${k}: neither a string nor a list of strings`);
  }
  return out;
}

/** Throws an `Error` naming the first provider or harness outside the closed sets, or the first malformed entry. */
export function parseLoginPolicy(v: unknown): LoginPolicy {
  const o = obj(v, "$");
  const policy: LoginPolicy = { providers: {}, labels: {} };
  for (const [k, x] of Object.entries(obj(o.providers, "$.providers"))) {
    const p = provider(k);
    policy.providers[p] = providerPolicy(p, x, `$.providers.${k}`);
  }
  for (const [k, x] of Object.entries(obj(o.labels, "$.labels"))) {
    const p = provider(k);
    if (policy.providers[p] === undefined) throw new Error(`labels for ${k}, which the table does not list`);
    policy.labels[p] = labels(x, `$.labels.${k}`);
  }
  for (const k of Object.keys(policy.providers)) if (policy.labels[k as LoginProvider] === undefined) throw new Error(`${k}: no labels`);
  return policy;
}

/** The table this build ships. */
export const loginPolicy: LoginPolicy = parseLoginPolicy(bundled);

/** Whether the table lets `harness` run on `provider`'s login. */
export function loginPairAllowed(provider: LoginProvider, harness: string, policy: LoginPolicy = loginPolicy): boolean {
  return policy.providers[provider]?.harnesses.includes(harness) ?? false;
}
