// The agent tree of one root (M3 §4): every agent in preorder with state, spend, budget use and
// pending approvals, its native sub-agents (partly visible), open waits, a kill per subtree, and
// the tree's task board. Polls every 2 s while visible.
import type { BoardView, TreeAgent, TreeView } from "@alethio/protocol";
import { useEffect, useState } from "preact/hooks";
import { api, requestId, ulidOf } from "../api.ts";
import { relTime } from "../format.ts";
import type { Navigate } from "../main.tsx";
import { usd } from "../spend.ts";
import { usePoll, useReplication } from "../poll.ts";
import { useDirectory } from "./SessionList.tsx";
import { Clip } from "./Clip.tsx";
import { useCan } from "../scope.ts";

function BudgetBar({ label, spent, cap }: { label: string; spent: number; cap: number | null }) {
  if (cap === null) return null;
  const pct = Math.min(100, Math.round((spent / cap) * 100));
  return (
    <span class="budget" data-testid="budget-bar" data-dim={label} title={`${label} ${pct}%`}>
      <span class="budget-label">{label}</span>
      <span class="budget-track">
        <span class={`budget-fill ${pct >= 90 ? "hot" : ""}`} style={{ width: `${pct}%` }} />
      </span>
    </span>
  );
}

function AgentRow({ a, nav, onKill, node, readOnly }: { a: TreeAgent; nav: Navigate; onKill: (a: TreeAgent) => void; node: { id: string; name: string } | null; readOnly: boolean }) {
  const acts = useCan()("act");
  const state = a.killing ? "killing" : a.state;
  return (
    <li
      class="agent"
      style={{ paddingLeft: `calc(max(16px, env(safe-area-inset-left)) + ${a.depth * 18}px)` }}
      data-testid="tree-agent"
      data-name={a.name}
      data-session={a.session}
      data-depth={a.depth}
      data-state={state}
      data-harness={a.harness}
      data-nanousd={a.spent.nanousd}
      data-subtree-nanousd={a.subtree_spent.nanousd}
      data-approvals={a.pending_approvals}
      data-killing={String(a.killing)}
      data-node={node?.id ?? ""}
    >
      <a
        class="agent-main"
        href={`/s/${ulidOf(a.session)}`}
        onClick={(e) => {
          e.preventDefault();
          nav(`/s/${ulidOf(a.session)}`);
        }}
      >
        <span class="agent-name">
          {a.depth > 0 && <span class="branch">└</span>}
          {a.name}
        </span>
        <span class="row-meta">
          <span class="pill" data-state={state}>
            {state.replace("_", " ")}
          </span>
          <span class="mono muted">
            {a.harness} · {a.model}
          </span>
          <span class="mono muted">turn {a.turn}</span>
          {node && (
            <span class="tag" data-testid="agent-node">
              {node.name}
            </span>
          )}
          {a.pending_approvals > 0 && (
            <span class="badge" aria-label={`${a.pending_approvals} pending approvals`}>
              {a.pending_approvals}
            </span>
          )}
        </span>
        <span class="row-meta">
          <span class="mono">{usd(a.spent.nanousd)}</span>
          {a.subtree_spent.nanousd !== a.spent.nanousd && <span class="mono muted">subtree {usd(a.subtree_spent.nanousd)}</span>}
          <BudgetBar label="USD" spent={a.subtree_spent.nanousd} cap={a.budget.nanousd} />
          <BudgetBar label="tokens" spent={a.subtree_spent.tokens} cap={a.budget.tokens} />
          <BudgetBar label="time" spent={a.subtree_spent.wall_ms} cap={a.budget.wall_ms} />
        </span>
        {a.result && (
          <span class={`verdict ${a.result.verdict}`} data-testid="agent-verdict" data-verdict={a.result.verdict}>
            {a.result.verdict === "accept_unchecked" ? "accepted, nothing checked" : a.result.verdict.replace("_", " ")}
            {a.result.rounds > 0 ? ` after ${a.result.rounds} send-back${a.result.rounds > 1 ? "s" : ""}` : ""}
          </span>
        )}
      </a>
      {Array.from({ length: a.native_subagents }, (_, i) => (
        <span key={i} class="native-sub" data-testid="native-subagent" data-parent={a.name}>
          native sub-agent, partly visible
        </span>
      ))}
      {!a.killing && acts && !["done", "failed", "cancelled"].includes(a.state) && (
        <button class="btn danger small-btn" data-testid="kill-agent" data-agent={a.name} disabled={readOnly} onClick={() => onKill(a)}>
          Kill
        </button>
      )}
    </li>
  );
}

function Board({ ulid }: { ulid: string }) {
  const { value: b } = usePoll<BoardView>(() => api.board(ulid), [ulid]);
  if (!b) return <p class="muted pad">Loading the board</p>;
  if (!b.tasks.length && !b.decisions.length && !b.contracts.length) return <p class="muted pad">The board is empty.</p>;
  return (
    <section class="board" data-testid="board" data-version={b.version}>
      {b.tasks.length > 0 && <h2>Tasks</h2>}
      <ul class="rows">
        {b.tasks.map((t) => (
          <li key={t.id} class="row" data-testid="board-task" data-task={t.id} data-status={t.status} data-claimed-by={t.claimed_by ?? ""}>
            <span class="row-title">
              <span class="mono">{t.id}</span> {t.title}
            </span>
            <span class="row-meta">
              <span class="pill" data-state={t.status === "done" ? "done" : t.status === "blocked" ? "blocked" : "running"}>
                {t.status.replace("_", " ")}
              </span>
              <span class="mono muted">{t.claimed_by ?? "unclaimed"}</span>
              {t.files.length > 0 && <span class="mono muted">{t.files.join(", ")}</span>}
              {t.label && <span class="tag warn">flagged</span>}
            </span>
            {t.note && <span class="muted small">{t.note}</span>}
          </li>
        ))}
      </ul>
      {b.decisions.length > 0 && <h2>Decisions</h2>}
      <ul class="rows">
        {b.decisions.map((d) => (
          <li key={d.key} class="row" data-testid="board-decision" data-key={d.key}>
            <span class="row-title mono">{d.key}</span>
            <span>{d.text}</span>
            <span class="mono muted">by {d.by}</span>
          </li>
        ))}
      </ul>
      {b.contracts.length > 0 && <h2>Contracts</h2>}
      <ul class="rows">
        {b.contracts.map((c) => (
          <li key={c.name} class="row" data-testid="board-contract" data-name={c.name} data-version={c.version}>
            <span class="row-title mono">
              {c.name} v{c.version}
            </span>
            <Clip text={c.body} />
            <span class="mono muted">by {c.by}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function TreeScreen({ ulid, nav }: { ulid: string; nav: Navigate }) {
  const { value: tree, missing } = usePoll<TreeView>(() => api.tree(ulid), [ulid]);
  const { sessions, nodes } = useDirectory();
  const { readOnly } = useReplication();
  const names = new Map(nodes?.map((n) => [n.node, n.name]) ?? []);
  const nodeOf = (session: string) => {
    const id = sessions?.find((x) => x.session === session)?.node;
    return id ? { id, name: names.get(id) ?? id.slice(-6) } : null;
  };
  const [tab, setTab] = useState<"agents" | "board">("agents");
  const [confirm, setConfirm] = useState<TreeAgent | null>(null);
  const [killId] = useState(requestId);

  const kill = async (a: TreeAgent) => {
    await api.kill(ulid, a.name, `${killId}-${a.name}`);
    setConfirm(null);
  };

  if (missing)
    return (
      <main class="center" data-testid="tree-not-found">
        <p class="muted">Tree not found.</p>
        <button class="btn secondary" onClick={() => nav("/")}>
          Back to sessions
        </button>
      </main>
    );
  return (
    <main class="tree" data-testid="tree" data-root={ulid}>
      <header class="topbar session-head">
        <button class="btn ghost" aria-label="Back to sessions" onClick={() => nav("/")}>
          ‹
        </button>
        <span class="session-title">Agent tree</span>
        <span />
        {tree && (
          <div class="session-sub">
            <span class="tag" data-testid="tree-floor" data-floor={tree.floor} title="the approval floor every agent in this tree is launched with">
              floor {tree.floor.replace("_", " ")}
            </span>
            <span class="mono" data-testid="tree-spent" data-nanousd={tree.spent.nanousd}>
              {usd(tree.spent.nanousd)}
              {tree.limits.budget.nanousd !== null && ` of ${usd(tree.limits.budget.nanousd)}`}
            </span>
          </div>
        )}
      </header>
      <div class="tabs" role="tablist">
        <button role="tab" class={`tab ${tab === "agents" ? "on" : ""}`} aria-selected={tab === "agents"} data-testid="tab-agents" onClick={() => setTab("agents")}>
          Agents
        </button>
        <button role="tab" class={`tab ${tab === "board" ? "on" : ""}`} aria-selected={tab === "board"} data-testid="tab-board" onClick={() => setTab("board")}>
          Board
        </button>
      </div>
      {tab === "board" ? (
        <Board ulid={ulid} />
      ) : !tree ? (
        <p class="muted pad">Loading</p>
      ) : (
        <>
          <ul class="rows agents">
            {tree.agents.map((a) => (
              <AgentRow key={a.session} a={a} nav={nav} onKill={setConfirm} node={nodeOf(a.session)} readOnly={readOnly} />
            ))}
          </ul>
          {tree.waits.length > 0 && (
            <section class="waits">
              <h2>Waiting</h2>
              {tree.waits.map((w) => (
                <p key={`${w.from}-${w.to}`} class="mono small" data-testid="wait-edge" data-from={w.from} data-to={w.to}>
                  {w.from} waits for {w.to} ({w.kind}, {relTime(w.since)})
                </p>
              ))}
            </section>
          )}
        </>
      )}
      {confirm && (
        <div class="sheet" role="dialog" aria-label="Kill agent">
          <p>
            Stop <strong>{confirm.name}</strong> and everything it started?
          </p>
          <button class="btn danger wide" data-testid="kill-confirm" onClick={() => kill(confirm)}>
            Kill {confirm.name}
          </button>
          <button class="btn secondary wide" onClick={() => setConfirm(null)}>
            Keep it running
          </button>
        </div>
      )}
    </main>
  );
}

