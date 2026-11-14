import type { NodeView, TreeLimits } from "@alethio/protocol";
import type { Recipe } from "./recipes.ts";

export const DEFAULT_TASK_CAP = 100_000_000;
export const MIN_TASK_CAP = 50_000_000;
export const MAX_TASK_CAP = 2_000_000_000;

export type SpendChoice = { kind: "limited" | "unlimited"; draft: string | null };
export type ParsedCap = { kind: "valid"; nanousd: TreeLimits["budget"]["nanousd"] } | { kind: "invalid"; message: string };
export type ApiHelperChoice = { kind: "disabled" } | { kind: "enabled"; allowance: string; helper: string };

export interface ApiHelperTarget {
  model: string;
  provider: string;
  name: string;
  reserve: number | null;
}

const PROVIDER_NAMES: Readonly<Record<string, string>> = { deepseek: "DeepSeek", openrouter: "OpenRouter" };
export const providerName = (provider: string) => PROVIDER_NAMES[provider] ?? provider;

export function apiHelperTargets(nodes: readonly NodeView[]): ApiHelperTarget[] {
  const targets = new Map<string, ApiHelperTarget>();
  for (const node of nodes) {
    if (!node.online || !["agents", "leases", "mixed_funding_v1"].every((feature) => node.capabilities.features?.includes(feature))) continue;
    for (const model of node.capabilities.gateway.models) {
      if (!model.available || !model.price || !node.capabilities.harnesses.some((harness) => harness.state === "ready" && harness.models.includes(model.id))) continue;
      const reserve = model.required_request_reserve_nanousd;
      const target = { model: model.id, provider: model.provider, name: model.display_name ?? model.id, reserve: reserve !== undefined && Number.isSafeInteger(reserve) && reserve > 0 ? reserve : null };
      const key = `${target.provider}/${target.model}`;
      const previous = targets.get(key);
      if (!previous || target.reserve !== null && (previous.reserve === null || target.reserve < previous.reserve)) targets.set(key, target);
    }
  }
  return [...targets.values()];
}

export function helperLaunchProblem(choice: ApiHelperChoice, targets: readonly ApiHelperTarget[]): string | null {
  if (choice.kind === "disabled") return null;
  const allowance = parseHelperAllowance(choice);
  const helper = parseTaskCap(choice.helper);
  if (allowance.kind !== "valid" || allowance.nanousd === null || helper.kind !== "valid" || helper.nanousd === null) return null;
  const helperLimit = helper.nanousd;
  const totalLimit = allowance.nanousd;
  if (targets.some((target) => target.reserve !== null && target.reserve <= helperLimit && target.reserve <= totalLimit)) return null;
  const reserves = targets.flatMap((target) => target.reserve === null ? [] : [target.reserve]);
  if (reserves.length === 0) return "No ready API helper has a verified request reservation. Check the provider connection or update this computer, or turn off paid API helpers.";
  const minimum = Math.ceil(Math.min(...reserves) / 10_000_000) * 10_000_000;
  return `No API helper fits these limits. Set the per-helper limit to at least $${capDollars(minimum)}, or turn off paid API helpers.`;
}

export function parseHelperAllowance(choice: ApiHelperChoice): ParsedCap {
  if (choice.kind === "disabled") return { kind: "valid", nanousd: null };
  const allowance = parseTaskCap(choice.allowance);
  const helper = parseTaskCap(choice.helper);
  if (allowance.kind === "invalid" || helper.kind === "invalid") return { kind: "invalid", message: "Enter the total API allowance and the per-helper limit, each from $0.05 to $2.00." };
  if (helper.nanousd === null || allowance.nanousd === null || helper.nanousd > allowance.nanousd) return { kind: "invalid", message: "The per-helper limit cannot exceed the total API allowance." };
  return allowance;
}

export function parseTaskCap(value: string): ParsedCap {
  const text = value.trim();
  if (/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(text)) {
    const [whole = "0", fraction = ""] = text.split(".");
    const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
    if (cents >= MIN_TASK_CAP / 10_000_000 && cents <= MAX_TASK_CAP / 10_000_000) return { kind: "valid", nanousd: cents * 10_000_000 };
  }
  return { kind: "invalid", message: "Choose a task cap from $0.05 to $2.00, in cents. Lower caps can block the first API request." };
}

export const capDollars = (nanousd: number) => `${Math.floor(nanousd / 1_000_000_000)}.${String(nanousd % 1_000_000_000).padStart(9, "0").replace(/0+$/, "").padEnd(2, "0")}`;

export function taskLimits(nanousd: TreeLimits["budget"]["nanousd"], followUps: boolean, recipe?: Recipe): TreeLimits {
  return {
    budget: { tokens: recipe ? 2_000_000 : 4_000_000, nanousd, wall_ms: recipe ? 1_800_000 : 3_600_000 },
    max_depth: 3,
    max_fanout: 8,
    max_agents: 16,
    max_pair_rounds: recipe ? 3 : 20,
    max_turns: recipe || followUps ? 32 : 8,
    send_back_rounds: 2,
    stuck_after_ms: 300_000,
    coordination_budget_pct: 10,
  };
}
