import { appearance, type AppearanceChange } from "../appearance.ts";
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
type SettingsSection = typeof SETTINGS_SECTIONS[number][0];
const SECTION_INFO: Record<SettingsSection, { title: string; description: string }> = {
  general: { title: "Appearance", description: "Make the app comfortable to work in." },
  harnesses: { title: "Harnesses & models", description: "Provider keys and plan logins stay on each machine. One ChatGPT login serves its supported harnesses through the local broker." },
  machines: { title: "Machines", description: "Machines run the agents. Recorded work stays available when a machine goes offline." },
  permissions: { title: "Permissions", description: "Choose where permission requests can be answered." },
  pairing: { title: "Add a machine", description: "Connect another device or open a copy of your control plane." },
};
const isSection = (value: string): value is SettingsSection => SETTINGS_SECTIONS.some(([id]) => id === value);

type AppearanceSave = { kind: "idle" | "saving" | "saved" | "temporary" } | { kind: "error"; message: string };

function AppearanceControls() {
  const [value, setValue] = useState(appearance.current);
  const [save, setSave] = useState<AppearanceSave>({ kind: "idle" });
  const saving = save.kind === "saving";
  const change = async (change: AppearanceChange) => {
    if (saving) return;
    setSave({ kind: "saving" });
    try {
      const receipt = await appearance.change(change);
      setValue(receipt.value);
      setSave({ kind: receipt.kind });
    } catch (error) {
      setValue(appearance.current());
      setSave({ kind: "error", message: error instanceof Error ? error.message : "Could not save appearance. Try again." });
    }
  };
  const presets = [
    { value: "original", description: "Warm paper and strong ink." },
    { value: "quiet", description: "Muted surfaces with clear contrast." },
    { value: "low-light", description: "Dark surfaces for dim surroundings." },
  ] as const;
  const classic = value.style === "dark" || value.style === "light" || value.style === "system" ? value.style : "";
  const message = save.kind === "saving" ? "Saving appearance…" : save.kind === "saved" ? "Appearance saved." : save.kind === "temporary" ? "Applied for this visit. This browser could not save your preference." : save.kind === "idle" ? appearance.issue() : null;
  return <div class="appearance-controls" aria-busy={saving}>
    <fieldset class="appearance-presets" disabled={saving}>
      <legend>Appearance preset</legend>
      <div class="appearance-preset-options">
        {presets.map((preset) => <label class={`appearance-preset${value.style === preset.value ? " is-selected" : ""}`} key={preset.value}>
          <input type="radio" name="appearance-preset" aria-label={appearance.styles[preset.value].label} aria-describedby={`appearance-${preset.value}-description`} value={preset.value} checked={value.style === preset.value} onChange={() => void change({ kind: "style", style: preset.value })} />
          <span><strong>{appearance.styles[preset.value].label}</strong><span id={`appearance-${preset.value}-description`} class="appearance-description">{preset.description}</span></span>
        </label>)}
      </div>
    </fieldset>
    <label class="setting-row appearance-classic">Classic appearance<select class="form-field" aria-label="Classic appearance" value={classic} disabled={saving} onChange={(event) => { const style = event.currentTarget.value; if (appearance.isStyle(style)) void change({ kind: "style", style }); }}>
      <option value="" disabled>Choose a Classic appearance</option><option value="dark">Dark</option><option value="light">Light</option><option value="system">Follow system</option>
    </select></label>
    <p class="appearance-current">Current appearance: {appearance.styles[value.style].label}</p>
    <fieldset class="appearance-reading" disabled={saving}>
      <legend>Reading preferences</legend>
      <label class="setting-row">Text size<select class="form-field" aria-label="Text size" value={value.textSize} onChange={(event) => { const textSize = event.currentTarget.value; if (appearance.isTextSize(textSize)) void change({ kind: "textSize", textSize }); }}>
        {Object.entries(appearance.textSizes).map(([size, label]) => <option key={size} value={size}>{label}</option>)}
      </select></label>
      <label class="setting-row">Spacing<select class="form-field" aria-label="Spacing" value={value.spacing} onChange={(event) => { const spacing = event.currentTarget.value; if (appearance.isSpacing(spacing)) void change({ kind: "spacing", spacing }); }}>
        {Object.entries(appearance.spacings).map(([spacing, label]) => <option key={spacing} value={spacing}>{label}</option>)}
      </select></label>
    </fieldset>
    <div class="appearance-actions"><button class="btn secondary" disabled={saving} onClick={() => void change({ kind: "reset" })}>Reset appearance</button><p class="appearance-status" role="status">{message}</p></div>
    {save.kind === "error" && <p class="form-error" role="alert">{save.message}</p>}
  </div>;
}

export function Settings({ nav }: { nav: Navigate }) {
  const { nodes } = useDirectory();
  const can = useCan();
  const native = transport() === "desktop";
  const [section, setSection] = useState<SettingsSection>(() => { const hash = location.hash.slice(1); return isSection(hash) ? hash : native ? "machines" : "harnesses"; });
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
    if (!native && location.hash) document.getElementById(section)?.scrollIntoView({ block: "start" });
  }, [native, section]);
  const selectSection = (id: SettingsSection) => {
    setSection(id);
    if (native) {
      history.replaceState(null, "", appearance.path(`/settings#${id}`));
      document.querySelector(".settings-scroll")?.scrollTo({ top: 0 });
    } else document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const sections = native ? [["machines", "Machines"], ["permissions", "Permissions"], ["general", "Appearance"]] as const : SETTINGS_SECTIONS;
  const heading = (id: SettingsSection) => native ? null : <div class="settings-heading">{id === "harnesses" ? <h1>Harnesses &amp; models</h1> : <h2>{SETTINGS_SECTIONS.find(([key]) => key === id)?.[1]}</h2>}<p class="muted">{SECTION_INFO[id].description}</p></div>;
  const content = <>
    {nativeError && <p class="form-error" role="alert">{nativeError}</p>}
    <section id="harnesses" class="settings-section" hidden={native && section !== "harnesses"}>{heading("harnesses")}
      {nodes === null ? <p class="muted" role="status">Loading your harnesses…</p> : nodes.length === 0 ? <p class="muted">No machine is paired. Pair one below to see its harnesses and models.</p> : <HarnessTable nodes={nodes} />}
    </section>
    <section id="machines" class="settings-section" hidden={native && section !== "machines"}>{heading("machines")}
      {nodes && nodes.length > 0 && <MachineCards nodes={nodes} nav={nav} />}{nodes?.length === 0 && <p class="muted">No machine is paired.</p>}
      <a class="settings-inline-link" href="#pairing" data-testid="settings-add-machine" onClick={(e) => { e.preventDefault(); selectSection("pairing"); }}>Add a machine ›</a>
    </section>
    <section id="permissions" class={`settings-section${native ? " settings-card" : ""}`} hidden={native && section !== "permissions"}>{heading("permissions")}<Approvals /></section>
    <section id="pairing" class={`settings-section${native ? " settings-card" : ""}`} hidden={native && section !== "pairing"}>{heading("pairing")}{can("grant") ? <PairAnother /> : <p class="muted">Pair new devices from a device with pairing permission.</p>}{can("act") && <Links nav={nav} />}</section>
    <section id="general" class={`settings-section${native ? " settings-card" : ""}`} hidden={native && section !== "general"}>{heading("general")}<AppearanceControls /></section>
  </>;
  return <div class={native ? "settings-shell" : "settings-layout"} data-testid="settings">
    <nav class="settings-navigation" aria-label="Settings">
      {native && <div class="wordmark">{document.title}</div>}
      <button class={native ? "back" : "settings-back"} aria-label={native ? "Back to tasks" : "Back to sessions"} onClick={() => nav("/")}>{native ? "‹ Back to tasks" : "‹ Back to sessions"}</button>
      <p class={native ? "eyebrow" : "settings-eyebrow"}>Settings</p>
      {native && ([['connections', 'Connections'], ['computer', 'This computer'], ['access', 'Phone & access']] satisfies [NativeSettingsPage, string][]).map(([page, title]) => <button class="settings-native-link" data-testid="settings-nav" key={page} onClick={() => void openNative(page)}>{title}</button>)}
      {native && <div class="nav-divider" />}
      {sections.map(([id, title]) => <a key={id} href={`#${id}`} data-testid="settings-nav" data-section={id} aria-current={section === id || native && section === "pairing" && id === "machines" ? "page" : undefined} onClick={(e) => {
        e.preventDefault(); selectSection(id);
      }}>{title}</a>)}
      {native && <p class="navigation-note">Connections and keys stay on this computer.</p>}
    </nav>
    {native ? <main class="settings-main">
      <header class="settings-header"><div><p class="eyebrow">Settings</p><h1>{SECTION_INFO[section].title}</h1></div><p class="header-status" role="status">{nodes === null ? "Checking machines…" : `${nodes.filter((node) => node.online).length} ${nodes.filter((node) => node.online).length === 1 ? "machine" : "machines"} online`}</p></header>
      <div class="settings-scroll"><div class="settings-panel"><p class="page-intro">{SECTION_INFO[section].description}</p><div class="settings-panels">{content}</div></div></div>
      <footer class="settings-footer"><span>{document.title}</span><span>Settings on this computer</span></footer>
    </main> : <main class="settings-content">{content}</main>}
  </div>;
}
