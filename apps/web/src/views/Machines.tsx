// The user's machines (docs/M4-PLAN.md §4.1): online state, the deployment each is linked to, its
// harnesses and workspace providers, live sessions out of its maximum, and its live agents.
import type { NodeView } from "@alethio/protocol";
import { useState } from "preact/hooks";
import { api, ulidOf } from "../api.ts";
import { relTime } from "../format.ts";
import type { Navigate } from "../main.tsx";
import { usePoll } from "../poll.ts";
import { Tabs } from "./SessionList.tsx";
import { harnessView, HARNESS_VIEW_LABEL, type Harness } from "../scope.ts";

function Machine({ n, nav }: { n: NodeView; nav: Navigate }) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const workspaces = n.capabilities.workspaces ?? [{ provider: "git-worktree", ready: true, detail: null }];
  return (
    <li
      class="setting-row machine"
      data-testid="machine"
      data-node={n.node}
      data-name={n.name}
      data-online={String(n.online)}
      data-cp={n.cp ?? ""}
      data-harnesses={n.capabilities.harnesses.filter((h) => h.state === "ready").map((h) => h.id).join(",")}
      data-workspaces={workspaces.filter((w) => w.ready).map((w) => w.provider).join(",")}
      data-live={n.live_sessions}
    >
      <button type="button" class="machine-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class={`dot ${n.online ? "on" : ""}`} />
        <span class="mono">{n.name}</span>
        <span class="pill" data-state={n.online ? "ready" : "not_installed"}>
          {n.online ? "online" : `last seen ${n.last_seen ? relTime(n.last_seen) : "never"}`}
        </span>
        <span class="muted small push">
          {n.live_sessions}
          {n.max_live_sessions !== null ? ` / ${n.max_live_sessions}` : ""} live
        </span>
      </button>
      <span class="muted small">
        {n.capabilities.os || "unknown OS"}
        {n.cp ? ` · linked to ${n.cp}` : ""}
      </span>
      <div class="chips">
        {(n.capabilities.harnesses as Harness[]).map((h) => {
          const view = harnessView(h);
          return (
            <span key={h.id} class={`chip mono ${view === "ready" ? "" : "dim"}`} data-testid="harness-chip" data-harness={h.id} data-view={view} title={h.detail ?? HARNESS_VIEW_LABEL[view]}>
              {h.id}
              {view !== "ready" && <span class="chip-note"> · {HARNESS_VIEW_LABEL[view]}</span>}
            </span>
          );
        })}
      </div>
      <div class="chips">
        {workspaces.map((w) => (
          <button key={w.provider} type="button" class={`chip mono ${w.ready ? "" : "dim"}`} data-testid="machine-workspace" data-provider={w.provider} onClick={() => setDetail(detail === w.provider ? null : w.provider)}>
            {w.provider}
          </button>
        ))}
      </div>
      {detail && <p class="muted small detail">{workspaces.find((w) => w.provider === detail)?.detail ?? (workspaces.find((w) => w.provider === detail)?.ready ? "ready" : "not ready")}</p>}
      {open &&
        (n.agents.length === 0 ? (
          <p class="muted small">No live agents.</p>
        ) : (
          <ul class="rows">
            {n.agents.map((a) => (
              <li key={a.session}>
                <a
                  class="row"
                  data-testid="machine-agent"
                  data-session={a.session}
                  href={`/s/${ulidOf(a.session)}`}
                  onClick={(e) => {
                    e.preventDefault();
                    nav(`/s/${ulidOf(a.session)}`);
                  }}
                >
                  <span class="mono">{a.name ?? ulidOf(a.session).slice(-6)}</span>
                  <span class="pill" data-state={a.state}>
                    {a.state}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        ))}
    </li>
  );
}

export function Machines({ nav }: { nav: Navigate }) {
  const { value: nodes } = usePoll<NodeView[]>(() => api.nodes(), []);
  return (
    <main class="list" data-testid="machines">
      <header class="topbar">
        <h1>Machines</h1>
      </header>
      <Tabs nav={nav} at="machines" />
      {nodes === null ? (
        <p class="muted pad">Loading</p>
      ) : nodes.length === 0 ? (
        <p class="muted pad">No machine is paired.</p>
      ) : (
        <ul class="rows">
          {nodes.map((n) => (
            <Machine key={n.node} n={n} nav={nav} />
          ))}
        </ul>
      )}
    </main>
  );
}
