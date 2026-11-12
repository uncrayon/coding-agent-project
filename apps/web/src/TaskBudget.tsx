import type { SessionView, TreeView } from "@alethio/protocol";
import type { SourceKey } from "./logins.ts";
import { tokens } from "./format.ts";
import { usd } from "./spend.ts";
import { capDollars, MIN_TASK_CAP, type SpendChoice } from "./task-budget.ts";

export function TaskBudget({ choice, value, onChange, preset, usesPlan, error }: { choice: SpendChoice; value: string; onChange: (choice: SpendChoice) => void; preset: string; usesPlan: boolean; error: string | null }) {
  const unlimited = choice.kind === "unlimited";
  return <section class="task-budget" aria-label="Task spending limit">
    <div class="task-budget-controls"><label class="task-budget-input"><span>API spend limit</span><span class="task-budget-dollars">$<input aria-label="API spend limit in USD" data-testid="task-budget-input" type="number" inputMode="decimal" min={capDollars(MIN_TASK_CAP)} max="2" step="0.01" value={value} disabled={unlimited} onInput={(event) => onChange({ kind: "limited", draft: event.currentTarget.value })} aria-describedby="task-budget-explanation" /></span></label><label class="task-budget-unlimited"><input type="checkbox" checked={unlimited} onChange={(event) => onChange({ kind: event.currentTarget.checked ? "unlimited" : "limited", draft: choice.draft })} />Unlimited spend</label></div>
    <div class="task-budget-explanation" id="task-budget-explanation"><strong>{unlimited ? "Unlimited API spend" : choice.draft !== null ? "You set this cap" : preset}</strong><p>{unlimited ? "No API spending cap. You pay for all API usage. Token and time limits still apply." : usesPlan ? "Your connected plan pays for this agent. This cap covers API-key calls by helpers, not your plan's usage limit." : `${document.title} stops API calls at this task-wide cap. You pay only for usage, not the cap.`}</p></div>
    {error && <p class="form-error task-budget-error" role="alert">{error}</p>}
  </section>;
}

export function SessionBudget({ view, tree, source }: { view: SessionView; tree: TreeView | null; source: SourceKey }) {
  const cap = tree?.limits.budget.nanousd ?? null;
  const spent = tree?.spent.nanousd ?? view.spend.nanousd;
  const processed = tree?.spent.tokens ?? view.spend.input_tokens + view.spend.output_tokens;
  const minutes = Math.floor((tree?.spent.wall_ms ?? 0) / 60_000);
  return <section class="inspector-card task-spend" data-testid="session-budget">
    <div class="inspector-label"><h2>API SPEND</h2><span class="mono">{usd(spent)} spent</span></div>
    {cap !== null ? <><div class="task-spend-cap">Task cap <strong>${capDollars(cap)}</strong></div><progress class="session-budget-track" aria-label="Task API spend" value={spent} max={Math.max(1, cap)} /><p class="muted small">{document.title} enforces this task cap. It is not an account balance or an extra charge. You can choose the cap when starting a new task.</p></> : tree === null ? <p class="muted small">Task limits are loading…</p> : <><div class="task-spend-cap">Task cap <strong>Unlimited API spend</strong></div><p class="muted small">No API spending cap. Token and time limits still apply.</p></>}
    {source !== "gateway" && <p class="muted small">Your connected plan pays for this agent. {tree !== null && cap === null ? "API-key calls by helpers have no dollar cap." : "This dollar cap applies to API-key calls by helpers."} Your plan provider manages its usage limits.</p>}
    <div class="inspector-stats mono muted"><span>{tokens(processed)} tokens processed</span><span>{minutes}m elapsed</span>{tree?.limits.budget.wall_ms != null && <span>{Math.round(tree.limits.budget.wall_ms / 60_000)}m time limit</span>}</div>
  </section>;
}
