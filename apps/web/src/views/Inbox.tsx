// Work items from GitHub sources (docs/M4-PLAN.md §4.5): newest first; Start opens New task with
// the comment as the prompt, Dismiss closes it. A webhook never starts a session by itself.
import type { WorkItem } from "@alethio/protocol";
import { useState } from "preact/hooks";
import { api } from "../api.ts";
import { relTime, safeHref } from "../format.ts";
import type { Navigate } from "../main.tsx";
import { usePoll, useReplication } from "../poll.ts";
import { setDraft } from "./NewTask.tsx";
import { Tabs } from "./SessionList.tsx";
import { useCan } from "../scope.ts";

export function Inbox({ nav }: { nav: Navigate }) {
  const { value: items } = usePoll<WorkItem[]>(() => api.workItems(), []);
  const { readOnly } = useReplication();
  const acts = useCan()("act");
  const [open, setOpen] = useState<string | null>(null);
  const [gone, setGone] = useState<Set<string>>(new Set());
  const shown = items?.filter((i) => i.state === "open" && !gone.has(i.id)) ?? null;
  return (
    <main class="list" data-testid="inbox">
      <header class="topbar">
        <h1>Inbox</h1>
      </header>
      <Tabs nav={nav} at="inbox" />
      {shown === null ? (
        <p class="muted pad">Loading</p>
      ) : shown.length === 0 ? (
        <p class="muted pad" data-testid="empty-inbox">
          Nothing waiting. A comment starting with a source's trigger lands here.
        </p>
      ) : (
        <ul class="rows">
          {shown.map((w) => (
            <li key={w.id} class="setting-row" data-testid="work-item" data-id={w.id} data-source={w.source} data-number={w.number}>
              <button type="button" class="machine-head" data-testid="work-item-open" aria-expanded={open === w.id} onClick={() => setOpen(open === w.id ? null : w.id)}>
                <span class="mono">
                  {w.repo}#{w.number}
                </span>
                <span class="muted small push">{relTime(w.created_at)}</span>
              </button>
              <span class="small">
                {w.author}: {w.body.split("\n")[0]}
              </span>
              {open === w.id && (
                <div class="card">
                  <p class="muted small">
                    {w.title} · {w.source}
                  </p>
                  <p class="work-body">{w.body}</p>
                  {safeHref(w.url) && (
                    <a class="small" href={safeHref(w.url)!} target="_blank" rel="noopener noreferrer">
                      Open on GitHub
                    </a>
                  )}
                  {acts && <div class="chips">
                    <button
                      class="btn primary"
                      data-testid="work-item-start"
                      disabled={readOnly}
                      onClick={() => {
                        setDraft(`${w.body}\n\n(From ${w.url})`);
                        nav("/new");
                      }}
                    >
                      Start
                    </button>
                    <button
                      class="btn secondary"
                      data-testid="work-item-dismiss"
                      disabled={readOnly}
                      onClick={async () => {
                        if ((await api.dismiss(w.id)).ok) setGone(new Set([...gone, w.id]));
                      }}
                    >
                      Dismiss
                    </button>
                  </div>}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
