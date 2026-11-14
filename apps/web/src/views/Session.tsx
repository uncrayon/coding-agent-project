import { pendingApprovals, TERMINAL, type ApprovalState, type Block, type JsonValue, type Party, type SessionId, type SessionView, type SwarmNotice, type ToolCallState } from "@alethio/protocol";
import type { ConversationInfo, SessionSummary, TreeView } from "@alethio/protocol";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, requestId, ulidOf, type Failure } from "../api.ts";
import { sessionTitle, tokens } from "../format.ts";
import { failureWords, label, sourceKey, type SourceKey } from "../logins.ts";
import { ManageLink } from "./ManageLink.tsx";
import type { Navigate } from "../main.tsx";
import { usd } from "../spend.ts";
import { type Ended, type RawRow } from "../store.ts";
import { StatePill } from "./SessionList.tsx";
import { usePoll, useReplication } from "../poll.ts";
import { Clip } from "./Clip.tsx";
import { allows, approveElsewhere, useAccess, useCan } from "../scope.ts";
import { hasStreamedAnswer, useSessionStream } from "../session-stream.ts";
import { Markdown } from "./Markdown.tsx";
import { useConversationFollow, usePresentedAnswer } from "../conversation-motion.ts";
import { SessionBudget } from "../TaskBudget.tsx";
import { useSessionProjectContext, type ProjectContextState } from "../projects.ts";
import { toolPresentation } from "../tool-presentation.ts";
import { capDollars } from "../task-budget.ts";

type Obj = { [k: string]: JsonValue };
const isObj = (v: JsonValue | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
/** What a phone needs to judge a tool call: the path and the text for writes, the command for shells. The card cuts it with Show all. */
export function inputSummary(input: JsonValue | undefined): { path?: string; body?: string } {
  if (input === undefined || input === null) return {};
  if (!isObj(input)) return { body: JSON.stringify(input) };
  if (typeof input.$truncated === "number") return { body: `(${input.$truncated} bytes, truncated)` };
  const path = typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : undefined;
  const text = [input.content, input.new_string, input.command, input.cmd].find((v): v is string => typeof v === "string");
  const body = text ?? (path ? undefined : JSON.stringify(input, null, 1));
  return { ...(path ? { path } : {}), ...(body ? { body } : {}) };
}

function ToolCard({ tool }: { tool: ToolCallState }) {
  const { path, body } = inputSummary(tool.raw_input);
  const presentation = toolPresentation(tool);
  return (
    <details class="card tool-card" data-testid="tool-card" data-tool-call-id={tool.tool_call_id}>
      <summary class="card-head">
        <span class="card-title">{presentation.title}</span>
        {tool.kind && <span class="tag">{tool.kind}</span>}
        <span class="tag" data-status={tool.status ?? "pending"}>
          {(tool.status ?? "pending").replace("_", " ")}
        </span>
      </summary>
      {presentation.purpose && <p class="tool-purpose">{presentation.purpose}</p>}
      {presentation.inputDescription && <p class="muted small">{presentation.inputDescription}</p>}
      {path && <span class="mono muted">{path}</span>}
      {body && !presentation.inputDescription && <Clip text={body} />}
      {presentation.purpose && <span class="mono muted">{tool.title}</span>}
      {tool.content !== undefined && <Clip text={typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content, null, 2)} />}
    </details>
  );
}

const FAILURE_TEXT: Partial<Record<Failure["error"], string>> = {
  session_ended: "The session has ended.",
  unknown_request: "The node no longer waits for this.",
  network: "Can't reach the control plane. Try again.",
};

export function ApprovalCard({ ulid, a, tool, machine }: { ulid: string; a: ApprovalState; tool: ToolCallState | undefined; machine?: string }) {
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { path, body } = inputSummary(tool?.raw_input);
  const presentation = toolPresentation(tool);
  const pending = a.decision === null && a.closed === null;
  const raw = isObj(a.request.raw) ? a.request.raw : {};
  const toolInput = tool?.raw_input;
  const input = isObj(toolInput) ? toolInput : {};
  const cwd = typeof input.cwd === "string" ? input.cwd : typeof raw.cwd === "string" ? raw.cwd : null;
  const reason = typeof raw.reason === "string" ? raw.reason : typeof raw.description === "string" ? raw.description : null;

  const decide = async (optionId: string) => {
    if (sending) return;
    setSending(optionId);
    setError(null);
    const r = await api.decide(ulid, a.request.request_id, optionId);
    if (!r.ok && r.failure.error !== "already_decided") {
      setError(FAILURE_TEXT[r.failure.error] ?? `Could not send (${r.failure.error}).`);
      setSending(null);
    }
  };

  const { readOnly } = useReplication();
  const access = useAccess();
  const chosen = a.decision && a.request.options.find((o) => o.option_id === a.decision?.option_id);
  return (
    <div class="card approval" data-testid="approval-card" data-request-id={a.request.request_id} data-pending={String(pending)}>
      <div class="card-head">
        <span class="card-title">{tool?.kind === "execute" ? "Run a shell command?" : presentation.title}</span>
        {tool?.kind && <span class="tag">{tool.kind}</span>}
        <span class="approval-seq mono">#{a.seq}</span>
      </div>
      {presentation.purpose && <p class="tool-purpose">{presentation.purpose}</p>}
      {presentation.inputDescription && <p class="muted small">{presentation.inputDescription}</p>}
      {reason && <p class="approval-reason">{reason}</p>}
      {path && <span class="mono muted">{path}</span>}
      {body && !presentation.inputDescription && <div class="approval-command"><pre><code>{body}</code></pre></div>}
      {(cwd || machine) && <dl class="approval-context">{cwd && <><dt>Directory</dt><dd>{cwd}</dd></>}{machine && <><dt>Machine</dt><dd>{machine}</dd></>}</dl>}
      {pending && !allows(access, "approve") ? (
        <p class="muted small" data-testid="approve-on-phone" data-reason={approveElsewhere(access)}>
          {approveElsewhere(access) === "view" ? "View only: approve on your phone" : "Approve on your phone: approvals are phone-only"}
        </p>
      ) : pending ? (
        <div class="approval-actions">
          {a.request.options.map((o) => (
            <button
              key={o.option_id}
              class={`btn ${o.kind.startsWith("allow") ? "primary" : "secondary"}`}
              data-testid="approval-option"
              data-option-kind={o.kind}
              data-option-id={o.option_id}
              disabled={sending !== null || readOnly}
              onClick={() => decide(o.option_id)}
            >
              {sending === o.option_id ? "Sending" : o.name}
            </button>
          ))}
        </div>
      ) : (
        <span class="outcome">{a.closed ? "Closed: the session ended" : `Answered: ${chosen?.name ?? a.decision?.option_id}`}</span>
      )}
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function partyLabel(p: Party): string {
  switch (p.kind) {
    case "agent":
      return `agent ${p.name}`;
    case "swarm":
      return "swarm supervisor";
    case "validator":
      return `${p.validator} validator`;
    case "a2a_client":
      return `A2A client (${p.endpoint})`;
    case "a2a_agent":
      return `A2A agent ${p.agent}`;
    case "user":
      return "you";
  }
}

const ORIGIN_LABEL: Record<string, string> = { brief: "Brief from the parent agent", send_back: "Sent back by the response validator", wake: "Coordination digest", a2a: "Inbound A2A message" };

function messageText(message: JsonValue): string {
  const parts = isObj(message) && Array.isArray(message.parts) ? message.parts : [];
  return parts.flatMap((part) => {
    if (!isObj(part)) return [];
    if (part.kind === "text" && typeof part.text === "string") return [part.text];
    if (part.kind === "file_ref" && typeof part.path === "string") return [`[file ${part.path}]`];
    return [];
  }).join("\n") || "Structured details are available in Events.";
}

function swarmText(n: SwarmNotice, session: SessionView["session"]): string {
  switch (n.kind) {
    case "limit":
      if (n.limit === "nanousd" && n.action === "killed") return `API spending cap stopped ${n.scope === session ? "this task" : "a helper"}. ${usd(n.spent)} used of $${capDollars(n.cap)}. The remaining budget could not cover another request.`;
      if (n.limit === "nanousd" && n.action === "refused") return `API spending request refused. ${usd(n.spent)} used of $${capDollars(n.cap)}. Check the remaining allowance and the helper limit.`;
      if (n.limit === "wall_ms" && n.action === "killed") return `Time limit stopped ${n.scope === session ? "this task" : "a helper"}. The allowed time was ${n.cap >= 60_000 ? `${Math.round(n.cap / 60_000)} minutes` : `${Math.round(n.cap / 1000)} seconds`}.`;
      if (n.limit === "tokens" && n.action === "killed") return `Token limit stopped ${n.scope === session ? "this task" : "a helper"}. ${tokens(n.spent)} used of ${tokens(n.cap)} tokens.`;
      return `${n.limit} limit ${n.action}: ${n.spent} of ${n.cap}`;
    case "deadlock":
      return `deadlock: ${n.cycle.join(" → ")} were waiting on each other`;
    case "stuck":
      return `${n.agent} made no progress for ${Math.round(n.idle_ms / 1000)} s${n.pinged ? `; pinged ${n.pinged}` : ""}`;
    case "killed":
      return n.reason === "limit" ? "Stopped because a session limit was reached." : `Stopped by ${partyLabel(n.by as unknown as Party)}: ${n.subtree.length} session(s), ${n.reason}`;
  }
}

function Answer({ text, revealOnMount }: { text: string; revealOnMount: boolean }) {
  const shown = usePresentedAnswer(text, revealOnMount);
  return <div class="answer"><Markdown text={shown} /></div>;
}

function BlockView({ b, v, ulid, warnings, nav, names, historyEnd, streamed = false }: { b: Block; v: SessionView; ulid: string; warnings: Record<number, string>; nav: Navigate; names: Map<string, string>; historyEnd: number; streamed?: boolean }) {
  switch (b.kind) {
    case "prompt":
      return b.origin.kind === "human" ? (
        <div class="bubble" data-testid="block-prompt" data-origin="human">
          <Markdown text={b.text} />
        </div>
      ) : (
        <details class="card note" data-testid="block-prompt" data-origin={b.origin.kind}>
          <summary class="card-head">
            <span class="card-title">{ORIGIN_LABEL[b.origin.kind] ?? b.origin.kind}</span>
            <span class="tag">not from you</span>
          </summary>
          <Clip text={b.text} />
        </details>
      );
    case "spawn":
      return (
        <a
          class="card"
          data-testid="block-spawn"
          data-child={b.spawn.child}
          href={`/s/${ulidOf(b.spawn.child)}`}
          onClick={(e) => {
            e.preventDefault();
            nav(`/s/${ulidOf(b.spawn.child)}`);
          }}
        >
          <div class="card-head">
            <span class="card-title">Spawned {b.spawn.name}</span>
            <span class="tag">{b.spawn.workspace}</span>
          </div>
          <span class="mono muted">
            {b.spawn.harness} · {b.spawn.model}
            {b.spawn.budget.nanousd !== null ? ` · budget ${usd(b.spawn.budget.nanousd)}` : ""}
          </span>
        </a>
      );
    case "result":
      if (streamed && b.result.checks.length === 0) return null;
      return (
        <div class="turn-result" data-testid="block-result" data-turn={b.result.turn}>
          <div class="card-head">
            <span class="card-title">{streamed ? "Checks" : "Answer"}</span>
            <span class="tag">{b.result.stop_reason}</span>
          </div>
          {!streamed && <Markdown text={b.result.text || "No answer was returned."} />}
          {b.result.checks.map((c) => (
            <span key={c.criterion} class={`check ${c.ok ? "ok" : "bad"}`}>
              {c.ok ? "✓" : "✗"} {c.criterion}
              {c.detail ? `: ${c.detail}` : ""}
            </span>
          ))}
        </div>
      );
    case "agent_message": {
      const m = b.message;
      const from = m.from as unknown as Party;
      const kind = (m.message as unknown as { metadata?: { kind?: string } }).metadata?.kind ?? "";
      return (
        <div class={`card msg ${m.direction}`} data-testid="block-agent-message" data-direction={m.direction} data-from={from.kind === "agent" ? from.name : from.kind} data-kind={kind} data-label={m.label ?? ""}>
          <div class="card-head">
            <span class="card-title">{m.direction === "out" ? `To ${m.to}` : `From ${partyLabel(from)}`}</span>
            <span class="tag">{kind}</span>
            {m.label && <span class="tag warn">flagged</span>}
          </div>
          <Clip text={messageText(m.message)} />
        </div>
      );
    }
    case "ping": {
      const from = b.ping.from as unknown as Party;
      return (
        <div class="card note" data-testid="block-ping" data-from-kind={from.kind} data-reason={b.ping.reason}>
          <div class="card-head">
            <span class="card-title">Ping from {partyLabel(from)}</span>
            <span class="tag">{b.ping.reason}</span>
          </div>
          <span>{b.ping.note}</span>
        </div>
      );
    }
    case "validation": {
      const x = b.validation;
      return (
        <div class={`card validation ${x.verdict}`} data-testid="block-validation" data-validator={x.validator} data-verdict={x.verdict} data-round={x.round ?? ""}>
          <div class="card-head">
            <span class="card-title">{x.validator === "response" ? "Response validator" : "Communication validator"}</span>
            <span class="tag verdict-tag">{x.verdict === "accept_unchecked" ? "accepted, nothing checked" : x.verdict.replace("_", " ")}</span>
            {x.round !== null && <span class="tag">round {x.round}</span>}
          </div>
          {x.checks
            .filter((c) => x.validator === "response" || !c.ok)
            .map((c) => (
              <span key={c.name} class={`check ${c.ok ? "ok" : "bad"}`}>
                {c.ok ? "✓" : "✗"} {c.name}
                {c.detail ? `: ${c.detail}` : ""}
              </span>
            ))}
        </div>
      );
    }
    case "board":
      return (
        <p class="event-line mono" data-testid="block-board" data-op={b.op.op} data-ok={String(b.op.ok)}>
          board {b.op.op} {b.op.key}: {b.op.ok ? `ok, v${b.op.version}` : `refused${b.op.refusal ? `, ${b.op.refusal}` : ""}`}
        </p>
      );
    case "swarm": {
      const notice = b.notice;
      if (notice.kind === "killed" && notice.reason === "limit" && v.blocks.some((earlier) => earlier.kind === "swarm" && earlier.seq < b.seq && earlier.notice.kind === "limit" && (notice.subtree.includes(earlier.notice.scope) || earlier.notice.scope === v.session && earlier.notice.action === "refused"))) return null;
      return (
        <p class="event-line swarm" data-testid="block-swarm" data-kind={b.notice.kind}>
          {swarmText(b.notice, v.session)}
        </p>
      );
    }
    case "close_request":
      return (
        <p class="event-line" data-testid="block-close" data-reason={b.close.reason}>
          Close requested: {b.close.reason} (by {partyLabel(b.close.by as unknown as Party)})
        </p>
      );
    case "message":
      return b.channel === "answer" ? (
        <Answer text={b.text} revealOnMount={b.seqs[0] > historyEnd} />
      ) : (
        <details class="thought">
          <summary>Thought</summary>
          <Clip text={b.text} />
        </details>
      );
    case "tool": {
      const tool = v.tool_calls[b.tool_call_id];
      return tool ? <ToolCard tool={tool} /> : null;
    }
    case "approval": {
      const a = v.approvals[b.request_id];
      return a ? <ApprovalCard ulid={ulid} a={a} tool={v.tool_calls[a.request.tool_call_id]} /> : null;
    }
    case "checkpoint": {
      const c = v.checkpoints.find((x) => x.commit === b.commit);
      return (
        <div class="card" data-testid="checkpoint-card">
          <div class="card-head">
            <span class="card-title">Checkpoint</span>
            <span class="tag">{b.commit.slice(0, 7)}</span>
          </div>
          {c && (
            <span class="mono muted">
              {c.branch} · {c.files_changed} {c.files_changed === 1 ? "file" : "files"} changed
            </span>
          )}
        </div>
      );
    }
    case "placement":
      return (
        <div class="card note" data-testid="block-placement" data-node={b.node} data-reason={b.reason}>
          <span class="small">
            {b.reason === "moved_offline" ? `Moved to ${names.get(b.node) ?? b.node} while ${names.get(b.previous ?? "") ?? b.previous} was offline` : `Runs on ${names.get(b.node) ?? b.node}`} ({b.reason.replace("_", " ")})
          </span>
          {b.candidates
            .filter((c) => !c.eligible)
            .map((c) => (
              <span key={c.node} class="muted small" data-testid="placement-candidate" data-node={c.node} data-why={c.why ?? ""}>
                {c.name}: {(c.why ?? "").replace("_", " ")}
              </span>
            ))}
        </div>
      );
    case "epoch":
      return (
        <p class="event-line" data-testid="block-epoch" data-epoch={b.epoch} data-mode={b.mode} data-primary={b.primary}>
          {b.mode === "force" ? "Force-promoted" : "Handed off"} to {b.primary}, epoch {b.epoch}
        </p>
      );
    case "error": {
      const where = warnings[b.seq];
      return where ? (
        <p class="warning-block" data-testid="warning-block" data-where={where}>
          {b.message}
        </p>
      ) : (
        <p class="error-block" data-testid="error-block">
          {b.message}
        </p>
      );
    }
  }
}

function RawEvents({ rows, open }: { rows: RawRow[]; open: boolean }) {
  return (
    <ol class="raw-list" hidden={!open}>
      {rows.map((r) => (
        <li key={r.seq} class="raw-row" data-testid="raw-event" data-seq={r.seq} data-eid={r.eid} data-type={r.type} data-unknown={String(r.unknown)}>
          <span>{r.seq}</span>
          <span class="type">{r.type}</span>
          <span class="actor">{r.actor}</span>
        </li>
      ))}
    </ol>
  );
}

function sendErrorText(e: Failure): string {
  switch (e.error) {
    case "busy":
      return e.why === "descendants" ? "Agents this session started are still running. Send when they finish." : "The agent is still on the last message. Send when it is done.";
    case "turn_limit":
      return `This conversation reached its limit of ${e.max_turns} turns.`;
    case "too_large":
      return "The message is longer than 32 KB.";
    case "not_conversation":
      return "This session does not take follow-up messages.";
    case "session_ended":
      return "The session has ended.";
    case "network":
      return "Can't reach the control plane. Try again.";
    default:
      return `Could not send (${e.error}).`;
  }
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** "Turn 3 of 32, ends at 14:20", or which limit ended it. */
function Limits({ c, ended }: { c: ConversationInfo; ended: boolean }) {
  const limit = !ended ? null : c.turn >= c.max_turns ? "turn" : Date.now() >= Date.parse(c.ends_at) ? "time" : null;
  return (
    <p class="muted small limits" data-testid="conversation-limits" data-turn={c.turn} data-max-turns={c.max_turns} data-ends-at={c.ends_at} data-limit={limit ?? ""}>
      {limit === "turn"
        ? `Ended at its limit of ${c.max_turns} turns.`
        : limit === "time"
          ? `Ended at its time limit, ${clock(c.ends_at)}.`
          : ended
            ? `Ended after ${c.turn} of ${c.max_turns} turns.`
            : `Turn ${c.turn} of ${c.max_turns}, ends at ${clock(c.ends_at)}. Stop ends the session.`}
    </p>
  );
}

/**
 * The follow-up message box of a conversation (M5.1 §1.3). It takes text only while the root is
 * idle with no live descendants and turns are left; the control plane checks the same and answers
 * busy, turn_limit, too_large or not_conversation, shown inline.
 */
function Composer({ ulid, c, idle, descendants, readOnly }: { ulid: string; c: ConversationInfo; idle: boolean; descendants: number; readOnly: boolean }) {
  const [text, setText] = useState("");
  const [id, setId] = useState(requestId);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<{ code: Failure["error"]; text: string } | null>(null);
  const open = idle && descendants === 0 && c.turn < c.max_turns && !readOnly;
  const hint = readOnly ? null : c.turn >= c.max_turns ? "No turns left." : descendants > 0 ? `Waiting for ${descendants} agent${descendants === 1 ? "" : "s"} to finish.` : !idle ? "The agent is working." : null;
  const send = async (e: Event) => {
    e.preventDefault();
    if (!open || sending || !text.trim()) return;
    setSending(true);
    setError(null);
    const r = await api.message(ulid, id, text);
    setSending(false);
    if (r.ok) {
      setText("");
      setId(requestId());
      return;
    }
    setError({ code: r.failure.error, text: sendErrorText(r.failure) });
    // A lost reply keeps the id, so sending again cannot store the message twice.
    if (r.failure.error !== "network") setId(requestId());
  };
  return (
    <form class="composer" data-testid="composer" onSubmit={send}>
      <textarea
        data-testid="follow-up"
        aria-label="Follow-up message"
        placeholder={open ? "Reply to the agent" : (hint ?? "")}
        rows={2}
        value={text}
        disabled={!open}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send(e);
        }}
      />
      <button class="btn primary" data-testid="follow-up-send" type="submit" disabled={!open || sending || !text.trim()}>
        {sending ? "Sending" : "Send"}
      </button>
      {error && (
        <p class="form-error" role="alert" data-testid="follow-up-error" data-error={error.code}>
          {error.text}
        </p>
      )}
    </form>
  );
}

/** The session's source in the header: provider keys, or the plan with its manage link. */
function Source({ source }: { source: SourceKey }) {
  return source === "gateway" ? (
    <span class="tag" data-testid="session-source" data-source="gateway">
      Provider keys
    </span>
  ) : (
    <>
      <span class="tag" data-testid="session-source" data-source={source}>
        {label(source, "picker_note")}
      </span>
      <ManageLink provider={source} />
    </>
  );
}

const ENDED: Record<Exclude<Ended, "unauthorized">, string> = {
  not_found: "Session not found",
  forbidden: "Not allowed",
  unreachable: "Can't reach the control plane",
};

export function SessionDetails({ ulid, view, summary, sessions, names, nav, project }: { ulid: string; view: SessionView; summary: SessionSummary | null; sessions: SessionSummary[] | null; names: Map<string, string>; nav: Navigate; project: ProjectContextState }) {
  const root = ulidOf(summary?.tree?.root ?? view.session);
  const { value: tree } = usePoll<TreeView>(() => api.tree(root), [root]);
  const checkpoint = view.checkpoints.at(-1);
  const branch = checkpoint?.branch;
  const repo = checkpoint?.repo;
  const repoName = !repo ? null : repo.provider === "remote" ? repo.repo : repo.provider === "dolt" ? repo.db : "name" in repo ? repo.name : "Session workspace";
  const agentNode = (id: string) => names.get(sessions?.find((s) => s.session === id)?.node ?? "") ?? "machine";
  return (
    <aside class="session-inspector" aria-label="Session details" data-testid="session-inspector">
      <section class="inspector-agents">
        <div class="inspector-label"><h2>AGENTS</h2><span class="mono muted">{tree?.agents.length ?? (summary ? 1 : "—")}{tree ? ` · depth ${Math.max(0, ...tree.agents.map((a) => a.depth))}` : ""}</span></div>
        {tree?.agents.length ? tree.agents.map((agent) => (
          <a key={agent.session} class={`inspector-agent ${agent.session === view.session ? "selected" : ""}`} style={{ paddingLeft: `${10 + agent.depth * 14}px` }} href={`/s/${ulidOf(agent.session)}`} data-testid="inspector-agent" onClick={(e) => { e.preventDefault(); nav(`/s/${ulidOf(agent.session)}`); }}>
            <div><span class={`agent-status state-${agent.state}`} aria-label={agent.state}>●</span><strong>{agent.name}</strong><span class="mono muted">{sessions?.find((item) => item.session === agent.session)?.source?.kind === "login" ? "Plan" : usd(agent.spent.nanousd)}</span></div>
            <span class="agent-harness mono">{agent.harness} · {agent.model}</span>
            <span class="muted small">{agentNode(agent.session)}{agent.pending_approvals ? ` · ${agent.pending_approvals} approval${agent.pending_approvals === 1 ? "" : "s"}` : ""}</span>
          </a>
        )) : summary ? <div class="inspector-agent"><strong>{summary.tree?.name ?? "Agent"}</strong><span class="agent-harness mono">{summary.harness} · {summary.model}</span></div> : <p class="muted small">Loading agent details…</p>}
        {tree && <a class="depth-link" href={`/trees/${root}`} onClick={(e) => { e.preventDefault(); nav(`/trees/${root}`); }}>Open task tree ›</a>}
      </section>
      <SessionBudget view={view} tree={tree} source={summary === null ? null : sourceKey(summary.source)} />
      <section class="inspector-card" data-testid="session-workspace">
        <h2>WORKSPACE</h2>
        <span class="mono">{project.kind === "available" ? project.context.project.label : repoName ?? "Session working copy"}</span>
        {project.kind === "available" && <><span class="session-project-path">{project.context.project.source}</span><span class="small" data-testid="project-branch">Project branch <strong class="mono">{project.context.project.source_branch ?? "Not recorded"}</strong><span class="muted"> · at task start</span></span><span class="muted small">Alethio uses a separate working copy. Creating it did not move or commit your original work. Your original files change only after Accept.</span><span class="muted small" data-testid="working-copy-branch">Alethio working copy branch <span class="mono">{project.context.working_branch ?? "Unavailable"}</span></span></>}
        {branch ? <>{project.kind !== "available" && <span class="muted small">Working copy branch <span class="mono">{branch}</span></span>}<span class="mono muted">{checkpoint.files_changed} {checkpoint.files_changed === 1 ? "file" : "files"} changed in this copy · {checkpoint.commit.slice(0, 8)}</span></> : <span class="muted small">Changes to this copy appear when the agent saves a checkpoint.</span>}
        <a class="depth-link" href={`/s/${ulid}/events`} onClick={(e) => { e.preventDefault(); nav(`/s/${ulid}/events`); }}>Workspace events ›</a>
      </section>
    </aside>
  );
}

export function SessionScreen({ ulid, nav, onUnauthorized }: { ulid: string; nav: Navigate; onUnauthorized: () => void }) {
  const { state: s, session, ended, retry } = useSessionStream(ulid, onUnauthorized);
  const project = useSessionProjectContext(ulid, s.view.state);
  const { value: sessions } = usePoll<SessionSummary[]>(() => api.sessions(), [ulid]);
  const summary = sessions?.find((x) => x.session === session) ?? null;
  const descendants = sessions?.filter((x) => x.tree?.root === session && x.session !== session && !TERMINAL.has(x.state)).length ?? 0;
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const { readOnly } = useReplication();
  const can = useCan();
  const [rawOpen, setRawOpen] = useState(false);
  const [stopId, setStopId] = useState<string | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const { scroll, timeline, following, jump } = useConversationFollow(ulid, s.view.last_seq);
  const history = useRef<{ ulid: string; end: number | null }>({ ulid, end: null });
  if (history.current.ulid !== ulid) history.current = { ulid, end: null };
  if (history.current.end === null && s.view.last_seq > 0) history.current.end = s.view.last_seq;
  useEffect(() => {
    let live = true;
    void api.nodes().then((r) => live && r.ok && setNames(new Map(r.value.map((n) => [n.node, n.name]))));
    return () => { live = false; };
  }, [ulid]);

  const v = s.view;
  const pending = pendingApprovals(v);
  const live = !TERMINAL.has(v.state);
  const source = sourceKey(summary?.source);
  const plan = source === "gateway" ? null : source;
  const machine = names.get((v.node ?? summary?.node) ?? "") ?? "this computer";
  const eventsPath = `/s/${ulid}/events`;
  const stop = async () => {
    const id = stopId ?? requestId();
    setStopId(id);
    setStopError(null);
    const r = await api.cancel(ulid, id);
    if (!r.ok && r.failure.error !== "session_ended") {
      setStopId(null);
      setStopError(r.failure.error === "network" ? "Could not reach the control plane. Try again." : `Could not end the session (${r.failure.error}).`);
    }
  };
  return (
    <main class="session designed-session" data-testid="session" data-session-ulid={ulid} data-conn={ended ? "ended" : s.conn} data-reconnects={s.reconnects} data-last-seq={v.last_seq}>
      <header class="topbar session-head" data-testid="session-head">
        <button class="btn ghost session-back" aria-label="Back to sessions" onClick={() => nav("/")}>‹</button>
        <h1 class="session-title">{sessionTitle(v, summary)}</h1>
        <StatePill state={v.killing && live ? "killing" : v.state} />
        {pending.length > 0 && <a class="approval-count" data-testid="review-approval" href={`/s/${ulid}/approval/${encodeURIComponent(pending[0]?.request.request_id ?? "")}`} onClick={(e) => { e.preventDefault(); nav(`/s/${ulid}/approval/${encodeURIComponent(pending[0]?.request.request_id ?? "")}`); }}>{pending.length} approval{pending.length === 1 ? "" : "s"} waiting</a>}
        <div class="session-header-actions">
          <a class="depth-link" data-testid="session-events" href={eventsPath} onClick={(e) => { e.preventDefault(); nav(eventsPath); }}>Events ›</a>
          {live && v.last_seq > 0 && can("act") && <button class="btn secondary" data-testid="stop" disabled={stopId !== null || v.cancel_requested || readOnly} onClick={stop}>{summary?.conversation ? v.cancel_requested || stopId ? "Ending" : "End session" : v.cancel_requested || stopId ? "Stopping" : "Stop"}</button>}
        </div>
        <div class="session-sub">
          {(v.node ?? summary?.node) && <span class="tag mono" data-testid="session-node" data-node={v.node ?? summary?.node}>{machine}</span>}
          {summary?.tree && <a class="tag" data-testid="open-tree" href={`/trees/${ulidOf(summary.tree.root)}`} onClick={(e) => { e.preventDefault(); nav(`/trees/${ulidOf(summary.tree?.root ?? session)}`); }}>{summary.tree.name} · tree</a>}
          {summary && <span class="mono muted run-spec" data-testid="run-spec">{summary.harness} · {v.usage?.served_model ?? summary.model} · {summary.effort ?? "default"}</span>}
          {summary && <Source source={source} />}
        </div>
        {project.kind === "available" && <p class="session-project-context" data-testid="session-project"><strong>{project.context.project.label}</strong><span>{project.context.project.source}</span><span>Project branch <strong class="mono">{project.context.project.source_branch ?? "Not recorded"}</strong> · at task start</span></p>}
        {plan && <p class="plan-line muted small" data-testid="plan-line">{label(plan, "spend")} <span data-testid="session-plan-calls" data-calls={v.spend.calls}>{v.spend.calls} plan {v.spend.calls === 1 ? "call" : "calls"}</span></p>}
      </header>
      {ended && ended !== "unauthorized" && <div class="stream-ended" data-testid="stream-ended" data-reason={ended} role="alert"><span>{ENDED[ended]}</span>{ended === "unreachable" && <button class="btn secondary" data-testid="stream-retry" onClick={retry}>Retry</button>}</div>}
      {s.conn === "reconnecting" && <div class="reconnecting" data-testid="reconnecting" role="status">Reconnecting</div>}
      {s.error && <p class="stream-error" role="alert">{s.error}</p>}
      {stopError && <p class="stream-error" role="alert">{stopError}</p>}
      <div class="session-layout">
        <section class="conversation-column" aria-label="Conversation">
          <div class="session-scroll" ref={scroll} data-following={String(following)}>
            <section class="timeline" ref={timeline} aria-live="polite">
              {v.last_seq === 0 && <p class="muted">Connecting to this session…</p>}
              {v.blocks.map((b, i) => <div class={`timeline-block timeline-${b.kind}`} key={`${b.kind}-${"seq" in b ? b.seq : "first_seq" in b ? b.first_seq : b.seqs[0]}`}>
                {b.kind === "message" && b.channel === "answer" && <div class="message-heading">{summary ? <><strong>{summary.tree?.name ?? "Agent"}</strong><span class="harness-plate">{summary.harness === "claude-code" ? "CC" : summary.harness === "codex" ? "CX" : summary.harness === "pi" ? "PI" : "DS"}</span><span>{summary.harness}</span><span class="mono muted">{v.usage?.served_model ?? summary.model}</span></> : <span class="muted">Loading agent details…</span>}</div>}
                <BlockView b={b} v={v} ulid={ulid} warnings={s.warnings} nav={nav} names={names} historyEnd={history.current.end ?? 0} streamed={b.kind === "result" && hasStreamedAnswer(v.blocks, i)} />
                {b.kind === "prompt" && b.origin.kind === "human" && <div class="prompt-caption mono">you · #{b.seq}</div>}
              </div>)}
            </section>
            {s.logins.map((n) => { const w = failureWords(plan ?? "openai", n, machine); return <p key={n.seq} class="login-failure" role="alert" data-testid="login-failure" data-code={w.code} data-seq={n.seq}>{w.manage && <ManageLink provider={plan ?? "openai"} />} {w.text}{w.requestId && <small class="request-id mono" data-testid="login-request-id"> Request {w.requestId}</small>}</p>; })}
            <section class="raw session-raw-compat">
              <button class="btn ghost" data-testid="raw-toggle" aria-expanded={rawOpen} onClick={() => setRawOpen(!rawOpen)}>Raw events ({s.raw.length})</button>
              <RawEvents rows={s.raw} open={rawOpen} />
            </section>
          </div>
          <div class="conversation-bottom">
            {!following && v.last_seq > 0 && <button class="btn secondary jump-latest" data-testid="session-jump-latest" onClick={jump}>Jump to latest ↓</button>}
            {summary?.conversation && <Limits c={summary.conversation} ended={!live} />}
            {summary?.conversation && live && can("act") && <Composer ulid={ulid} c={summary.conversation} idle={v.state === "idle"} descendants={descendants} readOnly={readOnly} />}
          </div>
        </section>
        <SessionDetails ulid={ulid} view={v} summary={summary} sessions={sessions} names={names} nav={nav} project={project} />
      </div>
      <footer class="session-statusbar">
        <span><span class="online-dot" />{summary ? `${summary.tree?.name ?? "Agent"} on ${machine}` : "Loading agent details…"}</span>
        {(v.usage || v.spend.calls > 0) && <span class="usage" data-testid="usage">{v.usage && `${tokens(v.usage.used)} / ${tokens(v.usage.size)} tokens`}{summary && v.usage && v.spend.calls > 0 && !plan && " · "}{summary && v.spend.calls > 0 && !plan && <span data-testid="spend" data-nanousd={v.spend.nanousd} title={`${v.spend.priced_calls} of ${v.spend.calls} calls priced`}>{usd(v.spend.nanousd)} gateway</span>}</span>}
        <span class="session-event-count">#{v.last_seq} · {ended ? "disconnected" : s.conn === "live" ? "live" : "connecting"}</span>
      </footer>
    </main>
  );
}
