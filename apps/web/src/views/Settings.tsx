import type { ApprovalModel, AuthMode, GatewayModel, HarnessInfo, NodeSummaryM2 } from "../../../control-plane/src/pending-protocol.ts";
import type { Navigate } from "../main.tsx";
import { useDirectory } from "./SessionList.tsx";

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

function HarnessRow({ h }: { h: HarnessInfo }) {
  return (
    <li class="setting-row" data-testid="harness-row" data-harness={h.id} data-state={h.state}>
      <div class="setting-head">
        <span class="mono">{h.id}</span>
        <span class="pill" data-state={h.state}>
          {h.state.replace("_", " ")}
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

function NodeSection({ n }: { n: NodeSummaryM2 }) {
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

export function Settings({ nav }: { nav: Navigate }) {
  const { nodes } = useDirectory();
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
    </main>
  );
}
