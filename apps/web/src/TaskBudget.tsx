import type { SessionView, TreeView } from "@alethio/protocol";
import { label, type SourceKey } from "./logins.ts";
import { tokens } from "./format.ts";
import { usd } from "./spend.ts";
import { capDollars, MIN_TASK_CAP, providerName, type ApiHelperChoice, type ApiHelperTarget, type SpendChoice } from "./task-budget.ts";

export function ApiHelperBudget({ choice, onChange, available, targets, error }: { choice: ApiHelperChoice; onChange: (choice: ApiHelperChoice) => void; available: boolean; targets: readonly ApiHelperTarget[]; error: string | null }) {
  return <section class="task-budget api-helper-budget" aria-label="API helpers">
    <div class="task-budget-explanation"><label class="small check"><input type="checkbox" data-testid="allow-api-helpers" checked={choice.kind === "enabled"} disabled={!available} onChange={(event) => onChange(event.currentTarget.checked ? { kind: "enabled", allowance: "1.00", helper: "0.25" } : { kind: "disabled" })} />Allow paid API helpers</label><p>{available ? "Your main agent stays on your subscription. API helpers use your saved provider keys and share the allowance below." : "Update this computer to enable spend-capped API helpers."}</p>
    {choice.kind === "enabled" && <><div class="api-helper-limits"><label>Total API allowance <span class="task-budget-dollars">$<input class="form-field" aria-label="Total API helper allowance in USD" type="number" min="0.05" max="2" step="0.01" inputMode="decimal" value={choice.allowance} onInput={(event) => onChange({ ...choice, allowance: event.currentTarget.value })} /></span></label><label>Per-helper limit <span class="task-budget-dollars">$<input class="form-field" aria-label="Per-helper API limit in USD" type="number" min="0.05" max="2" step="0.01" inputMode="decimal" value={choice.helper} onInput={(event) => onChange({ ...choice, helper: event.currentTarget.value })} /></span></label></div><p>Each helper must request a finite limit. When the API allowance runs out, your subscription agent can still report back. API helpers cannot launch further paid helpers.</p><p>A call holds a conservative maximum-cost reserve before it starts. A small limit may block the first request.</p></>}
    {choice.kind === "enabled" && <div aria-label="API helper reservations">{targets.map((target) => <p key={`${target.provider}/${target.model}`} data-testid="helper-reservation"><strong>{target.name} · {providerName(target.provider)}</strong><br />{target.reserve === null ? "Request reservation unavailable on this computer." : `Reserves $${capDollars(target.reserve)} before each request. This is not an estimated charge.`}</p>)}</div>}
    {error && <p class="form-error" role="alert">{error}</p>}</div>
  </section>;
}

export function TaskBudget({ choice, value, onChange, preset, error }: { choice: SpendChoice; value: string; onChange: (choice: SpendChoice) => void; preset: string; error: string | null }) {
  const unlimited = choice.kind === "unlimited";
  return <section class="task-budget" aria-label="Task spending limit">
    <div class="task-budget-controls"><label class="task-budget-input"><span>API stop threshold</span><span class="task-budget-dollars">$<input class="form-field" aria-label="API stop threshold in USD" data-testid="task-budget-input" type="number" inputMode="decimal" min={capDollars(MIN_TASK_CAP)} max="2" step="0.01" value={value} disabled={unlimited} onInput={(event) => onChange({ kind: "limited", draft: event.currentTarget.value })} aria-describedby="task-budget-explanation" /></span></label><label class="task-budget-unlimited"><input type="checkbox" checked={unlimited} onChange={(event) => onChange({ kind: event.currentTarget.checked ? "unlimited" : "limited", draft: choice.draft })} />Unlimited spend</label></div>
    <div class="task-budget-explanation" id="task-budget-explanation"><strong>{unlimited ? "Unlimited API spend" : choice.draft !== null ? "You set this threshold" : preset}</strong><p>{unlimited ? "No API spending cap. You pay for all API usage. Token and time limits still apply." : `${document.title} stops new API calls when reported usage reaches this threshold. This is not a hard spending cap; a request already in progress can exceed it.`}</p></div>
    {error && <p class="form-error task-budget-error" role="alert">{error}</p>}
  </section>;
}

export function SessionBudget({ view, tree, source }: { view: SessionView; tree: TreeView | null; source: SourceKey | null }) {
  const cap = tree?.limits.budget.nanousd ?? null;
  const helperAllowance = tree?.api_helpers?.kind === "enabled" ? cap : null;
  const helper = source === "gateway" && helperAllowance !== null ? tree?.agents.find((agent) => agent.session === view.session && agent.parent !== null) : undefined;
  const spent = tree?.spent.nanousd ?? view.spend.nanousd;
  const processed = tree?.spent.tokens ?? view.spend.input_tokens + view.spend.output_tokens;
  const minutes = Math.floor((tree?.spent.wall_ms ?? 0) / 60_000);
  const stats = <div class="inspector-stats mono muted"><span>{tokens(processed)} tokens processed</span><span>{minutes}m elapsed</span>{tree?.limits.budget.wall_ms != null && <span>{Math.round(tree.limits.budget.wall_ms / 60_000)}m time limit</span>}</div>;
  if (helper && helperAllowance !== null && helper.budget.nanousd != null) return <section class="inspector-card task-spend" data-testid="session-budget"><div class="inspector-label"><h2>API HELPER</h2><span class="mono">{usd(helper.spent.nanousd)} used</span></div><div class="task-spend-cap">Helper limit <strong>${capDollars(helper.budget.nanousd)}</strong></div><progress class="session-budget-track" aria-label="Helper API allowance used" value={helper.spent.nanousd} max={helper.budget.nanousd} /><p class="muted small">Shared task allowance ${capDollars(helperAllowance)}. {usd(spent)} used across all API helpers.</p><p class="muted small">Your parent agent stays on its subscription. Requests without usage information retain their maximum-cost reserve.</p></section>;
  if (source === null) return <section class="inspector-card task-spend" data-testid="session-budget"><h2>USAGE</h2><p class="muted small">Loading usage…</p>{stats}</section>;
  if (source !== "gateway") return <section class="inspector-card task-spend" data-testid="session-budget"><div class="inspector-label"><h2>PLAN USAGE</h2><span>{label(source, "picker_note")}</span></div><p class="muted small">{label(source, "spend")} Your provider manages its usage limits. Token and time limits still apply.</p>{helperAllowance !== null ? <><div class="task-spend-cap">API helper allowance <strong>${capDollars(helperAllowance)}</strong></div><p class="muted small">Reported API usage and retained reserves: {usd(spent)}</p><progress class="session-budget-track" aria-label="API helper allowance used" value={spent} max={Math.max(1, helperAllowance)} /><p class="muted small">Includes reserves kept when provider usage could not be confirmed. Reports can lag active work; the task and helper limits still apply before each request. This allowance does not limit your subscription.</p></> : spent > 0 && <p class="muted small">API helper spend: {usd(spent)}</p>}{stats}</section>;
  return <section class="inspector-card task-spend" data-testid="session-budget">
    <div class="inspector-label"><h2>API SPEND</h2><span class="mono">{usd(spent)} spent</span></div>
    {cap !== null ? <><div class="task-spend-cap">Stop threshold <strong>${capDollars(cap)}</strong></div><progress class="session-budget-track" aria-label="Task API spend" value={spent} max={Math.max(1, cap)} /><p class="muted small">This best-effort stopping threshold requires priced usage. A request already in progress can exceed it; this is not a hard spending cap.</p></> : tree === null ? <p class="muted small">Task limits are loading…</p> : <><div class="task-spend-cap">Task cap <strong>Unlimited API spend</strong></div><p class="muted small">No API spending cap. Token and time limits still apply.</p></>}
    {stats}
  </section>;
}
