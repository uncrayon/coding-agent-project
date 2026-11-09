// Replication (docs/M4-PLAN.md §4.3): this copy's role, the primary, each deployment's lag, the
// hand-off in progress; a planned hand-off from the primary and a force-promote on the sync
// replica, each behind a confirm that needs a second tap.
import type { DeploymentStatus, ReplicationStatus } from "@alethio/protocol";
import { useState } from "preact/hooks";
import { api, requestId } from "../api.ts";
import { relTime } from "../format.ts";
import type { Navigate } from "../main.tsx";
import { useReplication } from "../poll.ts";
import { useCan } from "../scope.ts";

/** Commands a deposed primary parked and cannot re-send (method and key, never arguments). */

type Confirm = { kind: "handoff"; to: string; lag: number } | { kind: "force"; lag: number };

function DeploymentRow({ d, status, onHandoff, onSync }: { d: DeploymentStatus; status: ReplicationStatus; onHandoff: (d: DeploymentStatus) => void; onSync: (cp: string) => void }) {
  const self = d.cp.cp === status.self.cp;
  const grants = useCan()("grant");
  // A hand-off fences and drains before the target assumes, so a replica that is behind can still take it.
  const canHandoff = grants && status.self.role === "primary" && !self && d.role === "replica" && !d.last_error && status.handoff === null;
  return (
    <li class="setting-row" data-testid="repl-deployment" data-cp={d.cp.cp} data-role={d.role} data-lag={d.lag_entries} data-sync={String(d.cp.sync)}>
      <div class="setting-head">
        <span class="mono">
          {d.cp.cp}
          {self ? " (this copy)" : ""}
        </span>
        <span class="pill" data-state={d.role === "primary" ? "ready" : d.role === "replica" ? "running" : "not_installed"}>
          {d.role}
        </span>
        {d.cp.sync && <span class="tag">sync replica</span>}
      </div>
      <span class="muted small mono">{d.cp.url}</span>
      <span class="muted small">
        {d.lag_entries} {d.lag_entries === 1 ? "entry" : "entries"} behind in {d.lagging_objects} {d.lagging_objects === 1 ? "object" : "objects"} · last contact {d.last_contact_at ? relTime(d.last_contact_at) : "never"}
      </span>
      {d.last_error && <span class="warn small">{d.last_error}</span>}
      {canHandoff && (
        <button class="btn secondary" data-testid="repl-handoff" data-to={d.cp.cp} onClick={() => onHandoff(d)}>
          Hand off to {d.cp.cp}
        </button>
      )}
      {status.claims_paused && !d.cp.sync && !self && d.role === "replica" && (
        <button class="btn secondary" data-testid="repl-make-sync" data-cp={d.cp.cp} onClick={() => onSync(d.cp.cp)}>
          Make {d.cp.cp} sync
        </button>
      )}
    </li>
  );
}

export function Replication({ nav }: { nav: Navigate }) {
  const { status } = useReplication();
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [crq] = useState(requestId);
  const can = useCan();
  const grants = can("grant");
  const acts = can("act");

  const go = async (c: Confirm) => {
    setError(null);
    const r = c.kind === "handoff" ? await api.handoff(c.to, `${crq}-handoff-${c.to}`) : await api.force(c.lag, `${crq}-force-${c.lag}`);
    setConfirm(null);
    if (!r.ok) setError(`${c.kind === "handoff" ? "Hand-off" : "Force-promote"} refused (${String(r.body?.error ?? r.status)}).`);
  };

  if (!status)
    return (
      <main class="list" data-testid="replication">
        <header class="topbar">
          <button class="btn ghost" aria-label="Back" onClick={() => nav("/settings")}>
            ‹
          </button>
          <h1>Replication</h1>
        </header>
        <p class="muted pad">{acts ? "This control plane is not replicated." : "Replication is shown on devices that can act."}</p>
      </main>
    );

  const me = status.deployments.find((d) => d.cp.cp === status.self.cp);
  const isSync = Boolean(me?.cp.sync) && status.self.role === "replica";
  const reissue = status.reissue;
  return (
    <main class="list" data-testid="replication">
      <header class="topbar">
        <button class="btn ghost" aria-label="Back" onClick={() => nav("/settings")}>
          ‹
        </button>
        <h1>Replication</h1>
      </header>
      <section class="pad" data-testid="repl-self" data-role={status.self.role} data-cp={status.self.cp} data-epoch={status.epoch}>
        <p>
          This copy is <strong>{status.self.cp}</strong>, the <strong>{status.self.role}</strong>, at epoch <span class="mono">{status.epoch}</span>.
        </p>
        <p class="muted small">{status.primary ? `The primary is ${status.primary.cp} (${status.primary.url}).` : "No primary is known."}</p>
        {status.handoff && (
          <p class="small" data-testid="repl-handoff-progress" data-phase={status.handoff.phase}>
            Handing off to {status.handoff.to}: {status.handoff.phase}, {status.handoff.remaining} objects left.
          </p>
        )}
        {status.claims_paused && (
          <p class="warn small" data-testid="repl-claims-paused">
            Claims paused: sync replica {status.claims_paused} unreachable.
          </p>
        )}
      </section>
      <ul class="rows">
        {status.deployments.map((d) => (
          <DeploymentRow key={d.cp.cp} d={d} status={status} onHandoff={(x) => setConfirm({ kind: "handoff", to: x.cp.cp, lag: x.lag_entries })} onSync={(cp) => void api.makeSync(cp)} />
        ))}
      </ul>
      {isSync && grants && (
        <div class="pad">
          <button class="btn danger wide" data-testid="repl-force" data-enabled={String(status.force.allowed)} disabled={!status.force.allowed} onClick={() => setConfirm({ kind: "force", lag: status.force.lag_entries })}>
            Force-promote this copy
          </button>
          {!status.force.allowed && <p class="muted small">Allowed once the primary has been silent for a while; it was last heard {Math.round(status.force.silent_ms / 1000)} s ago.</p>}
        </div>
      )}
      {reissue.length > 0 && (
        <section class="pad">
          <h3 class="settings-sub">Re-issue</h3>
          <ul class="rows">
            {reissue.map((r) => (
              <li key={`${r.method}/${r.key}`} class="setting-row" data-testid="repl-reissue" data-method={r.method}>
                <span class="mono">{r.method}</span>
                <span class="muted small mono">{r.key}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {error && (
        <p class="form-error pad" role="alert">
          {error}
        </p>
      )}
      {confirm && (
        <div class="scrim" onClick={(e) => e.target === e.currentTarget && setConfirm(null)}>
          <div class="sheet" data-testid="repl-confirm-sheet" data-kind={confirm.kind}>
            {confirm.kind === "handoff" ? (
              <p>
                Make <strong>{confirm.to}</strong> the primary? It is {confirm.lag} entries behind. Writes pause while every object moves, then continue there.
              </p>
            ) : (
              <p>
                Promote this copy while the primary is unreachable? It is {confirm.lag} entries behind. Writes the old primary accepted after its last contact will be re-sent and may reorder; tokens, credentials and pushes it accepted must be re-issued.
              </p>
            )}
            <button class="btn danger wide" data-testid="repl-confirm" onClick={() => void go(confirm)}>
              {confirm.kind === "handoff" ? `Hand off to ${confirm.to}` : "Force-promote"}
            </button>
            <button class="btn secondary wide" onClick={() => setConfirm(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </main>
  );
}
