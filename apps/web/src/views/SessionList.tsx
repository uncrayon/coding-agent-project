import type { SessionState } from "@alethio/protocol";
import type { NodeView, SessionSummary } from "@alethio/protocol";
import { useEffect, useState } from "preact/hooks";
import { api, ulidOf } from "../api.ts";
import { relTime, stateLabel } from "../format.ts";
import type { Navigate } from "../main.tsx";
import { useReplication } from "../poll.ts";
import { NewTask } from "./NewTask.tsx";
import { useCan } from "../scope.ts";

const POLL_MS = 3000;

export function StatePill({ state }: { state: SessionState | "killing" }) {
  return (
    <span class="pill" data-testid="state-pill" data-state={state}>
      {stateLabel(state)}
    </span>
  );
}

/** Polls sessions and nodes every 3 s while the page is visible. */
export function useDirectory(): { sessions: SessionSummary[] | null; nodes: NodeView[] | null } {
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [nodes, setNodes] = useState<NodeView[] | null>(null);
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

/** One row per tree: its root, how many agents it has, and the approvals waiting anywhere in it. */
function roots(sessions: SessionSummary[]): { s: SessionSummary; agents: number; approvals: number }[] {
  const rootOf = (x: SessionSummary) => x.tree?.root ?? x.session;
  return sessions
    .filter((x) => rootOf(x) === x.session)
    .map((s) => {
      const members = sessions.filter((x) => rootOf(x) === s.session);
      return { s, agents: members.length, approvals: members.reduce((n, x) => n + x.pending_approvals, 0) };
    });
}

const TABS = [
  ["sessions", "/", "Sessions"],
  ["machines", "/machines", "Machines"],
  ["inbox", "/inbox", "Inbox"],
] as const;

/** Sessions, Machines and Inbox side by side (§4). */
export function Tabs({ nav, at }: { nav: Navigate; at: (typeof TABS)[number][0] }) {
  return (
    <nav class="tabs" aria-label="Views">
      {TABS.map(([id, path, label]) => (
        <button key={id} type="button" class={`tab ${id === at ? "on" : ""}`} data-testid={`tab-${id}`} aria-selected={id === at} onClick={() => nav(path)}>
          {label}
        </button>
      ))}
    </nav>
  );
}

export function SessionList({ nav, sheet }: { nav: Navigate; sheet: boolean }) {
  const { sessions, nodes } = useDirectory();
  const { readOnly } = useReplication();
  const acts = useCan()("act");
  const nodeName = new Map(nodes?.map((n) => [n.node, n.name]) ?? []);
  return (
    <main class="list" data-testid="sessions">
      <header class="topbar">
        <h1>Sessions</h1>
        <button class="btn ghost push" data-testid="open-settings" onClick={() => nav("/settings")}>
          Harnesses
        </button>
      </header>
      <Tabs nav={nav} at="sessions" />
      {sessions === null ? (
        <p class="muted pad">Loading</p>
      ) : sessions.length === 0 ? (
        <p class="muted pad" data-testid="empty-sessions">
          {acts ? "No sessions yet. Start one with New task." : "No sessions yet. Start one from your phone."}
        </p>
      ) : (
        <ul class="rows">
          {roots(sessions).map(({ s, agents, approvals }) => (
            <li key={s.session}>
              <a
                class="row"
                href={agents > 1 ? `/trees/${ulidOf(s.session)}` : `/s/${ulidOf(s.session)}`}
                data-testid={agents > 1 ? "tree-row" : "session-row"}
                data-session={s.session}
                data-root={s.session}
                data-agents={agents}
                data-approvals={approvals}
                onClick={(e) => {
                  e.preventDefault();
                  nav(agents > 1 ? `/trees/${ulidOf(s.session)}` : `/s/${ulidOf(s.session)}`);
                }}
              >
                <span class="row-title">{s.title || (s.tree?.origin === "a2a" ? "Inbound A2A task" : "Untitled")}</span>
                <span class="row-meta">
                  <StatePill state={s.state} />
                  {agents > 1 && <span class="tag">{agents} agents</span>}
                  {s.tree?.origin === "a2a" && <span class="tag">A2A</span>}
                  <span class="mono muted">{nodeName.get(s.node) ?? "node"}</span>
                  <span class="mono muted">{relTime(s.updated_at)}</span>
                  {approvals > 0 && (
                    <span class="badge" data-testid="approval-badge" aria-label={`${approvals} pending approvals`}>
                      {approvals}
                    </span>
                  )}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {acts && (
        <div class="thumb">
          <button class="btn primary wide" data-testid="new-task" disabled={readOnly} onClick={() => nav("/new")}>
            New task
          </button>
        </div>
      )}
      {sheet && !readOnly && acts && <NewTask nav={nav} nodes={nodes} />}
    </main>
  );
}
