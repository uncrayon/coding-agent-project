import { useEffect, useRef, useState } from "preact/hooks";
import type { SessionSummary } from "@alethio/protocol";
import { api } from "../api.ts";
import { sessionTitle } from "../format.ts";
import type { Navigate } from "../main.tsx";
import { usePoll } from "../poll.ts";
import { useSessionStream } from "../session-stream.ts";
import type { RawRow } from "../store.ts";

const TYPES = ["prompt", "model_call", "tool_call", "tool_result", "approval_request", "approval", "spawn", "validation", "workspace", "error"];
const eventTime = (value: string) => new Date(value).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3 });
const payload = (row: RawRow) => row.event.type === "unknown" ? row.event.payload.original_payload : row.event.payload;
const envelope = (row: RawRow) => row.event.type === "unknown" ? { ...row.event, type: row.type, payload: row.event.payload.original_payload } : row.event;

export function EventsScreen({ ulid, nav, onUnauthorized }: { ulid: string; nav: Navigate; onUnauthorized: () => void }) {
  const { state, session, ended, retry } = useSessionStream(ulid, onUnauthorized);
  const { value: sessions } = usePoll<SessionSummary[]>(() => api.sessions(), [ulid]);
  const summary = sessions?.find((s) => s.session === session);
  const title = sessionTitle(state.view, summary);
  const [type, setType] = useState("all");
  const [actor, setActor] = useState("all");
  const [search, setSearch] = useState("");
  const [follow, setFollow] = useState(true);
  const [pausedRows, setPausedRows] = useState<RawRow[]>([]);
  const rows = follow ? state.raw : pausedRows;
  const actors = [...new Set(rows.map((r) => r.actor))];
  const types = [...new Set([...TYPES, ...rows.map((r) => r.type)])];
  const query = search.trim().toLowerCase();
  const filtered = rows.filter((r) => (type === "all" || r.type === type) && (actor === "all" || r.actor === actor) && (!query || JSON.stringify(envelope(r)).toLowerCase().includes(query)));
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (follow && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [rows.length, follow]);
  const exportRows = () => {
    const url = URL.createObjectURL(new Blob([filtered.map((r) => JSON.stringify(envelope(r))).join("\n") + (filtered.length ? "\n" : "")], { type: "application/x-ndjson" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `alethio-${ulid}-events.jsonl`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <main class="events-screen" data-testid="events" data-last-seq={state.view.last_seq}>
      <header class="events-header">
        <div class="events-breadcrumb"><a href={`/s/${ulid}`} onClick={(e) => { e.preventDefault(); nav(`/s/${ulid}`); }}>{title}</a><span class="muted">/</span><h1>Events</h1></div>
        <label class="follow-live"><input type="checkbox" checked={follow} data-testid="events-follow" onChange={(e) => { if (!e.currentTarget.checked) setPausedRows(state.raw); setFollow(e.currentTarget.checked); }} />Follow live</label>
        <button class="btn secondary" data-testid="events-export" onClick={exportRows} disabled={filtered.length === 0}>Export JSONL</button>
      </header>
      <div class="events-filters">
        <span class="filter-label">TYPE</span>
        <div class="event-types" role="group" aria-label="Event type">
          {["all", ...types].map((t) => <button key={t} type="button" class="event-filter" data-testid="events-type" aria-pressed={type === t} onClick={() => setType(t)}>{t}</button>)}
        </div>
        <label class="event-actor"><span class="filter-label">ACTOR</span><select class="filter-field" aria-label="Actor" data-testid="events-actor" value={actor} onChange={(e) => setActor(e.currentTarget.value)}><option value="all">All actors ({actors.length})</option>{actors.map((a) => <option key={a} value={a}>{a}</option>)}</select></label>
        <input type="search" class="filter-field" aria-label="Filter payloads" data-testid="events-search" placeholder="Filter payloads" value={search} onInput={(e) => setSearch(e.currentTarget.value)} />
      </div>
      {ended && ended !== "unauthorized" && <p class="stream-error" role="alert">{ended === "unreachable" ? <>Can't reach the control plane. <button class="btn secondary" data-testid="events-retry" onClick={retry}>Retry</button></> : ended === "not_found" ? "Session not found." : "You cannot read this session."}</p>}
      {state.error && <p class="stream-error" role="alert">{state.error}</p>}
      <div class="events-scroll" ref={scroll}>
        <p class="events-explainer">The record. Every other view of this session is built from these events. Open a row to inspect its full envelope.</p>
        <div class="event-table">
          <div class="event-columns event-table-head"><span /><span>SEQ</span><span>TIME</span><span>ACTOR</span><span>TYPE</span><span>PAYLOAD</span></div>
          {filtered.map((row) => <details class={`event-detail event-type-${row.type}`} key={row.seq} data-testid="event-row" data-seq={row.seq} data-type={row.type}>
            <summary class="event-columns"><span class="event-twisty">›</span><span>{row.seq}</span><time dateTime={row.ts}>{eventTime(row.ts)}</time><span class="event-actor-name">{row.actor}</span><span class="event-type-name">{row.type}</span><code class="event-payload-preview">{JSON.stringify(payload(row))}</code></summary>
            <div class="event-envelope"><p class="mono muted">session={row.event.session} · epoch={row.event.epoch}{row.event.causation_id ? ` · causation=${row.event.causation_id}` : ""}</p><pre data-testid="event-envelope">{JSON.stringify(envelope(row), null, 2)}</pre></div>
          </details>)}
          {!filtered.length && <p class="events-empty">{state.view.last_seq === 0 && !ended ? "Waiting for events…" : "No events match these filters."}</p>}
        </div>
      </div>
      <footer class="session-statusbar"><span>{rows.length.toLocaleString()} events</span><span data-testid="events-count">{filtered.length.toLocaleString()} shown</span><span>epoch {state.raw.at(-1)?.event.epoch ?? "–"}</span><span class="session-event-count">{follow ? "Following live" : `Paused · ${Math.max(0, state.raw.length - pausedRows.length)} new`}</span></footer>
    </main>
  );
}
