import { pendingApprovals, type SessionSummary } from "@alethio/protocol";
import { api } from "../api.ts";
import type { Navigate } from "../main.tsx";
import { usePoll } from "../poll.ts";
import { useSessionStream } from "../session-stream.ts";
import { ApprovalCard } from "./Session.tsx";
import { toolPresentation } from "../tool-presentation.ts";

export function ApprovalScreen({ ulid, requestId, nav, onUnauthorized }: { ulid: string; requestId?: string; nav: Navigate; onUnauthorized: () => void }) {
  const { state, session, ended, retry } = useSessionStream(ulid, onUnauthorized);
  const { value: sessions } = usePoll<SessionSummary[]>(() => api.sessions(), [ulid]);
  const { value: nodes } = usePoll(() => api.nodes(), []);
  const summary = sessions?.find((s) => s.session === session);
  const pending = pendingApprovals(state.view);
  const approval = requestId && requestId !== "pending" ? Object.values(state.view.approvals).find((a) => a.request.request_id === requestId) : pending[0];
  const tool = approval ? state.view.tool_calls[approval.request.tool_call_id] : undefined;
  const machine = nodes?.find((n) => n.node === (state.view.node ?? summary?.node))?.name ?? "machine";
  const harness = summary?.harness === "codex" ? "Codex" : summary?.harness === "claude-code" ? "Claude Code" : summary?.harness === "pi" ? "Pi" : summary?.harness === "dsh" ? "DeepSeek Harness" : "The agent";
  const awaiting = approval?.decision === null && approval.closed === null;
  const title = tool?.kind === "execute" ? `${harness} wants to run a command` : tool ? toolPresentation(tool).title : `${harness} requests permission`;
  const row = state.raw.find((r) => r.seq === approval?.seq);
  const trail = approval ? state.raw.filter((r) => r.seq < approval.seq && ["spawn", "prompt", "tool_call", "workspace"].includes(r.type)).slice(-3) : [];
  return (
    <main class="approval-screen" data-testid="approval" data-session-ulid={ulid}>
      <header class="approval-screen-header"><a href="/" onClick={(e) => { e.preventDefault(); nav("/"); }}>‹ Sessions</a>{approval && <span class="mono muted">#{approval.seq}{row && ` · ${new Date(row.ts).toLocaleTimeString()}`}</span>}</header>
      <div class="approval-screen-scroll">
        {!approval ? <section class="approval-empty"><h1>{state.view.last_seq === 0 && !ended ? "Loading request…" : "No pending approval"}</h1><p class="muted">{ended === "not_found" ? "This session could not be found." : ended === "forbidden" ? "You cannot read this session." : ended === "unreachable" ? "The control plane could not be reached." : "This request may already have been answered on another device."}</p>{ended === "unreachable" && <button class="btn secondary" data-testid="approval-retry" onClick={retry}>Retry</button>}</section> : <>
          <span class={`pill approval-screen-state ${awaiting ? "is-waiting" : ""}`}>{awaiting ? "Waiting for you" : approval.decision ? "Answered" : "Session ended"}</span>
          <h1>{title}</h1>
          <p class="approval-agent"><span class="harness-plate">{harness === "Codex" ? "CX" : harness === "Claude Code" ? "CC" : harness === "Pi" ? "PI" : "DS"}</span>{harness} <span class="mono muted">{summary?.model}</span></p>
          <p class="muted small">{summary?.tree?.name ?? "main"}, on {machine}</p>
          <p class="muted small">In <a href={`/s/${ulid}`} onClick={(e) => { e.preventDefault(); nav(`/s/${ulid}`); }}>{summary?.title || state.view.title || "this session"}</a>.</p>
          <ApprovalCard ulid={ulid} a={approval} tool={tool} machine={machine} />
          <section class="approval-trail"><h2>WHAT LED HERE</h2>{trail.map((r) => <div class="approval-trail-row mono" key={r.seq}><span>{r.seq}</span><span>{r.type}</span><span>{JSON.stringify(r.event.payload)}</span></div>)}{!trail.length && <p class="muted small">No earlier tool activity was recorded.</p>}<a class="depth-link" data-testid="approval-events" href={`/s/${ulid}/events`} onClick={(e) => { e.preventDefault(); nav(`/s/${ulid}/events`); }}>All events in this session ›</a></section>
        </>}
      </div>
    </main>
  );
}
