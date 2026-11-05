import { pendingApprovals, TERMINAL, type ApprovalState, type Block, type JsonValue, type SessionId, type SessionView, type ToolCallState } from "@alethio/protocol";
import type { SummaryM2 } from "../../../control-plane/src/pending-protocol.ts";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, requestId, type Failure } from "../api.ts";
import { tokens } from "../format.ts";
import type { Navigate } from "../main.tsx";
import { usd } from "../spend.ts";
import { endedReason, initialStream, openStream, streamUrl, type Ended, type RawRow, type Stream, type StreamState } from "../store.ts";
import { StatePill } from "./SessionList.tsx";

type Obj = { [k: string]: JsonValue };
const isObj = (v: JsonValue | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const firstLines = (s: string, n: number) => s.split("\n").slice(0, n).join("\n");

/** What a phone needs to judge a tool call: the path and the first lines for writes, the command for shells. */
function inputSummary(input: JsonValue | undefined): { path?: string; body?: string } {
  if (input === undefined || input === null) return {};
  if (!isObj(input)) return { body: firstLines(JSON.stringify(input), 6) };
  if (typeof input.$truncated === "number") return { body: `(${input.$truncated} bytes, truncated)` };
  const path = typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : undefined;
  const text = [input.content, input.new_string, input.command].find((v) => typeof v === "string") as string | undefined;
  const body = text ?? (path ? undefined : JSON.stringify(input, null, 1));
  return { ...(path ? { path } : {}), ...(body ? { body: firstLines(body, 6) } : {}) };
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
      {body && <pre>{body}</pre>}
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

  const chosen = a.decision && a.request.options.find((o) => o.option_id === a.decision?.option_id);
  return (
    <div class="card approval" data-testid="approval-card" data-request-id={a.request.request_id} data-pending={String(pending)}>
      <div class="card-head">
        <span class="card-title">{tool?.title ?? "Permission requested"}</span>
        {tool?.kind && <span class="tag">{tool.kind}</span>}
      </div>
      {path && <span class="mono muted">{path}</span>}
      {body && <pre>{body}</pre>}
      {pending ? (
        <div class="approval-actions">
          {a.request.options.map((o) => (
            <button
              key={o.option_id}
              class={`btn ${o.kind.startsWith("allow") ? "primary" : "secondary"}`}
              data-testid="approval-option"
              data-option-kind={o.kind}
              data-option-id={o.option_id}
              disabled={sending !== null}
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

function BlockView({ b, v, ulid, warnings }: { b: Block; v: SessionView; ulid: string; warnings: Record<number, string> }) {
  switch (b.kind) {
    case "prompt":
      return <div class="bubble">{b.text}</div>;
    case "message":
      return b.channel === "answer" ? (
        <div class="answer">{b.text}</div>
      ) : (
        <details class="thought">
          <summary>Thought</summary>
          <pre>{b.text}</pre>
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

const ENDED: Record<Exclude<Ended, "unauthorized">, string> = {
  not_found: "Session not found",
  forbidden: "Not allowed",
  unreachable: "Can't reach the control plane",
};

export function SessionScreen({ ulid, nav, onUnauthorized }: { ulid: string; nav: Navigate; onUnauthorized: () => void }) {
  const session = `session:${ulid}` as SessionId;
  const [s, setS] = useState<StreamState>(() => initialStream(session));
  const [summary, setSummary] = useState<SummaryM2 | null>(null);
  const [rawOpen, setRawOpen] = useState(false);
  const [stopId, setStopId] = useState<string | null>(null);
  const stream = useRef<Stream | null>(null);
  const ended = endedReason(s.conn);

  useEffect(() => {
    stream.current = openStream(session, setS, { url: streamUrl(ulid) });
    void api.sessions().then((r) => r.ok && setSummary(r.value.find((x) => x.session === session) ?? null));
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
        {live && v.last_seq > 0 ? (
          <button class="btn danger" data-testid="stop" disabled={stopId !== null || v.cancel_requested} onClick={stop}>
            {v.cancel_requested || stopId ? "Stopping" : "Stop"}
          </button>
        ) : (
          <span />
        )}
        <div class="session-sub">
          <StatePill state={v.state} />
          {summary && (
            <span class="mono muted run-spec" data-testid="run-spec">
              {summary.harness} · {v.usage?.served_model ?? summary.model} · {summary.effort ?? "default"}
            </span>
          )}
        </div>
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
          <BlockView key={`${b.kind}-${"seq" in b ? b.seq : "first_seq" in b ? b.first_seq : b.seqs[0]}`} b={b} v={v} ulid={ulid} warnings={s.warnings} />
        ))}
      </section>
      {(v.usage || s.spend.calls > 0) && (
        <p class="usage" data-testid="usage">
          {v.usage && `${tokens(v.usage.used)} / ${tokens(v.usage.size)} tokens`}
          {v.usage && s.spend.calls > 0 && " · "}
          {s.spend.calls > 0 && (
            <span data-testid="spend" data-nanousd={s.spend.nanousd} title={`${s.spend.priced_calls} of ${s.spend.calls} calls priced`}>
              {usd(s.spend.nanousd)} gateway
            </span>
          )}
        </p>
      )}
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
