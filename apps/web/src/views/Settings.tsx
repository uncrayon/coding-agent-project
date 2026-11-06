import type { ApprovalModel, AuthMode, GatewayModel, NodeView } from "@alethio/protocol";
import { useState } from "preact/hooks";
import { api } from "../api.ts";
import type { Navigate } from "../main.tsx";
import { useReplication } from "../poll.ts";
import { useDirectory } from "./SessionList.tsx";
import { harnessView, HARNESS_VIEW_LABEL, useViewOnly, type Harness } from "../scope.ts";

const APPROVAL: Record<ApprovalModel, string> = {
  per_tool: "asks per tool",
  escalation_only: "asks on sandbox escalation",
  none: "runs tools without asking",
};

const AUTH: Record<AuthMode, string> = {
  gateway_api_key: "API key through the gateway",
  harness_login: "its own login",
};

/** Dollars per 1M tokens from nano-USD per 1M, without trailing zeros: 150_000_000 is "0.15". */
const perMillion = (nanousd: number) => `$${(nanousd / 1e9).toFixed(6).replace(/\.?0+$/, "")}`;

function price(m: GatewayModel): string {
  if (!m.price) return "no price";
  const p = `${perMillion(m.price.input_cache_miss_nanousd_per_mtok)} in, ${perMillion(m.price.output_nanousd_per_mtok)} out per 1M`;
  return m.price.tiered ? `${p}, peak/off-peak` : p;
}

function HarnessRow({ h }: { h: Harness }) {
  const view = harnessView(h);
  return (
    <li class="setting-row" data-testid="harness-row" data-harness={h.id} data-state={h.state}>
      <div class="setting-head">
        <span class="mono">{h.id}</span>
        <span class="pill" data-testid="harness-chip" data-harness={h.id} data-view={view} data-state={view === "starting" || view === "retrying" ? "running" : h.state}>
          {HARNESS_VIEW_LABEL[view]}
        </span>
      </div>
      {h.state !== "not_installed" && (
        <span class="mono muted small">
          {h.version} · adapter {h.adapter_version}
        </span>
      )}
      <span class="muted small">
        {APPROVAL[h.approval_model]}; {AUTH[h.auth]}
      </span>
      {view === "retrying" && h.probe?.next_at && <span class="muted small">next try {new Date(h.probe.next_at).toLocaleTimeString()}</span>}
      {h.state !== "ready" && h.detail && <span class="muted small detail">{h.detail}</span>}
    </li>
  );
}

function ModelRow({ m }: { m: GatewayModel }) {
  return (
    <li class="setting-row" data-testid="model-row" data-model={m.id} data-available={String(m.available)}>
      <div class="setting-head">
        <span class="mono">{m.id}</span>
        <span class="pill" data-state={m.available ? "ready" : "not_installed"}>
          {m.available ? "available" : "no key"}
        </span>
      </div>
      <span class="muted small">
        {m.provider} · {price(m)}
      </span>
    </li>
  );
}

function NodeSection({ n }: { n: NodeView }) {
  return (
    <section class="settings-node" data-testid="settings-node" data-node={n.node}>
      <h2 class="settings-node-head">
        <span class={`dot ${n.online ? "on" : ""}`} />
        {n.name}
        <span class="muted small">{n.online ? "online" : "offline"}</span>
      </h2>
      <h3 class="settings-sub">Harnesses</h3>
      <ul class="rows">
        {n.capabilities.harnesses.map((h) => (
          <HarnessRow key={h.id} h={h} />
        ))}
      </ul>
      <h3 class="settings-sub">Gateway models</h3>
      {n.capabilities.gateway.models.length === 0 ? (
        <p class="muted small pad">This node reports no gateway models.</p>
      ) : (
        <ul class="rows">
          {n.capabilities.gateway.models.map((m) => (
            <ModelRow key={m.id} m={m} />
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * Links that carry this device elsewhere: a single-use login link per deployment of the set
 * (§1.11), and a pairing link for another device (carry-over a). Minted on tap, shown once.
 */
function Links({ nav }: { nav: Navigate }) {
  const { status, readOnly } = useReplication();
  const [links, setLinks] = useState<Record<string, string>>({});
  const [pairLink, setPairLink] = useState<string | null>(null);
  const mint = async (cp: string) => {
    const r = await api.link(cp);
    if (r.ok) setLinks({ ...links, [cp]: r.value.link });
  };
  const pair = async () => {
    const r = await api.pairLink();
    if (r.ok && typeof r.body?.link === "string") setPairLink(`${location.origin}/${r.body.link}`);
  };
  return (
    <section class="settings-node" data-testid="settings-links">
      {status && (
        <>
          <h3 class="settings-sub">Open on another deployment</h3>
          <ul class="rows">
            {status.deployments.map((d) => (
              <li key={d.cp.cp} class="setting-row" data-testid="login-link" data-cp={d.cp.cp}>
                <div class="setting-head">
                  <span class="mono">{d.cp.cp}</span>
                  <button class="btn secondary small-btn" data-testid="mint-login-link" data-cp={d.cp.cp} onClick={() => void mint(d.cp.cp)}>
                    Link
                  </button>
                </div>
                {links[d.cp.cp] !== undefined && (
                  <a class="mono small detail" data-testid="login-link-url" href={links[d.cp.cp]!}>
                    {links[d.cp.cp]}
                  </a>
                )}
              </li>
            ))}
          </ul>
          <button class="btn ghost" data-testid="open-replication" onClick={() => nav("/replication")}>
            Replication
          </button>
        </>
      )}
      <h3 class="settings-sub">Pair another device</h3>
      <div class="setting-row">
        <button class="btn secondary" data-testid="mint-pair-link" disabled={readOnly} onClick={() => void pair()}>
          Pairing link
        </button>
        {pairLink && (
          <a class="mono small detail" data-testid="pair-link" href={pairLink}>
            {pairLink}
          </a>
        )}
      </div>
    </section>
  );
}

export function Settings({ nav }: { nav: Navigate }) {
  const { nodes } = useDirectory();
  const viewOnly = useViewOnly();
  return (
    <main class="list" data-testid="settings">
      <header class="topbar">
        <button class="btn ghost" aria-label="Back to sessions" onClick={() => nav("/")}>
          ‹
        </button>
        <h1>Harnesses & models</h1>
      </header>
      {nodes === null ? (
        <p class="muted pad">Loading</p>
      ) : nodes.length === 0 ? (
        <p class="muted pad">No node is paired.</p>
      ) : (
        nodes.map((n) => <NodeSection key={n.node} n={n} />)
      )}
      {!viewOnly && <Links nav={nav} />}
    </main>
  );
}
