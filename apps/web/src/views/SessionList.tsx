import type { SessionState } from "@alethio/protocol";
import type { NodeView, SessionSummary } from "@alethio/protocol";
import { useState } from "preact/hooks";
import { api, ulidOf } from "../api.ts";
import { relTime, stateLabel } from "../format.ts";
import type { Navigate } from "../main.tsx";
import { useReplication } from "../poll.ts";
import { NewTask } from "./NewTask.tsx";
import { sessionRoots, useDirectory } from "../directory.tsx";
export { useDirectory } from "../directory.tsx";
import { HarnessPlate, StatusGlyph } from "../Shell.tsx";
import { usd } from "../spend.ts";
import { useCan } from "../scope.ts";

export function StatePill({ state }: { state: SessionState | "killing" }) {
  return (
    <span class="pill" data-testid="state-pill" data-state={state}>
      {stateLabel(state)}
    </span>
  );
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
  const [filter, setFilter] = useState("all");
  const { readOnly } = useReplication();
  const acts = useCan()("act");
  const nodeName = new Map(nodes?.map((n) => [n.node, n.name]) ?? []);
  if (sheet && !readOnly && acts) return <NewTask nav={nav} nodes={nodes} />;
  const rows = sessionRoots(sessions ?? []);
  const pending = rows.find((r) => r.approvals > 0);
  const pendingSession = sessions?.find((s) => s.pending_approvals > 0);
  return (
    <main class="list phone-sessions" data-testid="sessions">
      <div class="phone-sessions-scroll">
      <header class="topbar">
        <h1>Sessions</h1>
        <button class="btn secondary push settings-entry" aria-label="Settings" title="Settings" data-testid="open-settings" onClick={() => nav("/settings")}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 3-1 3-3 1-2 3 2 2-1 3 3 2 1 3h4l1-3 3-1 2-3-2-2 1-3-3-2-1-3z" /><circle cx="11" cy="11" r="3" /></svg><span>Settings</span>
        </button>
        {acts && <button class="btn primary" data-testid="new-task" disabled={readOnly} onClick={() => nav("/new")}>New task</button>}
      </header>
      {pending && <a class="pending-banner" data-testid="pending-banner" href={`/s/${ulidOf(pendingSession?.session ?? pending.s.session)}/approval/pending`} onClick={(e) => { e.preventDefault(); nav(`/s/${ulidOf(pendingSession?.session ?? pending.s.session)}/approval/pending`); }}><span class="status-glyph" data-state="awaiting_approval">◆</span><span>{pending.approvals} approval{pending.approvals === 1 ? "" : "s"} waiting<br/><small>{pending.s.title}</small></span><span>Review ›</span></a>}
      <div class="session-filters" aria-label="Filter sessions">{["all", "waiting", "running"].map((f) => <button key={f} class={filter === f ? "selected" : ""} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f[0]?.toUpperCase()}{f.slice(1)} <span>{f === "all" ? rows.length : rows.filter((r) => f === "waiting" ? r.approvals > 0 : ["running", "starting"].includes(r.s.state)).length}</span></button>)}</div>
      {sessions === null ? (
        <p class="muted pad">Loading</p>
      ) : sessions.length === 0 ? (
        <p class="muted pad" data-testid="empty-sessions">
          {acts ? "No sessions yet. Start one with New task." : "No sessions yet. Start one from your phone."}
        </p>
      ) : (
        <ul class="rows">
          {rows.filter((r) => filter === "all" || (filter === "waiting" ? r.approvals > 0 : ["running", "starting"].includes(r.s.state))).map(({ s, agents, approvals, spend }) => (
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
                <StatusGlyph state={s.state} /><span class="row-title">{s.title || (s.tree?.origin === "a2a" ? "Inbound A2A task" : "Untitled")}</span>
                <span class="row-meta">
                  <HarnessPlate harness={s.harness} />
                  {agents > 1 && <span class="tag">{agents} agents</span>}
                  {s.tree?.origin === "a2a" && <span class="tag">A2A</span>}
                  <span class="mono muted">{nodeName.get(s.node) ?? "node"}</span>
                  <span class="session-cost mono">{s.source?.kind === "login" ? "Plan" : usd(spend)}</span><time class="row-time mono">{relTime(s.updated_at)}</time>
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
      </div>
      <nav class="phone-bottom-nav" aria-label="Main"><button aria-current="page" onClick={() => nav("/")}>Sessions</button><button onClick={() => setFilter("waiting")}>Approvals {rows.reduce((n, r) => n + r.approvals, 0) || ""}</button><button onClick={() => nav("/machines")}>Machines</button></nav>
    </main>
  );
}
