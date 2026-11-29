import { pendingApprovals, TERMINAL, type ApprovalState, type BoardView, type SessionView, type ToolCallState, type TreeView } from "@alethio/protocol";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, requestId, ulidOf } from "../api.ts";
import { sessionRoots, useDirectory } from "../directory.tsx";
import { relTime, tokens } from "../format.ts";
import type { Navigate } from "../main.tsx";
import { usePoll, useReplication } from "../poll.ts";
import { DEFAULT_RECIPE, RECIPES, type Recipe } from "../recipes.ts";
import { useSessionStream } from "../session-stream.ts";
import { useCan } from "../scope.ts";
import { usd } from "../spend.ts";
import { transport } from "../transport.ts";
import { useSessionProjectContext } from "../projects.ts";
import { toolPresentation } from "../tool-presentation.ts";
import { Markdown } from "./Markdown.tsx";
import { NewTask } from "./NewTask.tsx";

export function HighStart({ nav }: { nav: Navigate }) {
  const { nodes, sessions } = useDirectory();
  const [recipe, setRecipe] = useState<Recipe>(DEFAULT_RECIPE);
  const today = new Date().toDateString();
  const todayTasks = sessionRoots(sessions ?? []).filter(({ s }) => new Date(s.created_at).toDateString() === today);
  const todaySpend = todayTasks.reduce((total, task) => total + task.spend, 0);
  return <main class="high-start" data-testid="high-start">
    <header class="high-header"><span>New task</span><span class="muted small">Today · {todayTasks.length} tasks · {usd(todaySpend)} API spend</span></header>
    <div class="high-start-scroll">
      <NewTask nav={nav} nodes={nodes} high recipe={recipe} />
      <section class="high-recipes" aria-labelledby="high-recipes-title">
        <div class="high-section-head"><h2 id="high-recipes-title">Or start from a recipe</h2><span class="muted small">Each one says what you get back.</span></div>
        <div class="high-recipe-grid">{RECIPES.map((r) => <button key={r.id} type="button" class="high-recipe" data-testid="high-recipe" data-recipe={r.id} aria-pressed={recipe?.id === r.id} onClick={() => setRecipe(r)}><strong>{r.title}</strong><span>{r.description}</span><span class="mono">API-key budget cap {usd(r.budgetNanousd)}</span></button>)}</div>
      </section>
    </div>
    <footer class="high-footer"><span><span class={`dot ${nodes?.some((node) => node.online) ? "on" : ""}`} />{nodes?.find((node) => node.online)?.name ?? "No online machine"}</span><span>{todayTasks.length} tasks today</span><span>{usd(todaySpend)} API spend today</span><span>Ready when you are</span></footer>
  </main>;
}

interface ReviewFile {
  path: string;
  status: string;
  added: number;
  removed: number;
  diff: string;
}
interface WorkspaceReview {
  state: "ready" | "accepted" | "dropped" | "unavailable";
  source: string | null;
  branch: string | null;
  base: string | null;
  files: ReviewFile[];
  reason: string | null;
}
interface AttemptGroup { root: string; sessions: string[] }
type ReviewState = { kind: "loading" } | { kind: "available"; value: WorkspaceReview } | { kind: "unavailable"; reason: string };
type ActionState = { kind: "idle" } | { kind: "sending"; action: string } | { kind: "error"; text: string };

function parseAttempts(value: unknown): AttemptGroup | null {
  if (typeof value !== "object" || value === null || !("root" in value) || !("sessions" in value) || typeof value.root !== "string" || !Array.isArray(value.sessions)) return null;
  const ids: string[] = [];
  for (const session of value.sessions) {
    if (typeof session !== "string" || !/^(?:session:)?[0-9A-HJKMNP-TV-Z]{26}$/.test(session)) return null;
    ids.push(ulidOf(session));
  }
  return ids.length ? { root: ulidOf(value.root), sessions: [...new Set(ids)] } : null;
}

async function attempts(ulid: string, next?: string): Promise<AttemptGroup | null> {
  try {
    const response = await fetch(next ? "/desktop/workspaces/attempts" : `/desktop/workspaces/attempts?session=${encodeURIComponent(ulid)}`, next ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ parent: ulid, session: next }) } : {});
    const body: unknown = await response.json();
    return response.ok ? parseAttempts(body) : null;
  } catch { return null; }
}

function nullableString(v: unknown): v is string | null { return v === null || typeof v === "string"; }
function parseReview(value: unknown): WorkspaceReview | null {
  if (typeof value !== "object" || value === null || !("state" in value) || !("source" in value) || !("branch" in value) || !("base" in value) || !("files" in value) || !("reason" in value)) return null;
  if (value.state !== "ready" && value.state !== "accepted" && value.state !== "dropped" && value.state !== "unavailable") return null;
  if (!nullableString(value.source) || !nullableString(value.branch) || !nullableString(value.base) || !nullableString(value.reason) || !Array.isArray(value.files)) return null;
  const files: ReviewFile[] = [];
  for (const file of value.files) {
    if (typeof file !== "object" || file === null || !("path" in file) || !("status" in file) || !("added" in file) || !("removed" in file) || !("diff" in file)) return null;
    if (typeof file.path !== "string" || typeof file.status !== "string" || typeof file.added !== "number" || !Number.isFinite(file.added) || typeof file.removed !== "number" || !Number.isFinite(file.removed) || typeof file.diff !== "string") return null;
    files.push({ path: file.path, status: file.status, added: file.added, removed: file.removed, diff: file.diff });
  }
  return { state: value.state, source: value.source, branch: value.branch, base: value.base, files, reason: value.reason };
}

async function workspaceReview(ulid: string, action?: "accept" | "drop", base?: string | null): Promise<ReviewState> {
  try {
    const response = await fetch(action ? `/desktop/workspaces/${action}` : `/desktop/workspaces/review?session=${encodeURIComponent(ulid)}`, action ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: ulid, base }) } : {});
    const body: unknown = await response.json();
    if (!response.ok) {
      const reason = typeof body === "object" && body !== null && "reason" in body && typeof body.reason === "string" ? body.reason : "The workspace could not be reviewed. Try again from this computer.";
      return { kind: "unavailable", reason };
    }
    const value = parseReview(body);
    return value ? { kind: "available", value } : { kind: "unavailable", reason: "The workspace returned an unreadable review." };
  } catch {
    return { kind: "unavailable", reason: "The workspace could not be reached. Review changes on the computer running this task." };
  }
}

function Decision({ ulid, approval, tool, nav }: { ulid: string; approval: ApprovalState; tool: ToolCallState | undefined; nav: Navigate }) {
  const [action, setAction] = useState<ActionState>({ kind: "idle" });
  const presentation = toolPresentation(tool);
  const can = useCan();
  const { readOnly } = useReplication();
  const answer = async (option: string) => {
    if (action.kind === "sending") return;
    setAction({ kind: "sending", action: option });
    const result = await api.decide(ulid, approval.request.request_id, option);
    setAction(result.ok || result.failure.error === "already_decided" ? { kind: "idle" } : { kind: "error", text: `Could not send your decision (${result.failure.error}).` });
  };
  return <section class="high-decision" data-testid="high-decision" aria-labelledby={`high-ask-${approval.request.request_id}`}>
    <span class="high-eyebrow">◆ Waiting for you</span>
    <h2 id={`high-ask-${approval.request.request_id}`}>{presentation.title}</h2>
    <p>{presentation.purpose ?? "Review this action before the task continues."}</p>
    {presentation.inputDescription ? <p class="muted small">{presentation.inputDescription}</p> : <details><summary>Show the command and details</summary><pre>{JSON.stringify(tool?.raw_input ?? approval.request.raw, null, 2)}</pre></details>}
    <div class="high-decision-actions"><span class="high-decision-question">{presentation.title}</span>{can("approve") ? approval.request.options.map((option) => <button key={option.option_id} class={`btn ${option.kind.startsWith("allow") ? "primary" : "secondary"}`} data-testid="high-approval-option" data-option-kind={option.kind} disabled={readOnly || action.kind === "sending"} onClick={() => void answer(option.option_id)}>{action.kind === "sending" && action.action === option.option_id ? "Sending…" : option.name}</button>) : <p class="muted">Approvals are available on your paired phone. Open Settings on the task's computer if you need to recover access.</p>}
      <button class="depth-link" onClick={() => nav(`/s/${ulid}/approval/${approval.request.request_id}`)}>Full approval details ›</button>
    </div>
    {action.kind === "error" && <p class="form-error" role="alert">{action.text}</p>}
  </section>;
}

function ChildDecision({ ulid, nav, onUnauthorized }: { ulid: string; nav: Navigate; onUnauthorized: () => void }) {
  const { state } = useSessionStream(ulid, onUnauthorized);
  const approval = pendingApprovals(state.view)[0];
  return approval ? <Decision ulid={ulid} approval={approval} tool={state.view.tool_calls[approval.request.tool_call_id]} nav={nav} /> : <section class="high-decision"><span class="high-eyebrow">Waiting for you</span><p>Loading the helper's request…</p></section>;
}

function Versions({ view }: { view: SessionView }) {
  return <section class="high-side-card"><h2 class="high-eyebrow">Versions</h2>{view.checkpoints.length ? <ol class="high-versions">{view.checkpoints.map((checkpoint, index) => <li key={`${checkpoint.commit}-${index}`}><span class="mono">v{index + 1}</span><span><strong>{checkpoint.files_changed} file{checkpoint.files_changed === 1 ? "" : "s"} saved</strong><span class="mono muted">{checkpoint.commit.slice(0, 8)}</span></span><span class="muted small">Working copy branch {checkpoint.branch.replace(/^refs\/heads\//, "")}</span></li>)}</ol> : <p class="muted small">Versions appear when the workspace records a checkpoint.</p>}</section>;
}

export function HighSession({ ulid, nav, onUnauthorized }: { ulid: string; nav: Navigate; onUnauthorized: () => void }) {
  const { state, session, ended, retry } = useSessionStream(ulid, onUnauthorized);
  const { view } = state;
  const project = useSessionProjectContext(ulid, view.state);
  const { sessions, nodes } = useDirectory();
  const summary = sessions?.find((s) => s.session === session);
  const { value: tree } = usePoll<TreeView>(() => api.tree(ulid), [ulid]);
  const { value: board } = usePoll<BoardView>(() => api.board(ulid), [ulid]);
  const can = useCan();
  const { readOnly } = useReplication();
  const [message, setMessage] = useState("");
  const [action, setAction] = useState<ActionState>({ kind: "idle" });
  const [review, setReview] = useState<ReviewState>({ kind: "loading" });
  const [reviewAction, setReviewAction] = useState<"accept" | "drop" | null>(null);
  const [confirmDrop, setConfirmDrop] = useState(false);
  const [group, setGroup] = useState<AttemptGroup>({ root: ulid, sessions: [ulid] });
  const messageId = useRef(requestId());
  const input = useRef<HTMLTextAreaElement>(null);
  const result = view.blocks.findLast((b) => b.kind === "result");
  const lastAnswer = view.blocks.findLast((b) => b.kind === "message" && b.channel === "answer");
  const prompt = view.blocks.find((b) => b.kind === "prompt");
  const complete = TERMINAL.has(view.state) || (view.state === "idle" && result?.kind === "result");
  const failed = view.state === "failed" || view.state === "cancelled";
  const pending = pendingApprovals(view);
  const childWaiting = tree?.agents.find((a) => a.session !== session && a.pending_approvals > 0);
  const completedTasks = board?.tasks.filter((task) => task.status === "done").length ?? 0;
  const spend = tree?.spent.nanousd ?? view.spend.nanousd;
  const budget = tree?.limits.budget.nanousd ?? null;
  const usesPlan = summary?.source?.kind === "login";
  const cost = summary ? usesPlan ? "Plan usage" : usd(spend) : "Loading usage…";
  const title = view.title || summary?.title || "Task";
  const statusLabel = pending.length || childWaiting ? "Needs you" : failed ? view.state === "cancelled" ? "Stopped" : "Did not finish" : complete ? "Ready for review" : "Working";
  const resultText = result?.kind === "result" ? result.result.text : lastAnswer?.kind === "message" ? lastAnswer.text : "";
  const rootAgent = tree?.agents.find((a) => a.session === session);
  const tasks = board?.tasks ?? [];
  const validations = view.blocks.filter((b) => b.kind === "validation");
  const checks = result?.kind === "result" ? result.result.checks : [];
  const works = review.kind === "available" ? review.value : null;
  const native = transport() === "desktop";
  const reviewReady = TERMINAL.has(view.state) && (tree ? tree.agents.every((agent) => TERMINAL.has(agent.state)) : !summary?.tree);
  const permitsMessage = can("act") && !readOnly && view.state === "idle" && !!summary?.conversation && summary.conversation.turn < summary.conversation.max_turns;

  useEffect(() => {
    let live = true;
    setGroup({ root: ulid, sessions: [ulid] });
    if (native) void attempts(ulid).then((value) => { if (live && value) setGroup(value); });
    return () => { live = false; };
  }, [ulid, native]);

  useEffect(() => {
    if (!complete || !native) return;
    let live = true;
    setReview({ kind: "loading" });
    void workspaceReview(ulid).then((value) => { if (live) setReview(value); });
    return () => { live = false; };
  }, [ulid, complete, native]);

  const send = async (event: Event) => {
    event.preventDefault();
    if (!message.trim() || action.kind === "sending" || !permitsMessage) return;
    setAction({ kind: "sending", action: "message" });
    const response = await api.message(ulid, messageId.current, message);
    if (response.ok) { setMessage(""); messageId.current = requestId(); setAction({ kind: "idle" }); }
    else setAction({ kind: "error", text: response.failure.error === "busy" ? "The helpers are still working. Send when this turn finishes." : `Your message was not sent (${response.failure.error}).` });
  };
  const stop = async () => {
    setAction({ kind: "sending", action: "stop" });
    const response = await api.cancel(ulid, requestId());
    setAction(response.ok ? { kind: "idle" } : { kind: "error", text: `The task could not be stopped (${response.failure.error}).` });
  };
  const another = async () => {
    const checkpoint = view.checkpoints[0];
    if (!summary || prompt?.kind !== "prompt" || !checkpoint) return;
    setAction({ kind: "sending", action: "attempt" });
    const response = await api.create({ client_request_id: requestId(), prompt: `${prompt.text}\n\nExplore a different approach from task ${ulid}. Keep your work in this new workspace and explain the tradeoffs in your final answer.`, node: summary.node, harness: summary.harness, model: summary.model, source: summary.source, effort: summary.effort, repo: checkpoint.repo, conversation: true, ...(tree ? { limits: tree.limits, approval_floor: tree.floor } : {}) });
    if (response.ok) {
      const next = ulidOf(response.value.session);
      if (native) await attempts(ulid, next);
      nav(`/high/s/${next}`);
    } else setAction({ kind: "error", text: `Another attempt could not start (${response.failure.error}).` });
  };
  const reviewChanges = async (choice: "accept" | "drop") => {
    if (!works || works.state !== "ready" || !reviewReady || reviewAction) return;
    setReviewAction(choice);
    const next = await workspaceReview(ulid, choice, works.base);
    setReview(next);
    setReviewAction(null);
    setConfirmDrop(false);
  };

  if (ended && ended !== "unauthorized") return <main class="center"><h1>{ended === "not_found" ? "Task not found" : ended === "forbidden" ? "This task is not available to this device" : "The task connection was interrupted"}</h1>{ended === "unreachable" && <button class="btn secondary" onClick={retry}>Reconnect</button>}<button class="depth-link" onClick={() => nav("/")}>Back to tasks</button></main>;
  return <main class={`high-task ${complete ? "is-complete" : "is-working"} ${pending.length || childWaiting ? "has-decision" : ""}`} data-testid="high-session" data-state={view.state}>
    <header class="high-header">
      <button class="high-mobile-back btn ghost" onClick={() => nav("/")}>‹ Tasks</button>
      <h1>{title}</h1>
      <span class={`high-task-status ${pending.length || childWaiting ? "needs-you" : ""}`}>{statusLabel}</span>
      <button class="depth-link high-events" onClick={() => nav(`/s/${ulid}/events`)}>Raw events ›</button>
      {can("act") && !TERMINAL.has(view.state) && <button class="btn secondary" data-testid="high-stop" disabled={readOnly || action.kind === "sending"} onClick={() => void stop()}>Stop</button>}
      {complete && permitsMessage && <button class="btn secondary high-ask-changes" onClick={() => { input.current?.focus(); input.current?.scrollIntoView({ block: "center", behavior: "smooth" }); }}>Ask for changes</button>}
      {project.kind === "available" && <p class="session-project-context" data-testid="session-project"><strong>{project.context.project.label}</strong><span>{project.context.project.source}</span><span>Project branch <strong class="mono">{project.context.project.source_branch ?? "Not recorded"}</strong> · at task start</span></p>}
    </header>
    <div class="high-task-layout"><section class="high-task-main"><div class="high-task-scroll">
      <div class="high-mobile-heading"><h1>{title}</h1><span>{statusLabel}</span><span class="mono">{cost}{summary && budget !== null && !usesPlan ? ` of ${usd(budget)}` : ""}</span></div>
      {prompt?.kind === "prompt" && <div class="high-brief"><span class="muted small">You asked</span><p>{prompt.text.split("\n\nRecipe guidance")[0]}</p></div>}
      {pending[0] && <Decision ulid={ulid} approval={pending[0]} tool={view.tool_calls[pending[0].request.tool_call_id]} nav={nav} />}
      {!pending.length && childWaiting && <ChildDecision ulid={ulidOf(childWaiting.session)} nav={nav} onUnauthorized={onUnauthorized} />}
      {complete && <section class="high-outcome" data-testid="high-outcome"><span class="high-eyebrow">{failed ? "Task stopped" : "Result"}</span>{resultText ? <Markdown text={resultText} /> : <p class="muted">{failed ? "This task ended without a final answer. Open the events to inspect what happened." : "No final answer was recorded."}</p>}<div class="high-summary-facts"><span>{cost}</span><span>{tree?.agents.length ?? 1} {tree?.agents.length === 1 ? "agent" : "agents"}</span><span>{view.checkpoints.length} saved {view.checkpoints.length === 1 ? "version" : "versions"}</span></div></section>}
      {!complete && <section aria-labelledby="high-plan-title"><div class="high-section-head"><h2 id="high-plan-title">Plan</h2><span class="mono muted">{tasks.length ? `${completedTasks} of ${tasks.length} done` : "Waiting for the plan"}</span>{tasks.length > 0 && <progress value={completedTasks} max={tasks.length} aria-label="Completed plan steps" />}</div>{tasks.length ? <ol class="high-plan">{tasks.map((task) => <li key={task.id} data-testid="high-plan-step" data-status={task.status}><span class={`high-step-glyph ${task.status}`}>{task.status === "done" ? "✓" : task.status === "blocked" ? "○" : task.status === "in_progress" ? "◌" : "◯"}</span><div><strong>{task.title}</strong>{task.note && <p>{task.note}</p>}</div><span class="high-step-owner">{task.claimed_by ?? "Not started"}</span></li>)}</ol> : <div class="high-empty"><p>The helper has not published a plan yet.</p><button class="depth-link" onClick={() => nav(`/s/${ulid}`)}>Watch the live session ›</button></div>}</section>}
      {group.sessions.length > 1 && <section class="high-attempts" aria-labelledby="high-attempts-title"><div class="high-section-head"><h2 id="high-attempts-title">{group.sessions.length} attempts. Review each.</h2><span class="muted small">Choose an attempt to inspect its result and files.</span></div><div class="high-attempt-grid">{group.sessions.map((id, index) => {
        const attempt = sessions?.find((item) => ulidOf(item.session) === id);
        const members = sessions?.filter((item) => (item.tree?.root ?? item.session) === attempt?.session) ?? [];
        const total = members.reduce((sum, item) => sum + item.spend_nanousd, 0);
        return <button key={id} class="high-attempt-choice" data-testid="high-attempt-choice" aria-pressed={id === ulid} onClick={() => nav(`/high/s/${id}`)}><span class="high-eyebrow">Attempt {index + 1}</span><strong>{attempt?.title ?? "Loading attempt…"}</strong><span class="small muted">{attempt?.state === "idle" ? "Ready for review" : attempt ? attempt.state.replaceAll("_", " ") : "Loading status"}</span><span class="mono">{attempt?.source?.kind === "login" ? "Plan usage" : usd(total)}</span><span class="depth-link">{id === ulid ? "Viewing this attempt" : "Review attempt ›"}</span></button>;
      })}</div></section>}
      {complete && <section class="high-attempt-review" aria-labelledby="attempt-review-title"><div class="high-section-head"><h2 id="attempt-review-title">Review this attempt</h2><span class="mono muted">{works?.branch ? `Working copy branch ${works.branch}` : rootAgent?.name ?? "Current task"}</span></div><div class="high-attempt-card"><strong>{works?.state === "accepted" ? "Accepted into your project" : works?.state === "dropped" ? "Attempt dropped" : "Your project changes when you accept"}</strong><p>{works?.source ? works.source : "The task's work stays in its own workspace."}</p>{native ? <>{review.kind === "loading" && <p class="muted">Loading the workspace review…</p>}{review.kind === "unavailable" && <p class="muted">{review.reason}</p>}{works?.state === "unavailable" && <p class="muted">{works.reason ?? "This workspace is not available for local review."}</p>}{works?.state === "ready" && can("act") && (reviewReady ? <div class="high-attempt-actions"><button class="btn primary" data-testid="high-accept" disabled={readOnly || reviewAction !== null || !works.files.length} onClick={() => void reviewChanges("accept")}>{reviewAction === "accept" ? "Accepting…" : "Accept"}</button><button class="btn secondary" data-testid="high-drop" disabled={readOnly || reviewAction !== null} onClick={() => setConfirmDrop(!confirmDrop)}>Drop</button>{!works.files.length && <span class="muted small">No changes to accept.</span>}</div> : <div class="high-finish-review"><p class="muted small">Finish the session before accepting or dropping its files. You can ask for changes before you finish.</p><button class="btn secondary" data-testid="high-finish-review" disabled={readOnly || action.kind === "sending"} onClick={() => void stop()}>{action.kind === "sending" && action.action === "stop" ? "Finishing…" : "Finish session for review"}</button></div>)}{confirmDrop && <div class="high-drop-confirm" role="alertdialog" aria-label="Drop this attempt"><p>Discard this attempt's changes? Your original project is kept.</p><button class="btn danger" data-testid="high-drop-confirm" disabled={reviewAction !== null} onClick={() => void reviewChanges("drop")}>Discard attempt</button><button class="btn secondary" onClick={() => setConfirmDrop(false)}>Keep it</button></div>}</> : <p class="muted small">Open this task in the desktop app on its machine to review and accept its files.</p>}</div></section>}
      {complete && works && works.files.length > 0 && <section aria-labelledby="high-changes-title"><div class="high-section-head"><h2 id="high-changes-title">What changed</h2><span class="mono muted">{works.files.length} files</span></div><div class="high-diffs">{works.files.map((file, index) => <details key={file.path} open={index === 0}><summary><span>{file.path}</span><span class="mono"><span class="diff-added">+{file.added}</span> <span class="diff-removed">−{file.removed}</span></span></summary><pre>{file.diff || `${file.status} ${file.path}`}</pre></details>)}</div></section>}
      <section aria-labelledby="high-helpers-title"><div class="high-section-head"><h2 id="high-helpers-title">{complete ? "Who worked on this" : tree ? `${tree.agents.length} ${tree.agents.length === 1 ? "helper" : "helpers"} working` : "Helper activity"}</h2><span class="muted small">{complete ? "Recorded task participants" : "The lead keeps the plan"}</span></div><div class="high-helper-grid">{tree?.agents.map((agent) => <button key={agent.session} class="high-helper" data-testid="high-helper" onClick={() => nav(`/s/${ulidOf(agent.session)}`)}><div><span class={`high-step-glyph ${agent.pending_approvals && agent.state !== "done" ? "awaiting_approval" : agent.state}`}>{agent.state === "done" ? "✓" : agent.pending_approvals ? "◆" : "◌"}</span><strong>{agent.depth === 0 ? "Lead" : agent.name}</strong><span class="mono muted">{sessions?.find((item) => item.session === agent.session)?.source?.kind === "login" ? "Plan" : usd(agent.spent.nanousd)}</span></div><span>{agent.result?.text || (agent.pending_approvals ? "Waiting for your decision" : agent.state === "idle" ? "Ready for your next message" : agent.state.replaceAll("_", " "))}</span><span class="muted small">{nodes?.find((n) => n.node === sessions?.find((s) => s.session === agent.session)?.node)?.name ?? "Task machine"}</span></button>)}{!tree && <p class="muted small">Helper details appear when the task starts.</p>}</div></section>
      {action.kind === "error" && <p role="alert" class="form-error">{action.text}</p>}
    </div>
    {can("act") && summary?.conversation && !TERMINAL.has(view.state) && <form class="high-message" onSubmit={(event) => void send(event)}><textarea ref={input} aria-label="Tell the helpers something" placeholder={permitsMessage ? complete ? "Ask for changes or add a follow-up" : "Tell the helpers something" : "The helpers are working. Send when this turn finishes."} value={message} rows={1} disabled={!permitsMessage || action.kind === "sending"} onInput={(event) => setMessage(event.currentTarget.value)} onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void send(event); }} /><button class="btn secondary" data-testid="high-send" disabled={!permitsMessage || !message.trim() || action.kind === "sending"} type="submit">Send</button></form>}
    </section><aside class="high-task-aside">
      {project.kind === "available" && <section class="high-side-card" data-testid="project-workspace"><h2 class="high-eyebrow">Project and working copy</h2><p data-testid="project-branch">Project branch <strong class="mono">{project.context.project.source_branch ?? "Not recorded"}</strong><span class="muted small"> · at task start</span></p><p class="muted small session-project-path" data-testid="working-copy-branch">{document.title} working copy branch <span class="mono">{project.context.working_branch ?? "Unavailable"}</span></p><p class="muted small">Creating this separate copy did not move or commit your original work.</p></section>}
      <section class="high-side-card"><h2 class="high-eyebrow">{usesPlan ? "Plan usage" : complete ? "Total cost" : "Cost so far"}</h2><div class="high-cost"><strong>{cost}</strong>{summary && budget !== null && !usesPlan && <span>of your {usd(budget)} limit</span>}{summary && !usesPlan && tree !== null && budget === null && <span>Unlimited API spend</span>}</div>{summary && budget !== null && !usesPlan && <progress value={spend} max={budget} aria-label="Task budget used" />}<p class="muted small">{!summary ? "Loading usage…" : usesPlan ? "Your provider manages your plan’s usage limits. Token and time limits still apply." : budget !== null ? "The task stops when it reaches its budget cap." : tree === null ? "Task limits are loading…" : "No API spending cap. Token and time limits still apply."}</p>{usesPlan && spend > 0 && <p class="muted small">API helper spend: {usd(spend)}</p>}<span class="mono muted">{tokens(tree?.spent.tokens ?? view.spend.input_tokens + view.spend.output_tokens)} tokens{summary ? ` · started ${relTime(summary.created_at)}` : ""}</span></section>
      {complete && <section class="high-side-card"><h2 class="high-eyebrow">Checks</h2>{checks.length || validations.length ? <ul class="high-checks">{checks.map((check, index) => <li key={`${check.criterion}-${index}`} data-testid="high-check" data-ok={String(check.ok)}><span class={check.ok ? "diff-added" : "diff-removed"}>{check.ok ? "✓" : "×"}</span><div><strong>{check.criterion}</strong>{check.detail && <p>{check.detail}</p>}</div></li>)}{validations.map((block) => <li key={block.seq}><span>{block.validation.verdict === "accept" ? "✓" : "◇"}</span><div><strong>{block.validation.validator}</strong><p>{block.validation.verdict.replaceAll("_", " ")}</p>{block.validation.checks.map((check) => <p key={check.name}>{check.ok ? "✓" : "×"} {check.name}{check.detail ? ` · ${check.detail}` : ""}</p>)}</div></li>)}</ul> : <p class="muted small">No structured check results were recorded. Read the final answer for the helper's verification report.</p>}</section>}
      <Versions view={view} />
      <section class="high-side-card"><h2 class="high-eyebrow">Another approach</h2><p class="muted small">Start a separate attempt with the same task and settings. Its work stays in a new workspace.</p>{can("act") && <button class="btn secondary" data-testid="high-another-attempt" disabled={readOnly || action.kind === "sending" || !summary || prompt?.kind !== "prompt" || !view.checkpoints.length} onClick={() => void another()}>{action.kind === "sending" && action.action === "attempt" ? "Starting…" : "Try another way"}</button>}</section>
      <p class="high-workspace-note">{project.kind === "available" ? `Works on a copy of ${project.context.project.source}.` : works?.source ? `Works on a copy of ${works.source}.` : "Work stays in this task's workspace."} Review changes before accepting them into your project.</p>
    </aside></div>
    <footer class="high-footer"><span><span class="dot on" />{nodes?.find((n) => n.node === summary?.node)?.name ?? "Task machine"}</span><span>{cost}{complete ? " total" : " so far"}</span><span>{state.conn === "live" ? "Connected" : typeof state.conn === "string" ? state.conn : "Disconnected"}</span><span>#{view.last_seq}</span></footer>
  </main>;
}
