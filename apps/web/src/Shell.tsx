import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { SessionSummary } from "@alethio/protocol";
import type { Navigate, Route } from "./main.tsx";
import { ulidOf } from "./api.ts";
import { sessionRoots, useDirectory } from "./directory.tsx";
import { relTime } from "./format.ts";
import { usd } from "./spend.ts";
import { useCan } from "./scope.ts";

export const HARNESS_NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", pi: "Pi", dsh: "DeepSeek Harness", opencode: "OpenCode" };
const PLATES: Record<string, string> = { "claude-code": "CC", codex: "CX", pi: "PI", dsh: "DS", opencode: "OC" };
export function HarnessPlate({ harness }: { harness: string }) {
  return <span class="harness-plate" title={HARNESS_NAMES[harness] ?? harness}>{PLATES[harness] ?? harness.slice(0, 2).toUpperCase()}</span>;
}
export function StatusGlyph({ state }: { state: SessionSummary["state"] }) {
  const glyph = state === "awaiting_approval" ? "◆" : state === "done" ? "✓" : state === "failed" ? "×" : state === "cancelled" ? "⊘" : state === "running" || state === "starting" ? "◌" : "○";
  return <span class="status-glyph" data-state={state} aria-label={state.replaceAll("_", " ")}>{glyph}</span>;
}

export function Shell({ route, nav, children }: { route: Route; nav: Navigate; children: ComponentChildren }) {
  const { sessions, nodes, pendingInbox } = useDirectory();
  const pendingCount = pendingInbox?.length;
  const inboxLabel = pendingCount === undefined ? "Inbox" : `Inbox, ${pendingCount} pending notification${pendingCount === 1 ? "" : "s"}`;
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState(false);
  const [mobile, setMobile] = useState(() => matchMedia("(max-width: 899.98px)").matches);
  const drawer = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const query = matchMedia("(max-width: 899.98px)");
    const change = () => { setMobile(query.matches); if (!query.matches) setMenu(false); };
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  useLayoutEffect(() => {
    if (!mobile || !menu) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const controls = () => [...(drawer.current?.querySelectorAll<HTMLElement>('a[href],button:not(:disabled),input:not(:disabled),[tabindex="0"]') ?? [])];
    controls()[0]?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const choices = controls();
      const first = choices[0], last = choices.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    addEventListener("keydown", trap);
    return () => {
      document.body.style.overflow = previousOverflow;
      removeEventListener("keydown", trap);
      menuButton.current?.focus();
    };
  }, [mobile, menu]);
  const high = route.name === "high" || route.name === "high-session";
  const acts = useCan()("act");
  const rows = sessionRoots(sessions ?? []).filter(({ s }) => s.title.toLowerCase().includes(query.toLowerCase()));
  const groups = [
    { title: high ? "NEEDS YOU" : "WAITING ON YOU", rows: rows.filter((r) => r.approvals > 0) },
    { title: high ? "IN PROGRESS" : "ACTIVE", rows: rows.filter((r) => !r.approvals && !["done", "failed", "cancelled"].includes(r.s.state)) },
    { title: high ? "FINISHED" : "EARLIER", rows: rows.filter((r) => !r.approvals && ["done", "failed", "cancelled"].includes(r.s.state)) },
  ];
  const go = (path: string) => { setMenu(false); nav(path); };
  const selected = "ulid" in route ? route.ulid : null;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n" && acts) { e.preventDefault(); go(high ? "/high" : "/new"); }
      if (e.key === "Escape") setMenu(false);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [acts, high]);
  return <div class={`app-shell route-${route.name} ${menu ? "navigation-open" : ""} ${route.name === "settings" ? "settings-route" : ""}`}>
    <a class="skip-link" href="#main-content" onClick={(event) => { event.preventDefault(); content.current?.focus(); }}>Skip to content</a>
    <button ref={menuButton} class="mobile-menu btn ghost" aria-label="Open navigation" aria-expanded={menu} aria-controls="sessions-drawer" onClick={() => setMenu(!menu)}>☰</button>
    {menu && <button class="navigation-scrim" aria-label="Close navigation" onClick={() => setMenu(false)} />}
    <aside ref={drawer} id="sessions-drawer" class="app-sidebar" aria-label="Sessions navigation" inert={mobile && !menu} aria-hidden={mobile && !menu ? true : undefined}>
      {mobile && menu && <button class="sidebar-close btn secondary" onClick={() => setMenu(false)}>Close navigation</button>}
      <div class="sidebar-brand"><a href="/" onClick={(e) => { e.preventDefault(); go("/"); }}>{document.title}</a><div class="mode-switch" aria-label="Experience">
        <button aria-pressed={!high} onClick={() => go(selected ? `/s/${selected}` : "/new")}>Low level</button>
        <button aria-pressed={high} onClick={() => go(selected ? `/high/s/${selected}` : "/high")}>High level</button>
      </div></div>
      {acts && <button class="sidebar-new btn secondary" data-testid="sidebar-new-task" onClick={() => go(high ? "/high" : "/new")}>New task <kbd>⌘N</kbd></button>}
      <input class="session-search" type="search" aria-label={high ? "Search tasks" : "Search sessions"} placeholder={high ? "Search tasks" : "Search sessions"} value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
      <div class="sidebar-sessions">
        {sessions === null && <p class="muted pad">Loading sessions…</p>}
        {groups.map((group) => group.rows.length > 0 && <section key={group.title}><h2 class="group-label">{group.title}</h2>{group.rows.map(({ s, approvals, spend }) => <a key={s.session} class="sidebar-session" href={high ? `/high/s/${ulidOf(s.session)}` : `/s/${ulidOf(s.session)}`} aria-current={selected === ulidOf(s.session) ? "page" : undefined} onClick={(e) => { e.preventDefault(); go(high ? `/high/s/${ulidOf(s.session)}` : `/s/${ulidOf(s.session)}`); }}>
          <StatusGlyph state={approvals ? "awaiting_approval" : s.state} /><span class="sidebar-session-title">{s.title || "Untitled task"}</span><time>{relTime(s.updated_at)}</time>
          <span class="sidebar-session-meta">{!high && <HarnessPlate harness={s.harness} />}{approvals > 0 && <span class="approval-count">{approvals} {high ? "decision" : "approval"}{approvals === 1 ? "" : "s"}</span>}<span class="truncate">{nodes?.find((n) => n.node === s.node)?.name ?? "machine"}</span><span class="session-cost">{s.source?.kind === "login" ? "Plan" : usd(spend)}</span></span>
        </a>)}</section>)}
        {sessions && rows.length === 0 && <p class="muted pad">{query ? "No matching sessions." : "Your tasks will appear here."}</p>}
      </div>
      <div class="sidebar-machines">
        {nodes?.map((n) => <a key={n.node} href="/machines" onClick={(e) => { e.preventDefault(); go("/machines"); }}><span class={`dot ${n.online ? "on" : ""}`} /><span class="truncate">{n.name}</span><span class="mono">{n.online ? n.live_sessions ? `${n.live_sessions} running` : "online" : `offline ${relTime(n.last_seen)}`}</span></a>)}
        <div class="sidebar-actions">
          <a class="sidebar-action" href="/inbox" aria-label={inboxLabel} title={inboxLabel} aria-current={route.name === "inbox" ? "page" : undefined} onClick={(e) => { e.preventDefault(); go("/inbox"); }}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 6 9 7 9-7" /></svg>
            {pendingCount !== undefined && pendingCount > 0 && <span class="sidebar-inbox-count" aria-hidden="true">{pendingCount > 99 ? "99+" : pendingCount}</span>}
          </a>
          <a class="sidebar-action" href="/settings" aria-label="Settings" title="Settings" aria-current={route.name === "settings" ? "page" : undefined} onClick={(e) => { e.preventDefault(); go("/settings"); }}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 3-1 3-3 1-2 3 2 2-1 3 3 2 1 3h4l1-3 3-1 2-3-2-2 1-3-3-2-1-3z" /><circle cx="11" cy="11" r="3" /></svg>
          </a>
        </div>
      </div>
    </aside>
    <div ref={content} id="main-content" class="app-content" tabIndex={-1} inert={mobile && menu}>{children}</div>
  </div>;
}
