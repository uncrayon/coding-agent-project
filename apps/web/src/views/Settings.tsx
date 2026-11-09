import type { ApprovalModel, AuthMode, GatewayModel, NodeView } from "@alethio/protocol";
import { useEffect, useState } from "preact/hooks";
import { api } from "../api.ts";
import type { Navigate } from "../main.tsx";
import { useReplication } from "../poll.ts";
import { useDirectory } from "./SessionList.tsx";
import { harnessView, HARNESS_VIEW_LABEL, useAccess, useCan, type Harness } from "../scope.ts";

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

/** The per-user approval setting: a phone changes it, every other device reads it (M5.1 §1.1). */
function Approvals() {
  const can = useCan();
  const { refresh } = useAccess();
  const [on, setOn] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.settings().then((r) => r.ok && setOn(r.value.approvals_from_phone_only));
  }, []);
  const change = async (next: boolean) => {
    setError(null);
    const r = await api.putSettings({ approvals_from_phone_only: next });
    if (!r.ok) return setError(`Could not save (${typeof r.body?.error === "string" ? r.body.error : r.status || "network"}).`);
    setOn(next);
    refresh();
  };
  if (on === null) return null;
  return (
    <section class="settings-node" data-testid="settings-approvals">
      <h3 class="settings-sub">Approvals</h3>
      {can("settings") ? (
        <label class="setting-row check-row">
          <span class="setting-head">
            <input type="checkbox" data-testid="approvals-phone-only" checked={on} onChange={(e) => void change(e.currentTarget.checked)} />
            Approvals only from the phone
          </span>
          <span class="muted small">Your computers can start, message and stop sessions; approvals and new pairings need this phone.</span>
        </label>
      ) : (
        <p class="setting-row muted small" data-testid="approvals-phone-only-state" data-on={String(on)}>
          {on ? "Approvals only from the phone: on. Approve on your phone; it can turn this off." : "Approvals only from the phone: off. Approvals can be made here too."}
        </p>
      )}
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/** Login links to the other deployments of the set (M4 §1.11), minted on tap, shown once. */
function Links({ nav }: { nav: Navigate }) {
  const { status } = useReplication();
  const can = useCan();
  const [links, setLinks] = useState<Record<string, string>>({});
  const mint = async (cp: string) => {
    const r = await api.link(cp);
    if (r.ok) setLinks({ ...links, [cp]: r.value.link });
  };
  if (!status) return null;
  return (
    <section class="settings-node" data-testid="settings-links">
      {can("grant") && (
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
        </>
      )}
      <button class="btn ghost" data-testid="open-replication" onClick={() => nav("/replication")}>
        Replication
      </button>
    </section>
  );
}

type CodeKind = "device" | "node" | "desktop";
const CODE_KINDS: [CodeKind, string, string][] = [
  ["device", "Phone", "Open the link on the phone, or enter the code there."],
  ["node", "Machine", "Enter the code where the new machine's node asks for a pairing code."],
  ["desktop", "Desktop", "Enter the code in the desktop's setup window."],
];

/** A code for another phone, a machine or a desktop (`POST /api/pair/codes`), minted on tap, shown once. */
function PairAnother() {
  const { readOnly } = useReplication();
  const [kind, setKind] = useState<CodeKind>("device");
  const [minted, setMinted] = useState<{ kind: CodeKind; code: string; link: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mint = async () => {
    setError(null);
    const r = await api.pairCode(kind);
    if (r.ok && typeof r.body?.code === "string") setMinted({ kind, code: r.body.code, link: kind === "device" && typeof r.body.link === "string" ? `${location.origin}/${r.body.link}` : null });
    else setError(`Could not make a code (${typeof r.body?.error === "string" ? r.body.error : r.status || "network"}).`);
  };
  return (
    <section class="settings-node" data-testid="settings-pair">
      <h3 class="settings-sub">Pair another device</h3>
      <div class="setting-row">
        <div class="chips" role="radiogroup" aria-label="What to pair" data-testid="pair-kind">
          {CODE_KINDS.map(([k, label]) => (
            <button key={k} type="button" role="radio" class="chip pick" aria-checked={k === kind} data-value={k} onClick={() => {
                setKind(k);
                setMinted(null);
              }}>
              {label}
            </button>
          ))}
        </div>
        <span class="muted small">{CODE_KINDS.find(([k]) => k === kind)![2]}</span>
        <button class="btn secondary" data-testid="mint-pair-link" disabled={readOnly} onClick={() => void mint()}>
          Pairing code
        </button>
        {minted && (
          <span class="mono code-out" data-testid="pair-kind-code" data-kind={minted.kind}>
            {minted.code}
          </span>
        )}
        {minted?.link && (
          <a class="mono small detail" data-testid="pair-link" href={minted.link}>
            {minted.link}
          </a>
        )}
        {error && (
          <p class="form-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </section>
  );
}

export function Settings({ nav }: { nav: Navigate }) {
  const { nodes } = useDirectory();
  const can = useCan();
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
      <Approvals />
      {can("act") && <Links nav={nav} />}
      {can("grant") && <PairAnother />}
    </main>
  );
}
