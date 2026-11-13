import type { LoginOffer, LoginState, NodeView } from "@alethio/protocol";
import type { Page } from "playwright";
import { NODE, SESSION_ULID } from "../../../packages/protocol/ts/test/events.ts";
import type { Seen } from "./pwa.ts";

export const NODE_B = "node:01JC0000000000000000000011";
export const ulid = (id: string) => id.slice(id.indexOf(":") + 1);
export const LOGIN = `/api/nodes/${ulid(NODE)}/login`;
export const PLAN = { kind: "login", provider: "openai" };
export const offer = (state: LoginState, models: string[] = ["gpt-5-codex", "gpt-5"]): LoginOffer => ({ provider: "openai", state, models: state === "signed_in" ? models : [] });

export interface NodeOpts {
  id?: string;
  name?: string;
  online?: boolean;
  /** Offers per harness id. */
  logins?: Record<string, LoginOffer[]>;
  gateway?: Record<string, boolean>;
  harnesses?: string[];
}

/** A node as GET /api/nodes answers it: the plan harnesses with their gateway models and the logins they carry. */
export function node(o: NodeOpts = {}): NodeView {
  const gateway = o.gateway ?? { "deepseek-flash": true };
  const models = Object.keys(gateway);
  return {
    node: o.id ?? NODE,
    name: o.name ?? "laptop",
    online: o.online ?? true,
    last_seen: "2026-11-05T08:00:00.123Z",
    capabilities: {
      os: "darwin-aarch64",
      features: ["agents", "capabilities", "logins"],
      harnesses: (o.harnesses ?? ["codex", "pi", "dsh", "claude-code"]).map((id) => ({
        id,
        version: "1.0.0",
        adapter_version: "0.100.0",
        models,
        efforts: ["low", "high"],
        state: "ready",
        detail: null,
        approval_model: "per_tool",
        auth: "gateway_api_key",
        ...(o.logins?.[id] ? { logins: o.logins[id] } : {}),
      })),
      gateway: { models: models.map((id) => ({ id, provider: gateway[id] ? "deepseek" : "openrouter", available: gateway[id]!, price: { input_cache_miss_nanousd_per_mtok: 150000000, output_nanousd_per_mtok: 600000000, tiered: true } })) },
      workspaces: [{ provider: "git-worktree", ready: true, detail: null }],
    },
    cp: "local",
    live_sessions: 0,
    max_live_sessions: 4,
    agents: [],
  } as unknown as NodeView;
}

export const signedIn = (state: LoginState = "signed_in", models?: string[]) => ({ codex: [offer(state, models)], pi: [offer(state, models)], dsh: [offer(state, models)] });

export const CREATE = "POST /api/sessions";
export const REFUSED = { [CREATE]: { status: 404, body: { error: "not_found" } } };
export const CREATED = { [CREATE]: { status: 201, body: { session: `session:${SESSION_ULID}` } } };

export const group = (page: Page, source: string) => page.locator(`[data-testid=model-group][data-source=${source}]`);
export const chips = (page: Page, source: string) => group(page, source).locator("[data-value]").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.value));
export const checked = (page: Page) => page.locator("[data-testid=pick-model] [aria-checked=true]").evaluateAll((els) => els.map((e) => `${(e as HTMLElement).dataset.source}:${(e as HTMLElement).dataset.value}`));
export const text = async (page: Page, id: string) => (await page.getByTestId(id).textContent())!.replace(/\s+/g, " ").trim();
export const created = (seen: Seen[]) => seen.filter((r) => r.method === "POST" && r.path === "/api/sessions");
export const set = (page: Page, k: string, v: string) => page.evaluate(([k, v]) => localStorage.setItem(k!, v!), [k, v]);

export async function start(page: Page) {
  await page.getByTestId("prompt").fill("write the notes");
  await page.locator("[data-testid=start]:not([disabled])").click();
}
