import type { SessionState } from "@alethio/protocol";
import type { NodeSummaryM2, SummaryM2 } from "../../../control-plane/src/pending-protocol.ts";
import { useEffect, useState } from "preact/hooks";
import { api, ulidOf } from "../api.ts";
import { relTime, stateLabel } from "../format.ts";
import type { Navigate } from "../main.tsx";
import { NewTask } from "./NewTask.tsx";

const POLL_MS = 3000;

export function StatePill({ state }: { state: SessionState }) {
  return (
    <span class="pill" data-testid="state-pill" data-state={state}>
      {stateLabel(state)}
    </span>
  );
}

/** Polls sessions and nodes every 3 s while the page is visible. */
export function useDirectory(): { sessions: SummaryM2[] | null; nodes: NodeSummaryM2[] | null } {
  const [sessions, setSessions] = useState<SummaryM2[] | null>(null);
  const [nodes, setNodes] = useState<NodeSummaryM2[] | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    const poll = async () => {
      if (document.visibilityState === "visible") {
        const [s, n] = await Promise.all([api.sessions(), api.nodes()]);
        if (!live) return;
        if (s.ok) setSessions(s.value);
        if (n.ok) setNodes(n.value);
      }
      if (live) timer = setTimeout(poll, POLL_MS);
    };
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      clearTimeout(timer);
      void poll();
    };
    void poll();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  return { sessions, nodes };
}

export function SessionList({ nav, sheet }: { nav: Navigate; sheet: boolean }) {
  const { sessions, nodes } = useDirectory();
  const nodeName = new Map(nodes?.map((n) => [n.node, n.name]) ?? []);
  return (
    <main class="list">
      <header class="topbar">
        <h1>Sessions</h1>
        <button class="btn ghost push" data-testid="open-settings" onClick={() => nav("/settings")}>
          Harnesses
        </button>
      </header>
      {sessions === null ? (
        <p class="muted pad">Loading</p>
      ) : sessions.length === 0 ? (
        <p class="muted pad" data-testid="empty-sessions">
          No sessions yet. Start one with New task.
        </p>
      ) : (
        <ul class="rows">
          {sessions.map((s) => (
            <li key={s.session}>
              <a
                class="row"
                href={`/s/${ulidOf(s.session)}`}
                data-testid="session-row"
                data-session={s.session}
                onClick={(e) => {
                  e.preventDefault();
                  nav(`/s/${ulidOf(s.session)}`);
                }}
              >
                <span class="row-title">{s.title || "Untitled"}</span>
                <span class="row-meta">
                  <StatePill state={s.state} />
                  <span class="mono muted">{nodeName.get(s.node) ?? "node"}</span>
                  <span class="mono muted">{relTime(s.updated_at)}</span>
                  {s.pending_approvals > 0 && (
                    <span class="badge" data-testid="approval-badge" aria-label={`${s.pending_approvals} pending approvals`}>
                      {s.pending_approvals}
                    </span>
                  )}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      <div class="thumb">
        <button class="btn primary wide" data-testid="new-task" onClick={() => nav("/new")}>
          New task
        </button>
      </div>
      {sheet && <NewTask nav={nav} nodes={nodes} />}
    </main>
  );
}
