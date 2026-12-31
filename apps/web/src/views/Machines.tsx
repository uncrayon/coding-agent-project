// The user's machines (docs/M4-PLAN.md §4.1): online state, the deployment each is linked to, its
// harnesses and workspace providers, live sessions out of its maximum, and its live agents.
import type { LoginState, NodeView } from "@alethio/protocol";
import { useState } from "preact/hooks";
import { api, ulidOf } from "../api.ts";
import { relTime } from "../format.ts";
import { callWords, canCheck, canSignOut, label, machineLogins, STATE_WORDS, type CallWords, type MachineLogin } from "../logins.ts";
import { ManageLink } from "./ManageLink.tsx";
import type { Navigate } from "../main.tsx";
import { usePoll, useReplication } from "../poll.ts";
import { Tabs } from "./SessionList.tsx";
import { HARNESS_NAMES } from "../Shell.tsx";
import { harnessView, HARNESS_VIEW_LABEL, useCan } from "../scope.ts";

const LOGIN_PILL: Record<LoginState, string> = {
  signed_in: "ready",
  signed_out: "not_installed",
  no_sandbox: "not_installed",
  expired: "broken",
  not_eligible: "broken",
  unavailable: "broken",
  sandbox_failed: "broken",
};

/** One plan login on a machine: its state, the harnesses it serves, Check and sign-out. Sign-in runs only in the machine's own window. */
function Login({ n, l }: { n: NodeView; l: MachineLogin }) {
  const can = useCan();
  const { readOnly } = useReplication();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CallWords | null>(null);
  const run = async (action: "sign_out" | "check") => {
    if (busy) return;
    setBusy(true);
    setResult(null);
    const r = await api.setLogin(n.node, { provider: l.provider, action: { kind: action } });
    setResult(callWords(action, r, l.provider, n.name));
    setBusy(false);
  };
  const acts = can("act");
  return (
    <div class="machine-login" data-testid="machine-login" data-provider={l.provider} data-state={l.state} data-harnesses={l.harnesses.join(",")}>
      <div class="setting-head">
        <span>{label(l.provider, "title")}</span>
        <span class="pill" data-state={LOGIN_PILL[l.state]}>
          {STATE_WORDS[l.state]}
        </span>
      </div>
      <span class="muted small">Used by {l.harnesses.map((harness) => HARNESS_NAMES[harness] ?? harness).join(", ")}</span>
      {(l.state === "signed_out" || l.state === "expired") && <p class="muted small">Sign in from {n.name}'s {document.title} window</p>}
      {acts && (canCheck(l.state) || canSignOut(l.state)) && (
        <div class="chips">
          {canCheck(l.state) && (
            <button type="button" class="btn secondary small-btn" data-testid="machine-login-check" disabled={busy || readOnly} onClick={() => run("check")}>
              Check
            </button>
          )}
          {canSignOut(l.state) && (
            <button type="button" class="btn secondary small-btn" data-testid="machine-login-sign-out" disabled={busy || readOnly} onClick={() => run("sign_out")}>
              Sign out
            </button>
          )}
        </div>
      )}
      {result && (
        <p class={`small ${result.ok ? "muted" : "form-error"}`} role="status" data-testid="machine-login-result" data-code={result.code}>
          {result.text}
          {result.manage && (
            <>
              {" "}
              <ManageLink provider={l.provider} />
            </>
          )}
        </p>
      )}
    </div>
  );
}

/** Removing a machine: the button, and the sheet that says what stops before it is done. */
function Remove({ n }: { n: NodeView }) {
  const { readOnly } = useReplication();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const show = (on: boolean) => {
    setConfirm(on);
    setError(null);
  };
  const remove = async () => {
    setBusy(true);
    setError(null);
    const r = await api.removeNode(n.node);
    setBusy(false);
    if (r.ok) setConfirm(false);
    else setError(r.failure.error === "not_allowed" ? r.failure.message : `${n.name} was not removed. Try again.`);
  };
  return (
    <>
      <div class="chips">
        <button type="button" class="btn danger small-btn" data-testid="machine-remove" disabled={readOnly} onClick={() => show(true)}>
          Remove machine
        </button>
      </div>
      {confirm && (
        <div class="sheet" role="dialog" aria-label="Remove machine">
          <p>
            Remove <strong>{n.name}</strong>? It loses access at once.
          </p>
          {n.live_sessions > 0 && (
            <p>{n.live_sessions === 1 ? "1 running agent stops, and work it has not sent back is lost." : `${n.live_sessions} running agents stop, and work they have not sent back is lost.`}</p>
          )}
          {n.home && <p class="form-error">This is your home machine. Importing and copying whole projects stops until you add a new machine.</p>}
          <p class="muted small">Files and keys already on that machine stay there. To use it again, add it with a new code.</p>
          {error && (
            <p class="form-error" role="alert">
              {error}
            </p>
          )}
          <button type="button" class="btn danger wide" data-testid="machine-remove-confirm" disabled={busy || readOnly} onClick={remove}>
            Remove {n.name}
          </button>
          <button type="button" class="btn secondary wide" onClick={() => show(false)}>
            Keep it
          </button>
        </div>
      )}
    </>
  );
}

function Machine({ n, nav }: { n: NodeView; nav: Navigate }) {
  const can = useCan();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const logins = machineLogins(n);
  const workspaces = n.capabilities.workspaces ?? [{ provider: "git-worktree", ready: true, detail: null }];
  return (
    <li
      class="machine-card machine"
      id={`machine-${n.node}`}
      data-testid="machine"
      data-node={n.node}
      data-name={n.name}
      data-online={String(n.online)}
      data-cp={n.cp ?? ""}
      data-harnesses={n.capabilities.harnesses.filter((h) => h.state === "ready").map((h) => h.id).join(",")}
      data-workspaces={workspaces.filter((w) => w.ready).map((w) => w.provider).join(",")}
      data-live={n.live_sessions}
    >
      <button type="button" class="machine-head" data-testid="machine-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class={`dot ${n.online ? "on" : ""}`} />
        <span class="machine-name">{n.name}</span>
        {n.home && <span class="tag">home</span>}
        {(n.capabilities.features ?? []).includes("cloudflare_compute") && <span class="pill" data-testid="machine-cloudflare" title="Runs in a container on your Cloudflare account">Cloudflare</span>}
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
      {n.home && (
        <span class="muted small" data-testid="machine-home">
          The only machine that can import and copy whole projects.
        </span>
      )}
      <div class="chips">
        {n.capabilities.harnesses.map((h) => {
          const view = harnessView(h);
          return (
            <span key={h.id} class={`chip mono ${view === "ready" ? "" : "dim"}`} data-testid="harness-chip" data-harness={h.id} data-view={view} title={h.detail ?? HARNESS_VIEW_LABEL[view]}>
              {HARNESS_NAMES[h.id] ?? h.id}
              {view !== "ready" && <span class="chip-note"> · {HARNESS_VIEW_LABEL[view]}</span>}
            </span>
          );
        })}
      </div>
      <div class="chips">
        {workspaces.map((w) => (
          <button key={w.provider} type="button" class={`chip mono control-compact ${w.ready ? "" : "dim"}`} data-testid="machine-workspace" data-provider={w.provider} onClick={() => setDetail(detail === w.provider ? null : w.provider)}>
            {w.provider}
          </button>
        ))}
      </div>
      {logins.map((l) => (
        <Login key={`${l.provider}:${l.state}`} n={n} l={l} />
      ))}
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
      {open && can("act") && <Remove n={n} />}
    </li>
  );
}

export function Machines({ nav }: { nav: Navigate }) {
  const { value: nodes } = usePoll<NodeView[]>(() => api.nodes(), []);
  return (
    <main class="list machines-page" data-testid="machines">
      <header class="topbar">
        <h1>Machines</h1>
        <button type="button" class="btn secondary small-btn push" data-testid="open-machine-pairing" onClick={() => nav("/settings")}>Add a machine</button>
      </header>
      <Tabs nav={nav} at="machines" />
      {nodes === null ? (
        <p class="muted pad">Loading</p>
      ) : nodes.length === 0 ? (
        <p class="muted pad">No machine is paired.</p>
      ) : (
        <div class="machines-body"><p class="muted">Run agents on any paired machine. Open a card to see its active agents.</p><MachineCards nodes={nodes} nav={nav} /></div>
      )}
    </main>
  );
}

export function MachineCards({ nodes, nav }: { nodes: NodeView[]; nav: Navigate }) {
  return <ul class="machine-grid" aria-label="Machines">{nodes.map((n) => <Machine key={n.node} n={n} nav={nav} />)}</ul>;
}
