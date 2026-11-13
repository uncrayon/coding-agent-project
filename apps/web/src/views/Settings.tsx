import { applyTheme, readTheme, type Theme } from "../theme.ts";
import type { ApprovalModel, AuthMode, HarnessId, NodeView } from "@alethio/protocol";
import { useEffect, useState } from "preact/hooks";
import { api } from "../api.ts";
import { transport } from "../transport.ts";
import { openDesktopSettings, type NativeSettingsPage } from "../desktop-settings.ts";
import { MachineCards } from "./Machines.tsx";
import { STATE_WORDS, label } from "../logins.ts";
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

const HARNESS_NAMES: Record<string, { name: string; plate: string }> = {
  "claude-code": { name: "Claude Code", plate: "CC" }, codex: { name: "Codex", plate: "CX" },
  pi: { name: "Pi", plate: "PI" }, dsh: { name: "DeepSeek Harness", plate: "DS" }, opencode: { name: "OpenCode", plate: "OC" },
};
type HarnessInstallation = { node: NodeView; harness: Harness };

function HarnessTable({ nodes }: { nodes: NodeView[] }) {
  const installations = new Map<HarnessId, HarnessInstallation[]>();
  for (const node of nodes) for (const harness of node.capabilities.harnesses) {
    const group = installations.get(harness.id) ?? [];
    group.push({ node, harness });
    installations.set(harness.id, group);
  }
  return <div class="harness-table-wrap">
    <table class="harness-table" aria-label="Harnesses and models">
      <thead><tr><th scope="col">Harness</th><th scope="col">Login</th><th scope="col">Models</th><th scope="col">On machines</th></tr></thead>
      <tbody>{[...installations].map(([id, group]) => {
        const first = group.find(({ harness }) => harness.state === "ready") ?? group[0];
        if (!first) return null;
        const h = first.harness;
        const view = harnessView(h);
        const models = [...new Set(group.flatMap(({ harness }) => [...harness.models, ...(harness.logins ?? []).flatMap((l) => l.models)]))];
        const offers = group.flatMap(({ node, harness }) => (harness.logins ?? []).map((offer) => ({ node, offer })));
        const identity = HARNESS_NAMES[id] ?? { name: id, plate: id.slice(0, 2).toUpperCase() };
        return <tr key={id} data-testid="harness-row" data-harness={id} data-state={h.state}>
          <th scope="row"><span class="harness-identity"><span class="harness-plate">{identity.plate}</span>{identity.name}</span><span class="mono muted small">{h.state === "not_installed" ? "Not installed" : `${h.version} · adapter ${h.adapter_version}`}</span><span class="muted small">{APPROVAL[h.approval_model]}</span></th>
          <td><span class="pill" data-testid="harness-chip" data-harness={h.id} data-view={view} data-state={view === "starting" || view === "retrying" ? "running" : h.state}>{HARNESS_VIEW_LABEL[view]}</span><span class="muted small">{AUTH[h.auth]}</span>
            {offers.map(({ node, offer }) => <span key={`${node.node}:${offer.provider}`} class="muted small">{label(offer.provider, "title")} · {STATE_WORDS[offer.state]} on {node.name}</span>)}
            {view === "retrying" && h.probe?.next_at && <span class="muted small">Next try {new Date(h.probe.next_at).toLocaleTimeString()}</span>}
            {h.state !== "ready" && h.detail && <span class="muted small detail">{h.detail}</span>}
          </td>
          <td><div class="settings-models">{models.length ? models.map((model) => <span key={model} class="mono">{model}</span>) : <span class="muted small">No models reported</span>}</div></td>
          <td>{group.map(({ node, harness }) => <span key={node.node} class="settings-installation"><span class={`dot ${node.online ? "on" : ""}`} /><a href={`#machine-${node.node}`}>{node.name}</a><span class="muted small">{HARNESS_VIEW_LABEL[harnessView(harness)]}</span></span>)}</td>
        </tr>;
      })}</tbody>
    </table>
    <div class="settings-keys"><span class="settings-eyebrow">API keys</span>
      {[...new Set(nodes.flatMap((n) => n.capabilities.gateway.models.map((m) => m.provider)))].map((provider) => {
        const ready = nodes.filter((n) => n.capabilities.gateway.models.some((m) => m.provider === provider && m.available));
        return <span key={provider}>{provider}<span class="muted">{ready.length ? ` · configured on ${ready.map((n) => n.name).join(", ")}` : " · not set"}</span></span>;
      })}
      <span class="muted small">Keys stay on each machine and are used by its model gateway.</span>
    </div>
  </div>;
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
  ["desktop", "Desktop", "Enter the code in the other computer's Settings under Phone & access."],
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

const SETTINGS_SECTIONS = [
  ["general", "General"],["harnesses", "Harnesses & models"], ["machines", "Machines"], ["permissions", "Permissions & approvals"], ["pairing", "Pairing & replication"]] as const;

export function Settings({ nav }: { nav: Navigate }) {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const { nodes } = useDirectory();
  const can = useCan();
  const native = transport() === "desktop";
  const [section, setSection] = useState<string>(() => SETTINGS_SECTIONS.some(([id]) => id === location.hash.slice(1)) ? location.hash.slice(1) : "harnesses");
  const [nativeError, setNativeError] = useState<string | null>(null);
  const openNative = async (page: NativeSettingsPage = "connections") => {
    setNativeError(null);
    try { await openDesktopSettings(page); }
    catch (error) { setNativeError(error instanceof Error ? error.message : "Could not open Settings."); }
  };
  useEffect(() => {
    if (native && !location.hash) void openNative();
  }, []);
  useEffect(() => {
    if (native || location.hash) document.getElementById(section)?.scrollIntoView({ block: "start" });
  }, [native, section]);
  const sections = native ? [["machines", "Machines"], ["permissions", "Permissions"], ["general", "Appearance"]] as const : SETTINGS_SECTIONS;
  return <div class="settings-layout" data-testid="settings">
    <nav class="settings-navigation" aria-label="Settings">
      <button class="settings-back" aria-label="Back to sessions" onClick={() => nav("/")}>‹ Back to sessions</button>
      <span class="settings-eyebrow">Settings</span>
      {native && ([['connections', 'Connections'], ['computer', 'This computer'], ['access', 'Phone & access']] satisfies [NativeSettingsPage, string][]).map(([page, title]) => <button class="settings-native-link" data-testid="settings-nav" key={page} onClick={() => void openNative(page)}>{title}</button>)}
      {sections.map(([id, title]) => <a key={id} href={`#${id}`} data-testid="settings-nav" data-section={id} aria-current={section === id || native && section === "pairing" && id === "machines" ? "page" : undefined} onClick={(e) => {
        e.preventDefault(); setSection(id); document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
      }}>{native && id === "general" ? "Appearance" : native && id === "permissions" ? "Permissions" : title}</a>)}
    </nav>
    <main class="settings-content">
      {nativeError && <p class="form-error" role="alert">{nativeError}</p>}

      <section id="harnesses" class="settings-section" hidden={native && section !== "harnesses"}><div class="settings-heading"><h1>Harnesses & models</h1><p class="muted">{document.title} finds the harnesses installed on each machine. Provider keys and plan logins stay on that machine. One ChatGPT login serves its supported harnesses through the local broker.</p></div>
        {nodes === null ? <p class="muted" role="status">Loading your harnesses…</p> : nodes.length === 0 ? <p class="muted">No machine is paired. Pair one below to see its harnesses and models.</p> : <HarnessTable nodes={nodes} />}
      </section>
      <section id="machines" class="settings-section" hidden={native && section !== "machines"}><div class="settings-heading"><h2>Machines</h2><p class="muted">Machines run the agents. Sessions live in the control plane, so their recorded work stays available when a machine goes offline.</p></div>
        {nodes && nodes.length > 0 && <MachineCards nodes={nodes} nav={nav} />}{nodes?.length === 0 && <p class="muted">No machine is paired.</p>}
        <a class="settings-inline-link" href="#pairing" data-testid="settings-add-machine" onClick={(e) => { e.preventDefault(); setSection("pairing"); document.getElementById("pairing")?.scrollIntoView({ behavior: "smooth", block: "start" }); }}>Add a machine ›</a>
      </section>
      <section id="permissions" class="settings-section" hidden={native && section !== "permissions"}><div class="settings-heading"><h2>Permissions & approvals</h2><p class="muted">Choose where permission requests can be answered.</p></div><Approvals /></section>
      <section id="pairing" class="settings-section" hidden={native && section !== "pairing"}><div class="settings-heading"><h2>Pairing & replication</h2><p class="muted">Connect another device or open a copy of your control plane.</p></div>{can("grant") ? <PairAnother /> : <p class="muted">Pair new devices from a device with pairing permission.</p>}{can("act") && <Links nav={nav} />}</section>
      <section id="general" class="settings-section" hidden={native && section !== "general"}><div class="settings-heading"><h2>{native ? "Appearance" : "General"}</h2><p class="muted">Make the app comfortable to work in.</p></div><label class="setting-row">Appearance<select aria-label="Appearance" value={theme} onChange={(e) => { const t = e.currentTarget.value; if (t === "dark" || t === "light" || t === "system") { setTheme(t); applyTheme(t); } }}><option value="dark">Dark</option><option value="light">Light</option><option value="system">Follow system</option></select></label></section>
    </main>
  </div>;
}
