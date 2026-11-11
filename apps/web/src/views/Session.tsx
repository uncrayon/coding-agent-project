import { pendingApprovals, TERMINAL, type ApprovalState, type Block, type JsonValue, type Party, type SessionId, type SessionView, type SwarmNotice, type ToolCallState } from "@alethio/protocol";
import type { ConversationInfo, SessionSummary } from "@alethio/protocol";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, requestId, ulidOf, type Failure } from "../api.ts";
import { tokens } from "../format.ts";
import { failureWords, label, sourceKey, type SourceKey } from "../logins.ts";
import { ManageLink } from "./ManageLink.tsx";
import type { Navigate } from "../main.tsx";
import { usd } from "../spend.ts";
import { endedReason, initialStream, openStream, streamUrl, type Ended, type RawRow, type Stream, type StreamState } from "../store.ts";
import { StatePill } from "./SessionList.tsx";
import { usePoll, useReplication } from "../poll.ts";
import { Clip } from "./Clip.tsx";
import { allows, approveElsewhere, useAccess, useCan } from "../scope.ts";
import { pollSocket, STREAM_POLL_MS, transport } from "../transport.ts";

type Obj = { [k: string]: JsonValue };
const isObj = (v: JsonValue | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
/** What a phone needs to judge a tool call: the path and the text for writes, the command for shells. The card cuts it with Show all. */
function inputSummary(input: JsonValue | undefined): { path?: string; body?: string } {
  if (input === undefined || input === null) return {};
  if (!isObj(input)) return { body: JSON.stringify(input) };
  if (typeof input.$truncated === "number") return { body: `(${input.$truncated} bytes, truncated)` };
  const path = typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : undefined;
  const text = [input.content, input.new_string, input.command].find((v) => typeof v === "string") as string | undefined;
  const body = text ?? (path ? undefined : JSON.stringify(input, null, 1));
  return { ...(path ? { path } : {}), ...(body ? { body } : {}) };
}

function ToolCard({ tool }: { tool: ToolCallState }) {
  const { path, body } = inputSummary(tool.raw_input);
  return (
    <div class="card" data-testid="tool-card" data-tool-call-id={tool.tool_call_id}>
      <div class="card-head">
        <span class="card-title">{tool.title ?? tool.tool_call_id}</span>
        {tool.kind && <span class="tag">{tool.kind}</span>}
        <span class="tag" data-status={tool.status ?? "pending"}>
          {(tool.status ?? "pending").replace("_", " ")}
        </span>
      </div>
      {path && <span class="mono muted">{path}</span>}
      {body && <Clip text={body} />}
    </div>
  );
}

const FAILURE_TEXT: Partial<Record<Failure["error"], string>> = {
  session_ended: "The session has ended.",
  unknown_request: "The node no longer waits for this.",
  network: "Can't reach the control plane. Try again.",
};

function ApprovalCard({ ulid, a, tool }: { ulid: string; a: ApprovalState; tool: ToolCallState | undefined }) {
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { path, body } = inputSummary(tool?.raw_input);
  const pending = a.decision === null && a.closed === null;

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
        <span class="card-title">{tool?.title ?? "Permission requested"}</span>
        {tool?.kind && <span class="tag">{tool.kind}</span>}
      </div>
      {path && <span class="mono muted">{path}</span>}
      {body && <Clip text={body} />}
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

function messageText(m: unknown): string {
  const parts = (m as { parts?: { kind: string; text?: string; path?: string }[] }).parts ?? [];
  return parts.map((p) => (p.kind === "text" ? p.text : p.kind === "file_ref" ? `[file ${p.path}]` : "[data]")).join("\n");
}

function swarmText(n: SwarmNotice): string {
  switch (n.kind) {
    case "limit":
      return `${n.limit} limit ${n.action}: ${n.spent} of ${n.cap}`;
    case "deadlock":
      return `deadlock: ${n.cycle.join(" → ")} were waiting on each other`;
    case "stuck":
      return `${n.agent} made no progress for ${Math.round(n.idle_ms / 1000)} s${n.pinged ? `; pinged ${n.pinged}` : ""}`;
    case "killed":
      return `killed by ${partyLabel(n.by as unknown as Party)}: ${n.subtree.length} session(s), ${n.reason}`;
  }
}

function BlockView({ b, v, ulid, warnings, nav, names }: { b: Block; v: SessionView; ulid: string; warnings: Record<number, string>; nav: Navigate; names: Map<string, string> }) {
  switch (b.kind) {
    case "prompt":
      return b.origin.kind === "human" ? (
        <div class="bubble" data-testid="block-prompt" data-origin="human">
          {b.text}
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
      return (
        <div class="card" data-testid="block-result" data-turn={b.result.turn}>
          <div class="card-head">
            <span class="card-title">Result, turn {b.result.turn}</span>
            <span class="tag">{b.result.stop_reason}</span>
          </div>
          <Clip text={b.result.text || "(no answer)"} />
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
    case "swarm":
      return (
        <p class="event-line swarm" data-testid="block-swarm" data-kind={b.notice.kind}>
          {swarmText(b.notice)}
        </p>
      );
    case "close_request":
      return (
        <p class="event-line" data-testid="block-close" data-reason={b.close.reason}>
          Close requested: {b.close.reason} (by {partyLabel(b.close.by as unknown as Party)})
        </p>
      );
    case "message":
      return b.channel === "answer" ? (
        <div class="answer">{b.text}</div>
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
      return a && !(a.decision === null && a.closed === null) ? <ApprovalCard ulid={ulid} a={a} tool={v.tool_calls[a.request.tool_call_id]} /> : null;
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

export function SessionScreen({ ulid, nav, onUnauthorized }: { ulid: string; nav: Navigate; onUnauthorized: () => void }) {
  const session = `session:${ulid}` as SessionId;
  const [s, setS] = useState<StreamState>(() => initialStream(session));
  const { value: sessions } = usePoll<SessionSummary[]>(() => api.sessions(), [ulid]);
  const summary = sessions?.find((x) => x.session === session) ?? null;
  const descendants = sessions?.filter((x) => x.tree?.root === session && x.session !== session && !TERMINAL.has(x.state)).length ?? 0;
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const { readOnly } = useReplication();
  const can = useCan();
  const [rawOpen, setRawOpen] = useState(false);
  const [stopId, setStopId] = useState<string | null>(null);
  const stream = useRef<Stream | null>(null);
  const ended = endedReason(s.conn);

  useEffect(() => {
    const polled = transport() === "desktop" ? { open: (url: string) => pollSocket(url, STREAM_POLL_MS, (after) => api.events(ulid, after)) } : {};
    stream.current = openStream(session, setS, { url: streamUrl(ulid), ...polled });
    void api.nodes().then((r) => r.ok && setNames(new Map(r.value.map((n) => [n.node, n.name]))));
    return () => stream.current?.close();
  }, [ulid]);

  useEffect(() => {
    if (ended === "unauthorized") onUnauthorized();
  }, [ended]);

  const nearBottom = useRef(true);
  useEffect(() => {
    const onScroll = () => (nearBottom.current = innerHeight + scrollY >= document.documentElement.scrollHeight - 160);
    addEventListener("scroll", onScroll, { passive: true });
    return () => removeEventListener("scroll", onScroll);
  }, []);
  useEffect(() => {
    if (nearBottom.current) scrollTo(0, document.documentElement.scrollHeight);
  }, [s.view.last_seq]);

  const v = s.view;
  const pending = pendingApprovals(v);
  const live = !TERMINAL.has(v.state);
  const source = sourceKey(summary?.source);
  const plan = source === "gateway" ? null : source;
  const machine = names.get((v.node ?? summary?.node) ?? "") ?? "this computer";

  const stop = async () => {
    const id = stopId ?? requestId();
    setStopId(id);
    const r = await api.cancel(ulid, id);
    if (!r.ok && r.failure.error !== "session_ended") setStopId(null);
  };

  return (
    <main
      class={`session ${pending.length ? "has-tray" : ""}`}
      data-testid="session"
      data-session-ulid={ulid}
      data-conn={ended ? "ended" : (s.conn as string)}
      data-reconnects={s.reconnects}
      data-last-seq={v.last_seq}
    >
      <header class="topbar session-head" data-testid="session-head">
        <button class="btn ghost" aria-label="Back to sessions" onClick={() => nav("/")}>
          ‹
        </button>
        <span class="session-title">{v.title || summary?.title || "Session"}</span>
        {live && v.last_seq > 0 && can("act") ? (
          <button class="btn danger" data-testid="stop" disabled={stopId !== null || v.cancel_requested || readOnly} onClick={stop}>
            {summary?.conversation ? (v.cancel_requested || stopId ? "Ending" : "End session") : v.cancel_requested || stopId ? "Stopping" : "Stop"}
          </button>
        ) : (
          <span />
        )}
        <div class="session-sub">
          <StatePill state={v.killing && live ? "killing" : v.state} />
          {(v.node ?? summary?.node) && (
            <span class="tag mono" data-testid="session-node" data-node={v.node ?? summary?.node}>
              {names.get((v.node ?? summary?.node)!) ?? "machine"}
            </span>
          )}
          {summary?.tree && (
            <a
              class="tag"
              data-testid="open-tree"
              href={`/trees/${ulidOf(summary.tree.root)}`}
              onClick={(e) => {
                e.preventDefault();
                nav(`/trees/${ulidOf(summary.tree!.root)}`);
              }}
            >
              {summary.tree.name} · tree
            </a>
          )}
          {summary && (
            <span class="mono muted run-spec" data-testid="run-spec">
              {summary.harness} · {v.usage?.served_model ?? summary.model} · {summary.effort ?? "default"}
            </span>
          )}
          {summary && <Source source={source} />}
        </div>
        {plan && (
          <p class="plan-line muted small" data-testid="plan-line">
            {label(plan, "spend")}{" "}
            <span data-testid="session-plan-calls" data-calls={v.spend.calls}>
              {v.spend.calls} plan {v.spend.calls === 1 ? "call" : "calls"}
            </span>
          </p>
        )}
      </header>
      {ended && ended !== "unauthorized" && (
        <div class="stream-ended" data-testid="stream-ended" data-reason={ended} role="alert">
          <span>{ENDED[ended]}</span>
          {ended === "unreachable" && (
            <button class="btn secondary" data-testid="stream-retry" onClick={() => stream.current?.retry()}>
              Retry
            </button>
          )}
        </div>
      )}
      {s.conn === "reconnecting" && (
        <div class="reconnecting" data-testid="reconnecting" role="status">
          Reconnecting
        </div>
      )}
      {s.error && <p class="stream-error">{s.error}</p>}
      <section class="timeline" aria-live="polite">
        {v.blocks.map((b) => (
          <BlockView key={`${b.kind}-${"seq" in b ? b.seq : "first_seq" in b ? b.first_seq : b.seqs[0]}`} b={b} v={v} ulid={ulid} warnings={s.warnings} nav={nav} names={names} />
        ))}
      </section>
      {s.logins.map((n) => {
        const w = failureWords(plan ?? "openai", n, machine);
        return (
          <p key={n.seq} class="login-failure" role="alert" data-testid="login-failure" data-code={w.code} data-seq={n.seq}>
            {w.manage && <ManageLink provider={plan ?? "openai"} />} {w.text}
            {w.requestId && (
              <small class="request-id mono" data-testid="login-request-id">
                {" "}
                Request {w.requestId}
              </small>
            )}
          </p>
        );
      })}
      {(v.usage || v.spend.calls > 0) && (
        <p class="usage" data-testid="usage">
          {v.usage && `${tokens(v.usage.used)} / ${tokens(v.usage.size)} tokens`}
          {v.usage && v.spend.calls > 0 && !plan && " · "}
          {v.spend.calls > 0 && !plan && (
            <span data-testid="spend" data-nanousd={v.spend.nanousd} title={`${v.spend.priced_calls} of ${v.spend.calls} calls priced`}>
              {usd(v.spend.nanousd)} gateway
            </span>
          )}
        </p>
      )}
      {summary?.conversation && <Limits c={summary.conversation} ended={!live} />}
      {summary?.conversation && live && can("act") && <Composer ulid={ulid} c={summary.conversation} idle={v.state === "idle"} descendants={descendants} readOnly={readOnly} />}
      <section class="raw">
        <button class="btn ghost" data-testid="raw-toggle" aria-expanded={rawOpen} onClick={() => setRawOpen(!rawOpen)}>
          Raw events ({s.raw.length})
        </button>
        <RawEvents rows={s.raw} open={rawOpen} />
      </section>
      {pending.length > 0 && (
        <div class="tray" data-testid="approval-tray">
          {pending.map((a) => (
            <ApprovalCard key={a.request.request_id} ulid={ulid} a={a} tool={v.tool_calls[a.request.tool_call_id]} />
          ))}
        </div>
      )}
    </main>
  );
}
