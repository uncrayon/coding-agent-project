// Gateway spend for one session, folded from `model_call` events (M2-PLAN §1.3). Until the
// protocol reducer carries `SessionView.spend` (U2) and parses `model_call` (U1), such an event
// reaches the PWA as `unknown` with its original type and payload, so the fold reads both forms.
import type { Event } from "@alethio/protocol";
import type { ModelCallCost } from "../../control-plane/src/pending-protocol.ts";

export interface Spend {
  source: "gateway";
  calls: number;
  priced_calls: number;
  partial_calls: number;
  nanousd: number;
  input_tokens: number;
  output_tokens: number;
}

export const NO_SPEND: Spend = { source: "gateway", calls: 0, priced_calls: 0, partial_calls: 0, nanousd: 0, input_tokens: 0, output_tokens: 0 };

function modelCall(e: Event): ModelCallCost | null {
  if ((e.type as string) === "model_call") return e.payload as unknown as ModelCallCost;
  if (e.type === "unknown" && e.payload.original_type === "model_call" && e.v === 1) return e.payload.original_payload as unknown as ModelCallCost;
  return null;
}

export function foldSpend(s: Spend, e: Event): Spend {
  const c = modelCall(e);
  if (!c) return s;
  const nanousd = c.cost?.nanousd;
  const priced = typeof nanousd === "number";
  return {
    ...s,
    calls: s.calls + 1,
    priced_calls: s.priced_calls + (priced ? 1 : 0),
    partial_calls: s.partial_calls + (c.partial ? 1 : 0),
    nanousd: s.nanousd + (priced ? nanousd : 0),
    input_tokens: s.input_tokens + (c.tokens?.input_total ?? 0),
    output_tokens: s.output_tokens + (c.tokens?.output ?? 0),
  };
}

/** USD to 4 decimals from integer nano-USD, rounding half up once: 1_250_000 nUSD is $0.0013. */
export function usd(nanousd: number): string {
  const tenThousandths = Math.floor((nanousd + 50_000) / 100_000);
  return `$${Math.floor(tenThousandths / 10_000)}.${String(tenThousandths % 10_000).padStart(4, "0")}`;
}
