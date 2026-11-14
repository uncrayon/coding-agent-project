import { createContext, type ComponentChildren } from "preact";
import { useContext, useEffect, useState } from "preact/hooks";
import type { NodeView, SessionSummary, WorkItem } from "@alethio/protocol";
import { api } from "./api.ts";
import { usePoll } from "./poll.ts";

interface Directory {
  sessions: SessionSummary[] | null;
  nodes: NodeView[] | null;
  pendingInbox: WorkItem[] | null;
  dismissWorkItem: (id: WorkItem["id"]) => Promise<boolean>;
}
const Context = createContext<Directory>({ sessions: null, nodes: null, pendingInbox: null, dismissWorkItem: async () => false });

export function DirectoryProvider({ children }: { children: ComponentChildren }) {
  const [directory, setDirectory] = useState<Pick<Directory, "sessions" | "nodes">>({ sessions: null, nodes: null });
  const { value: items } = usePoll(() => api.workItems(), []);
  const [dismissed, setDismissed] = useState<Set<WorkItem["id"]>>(new Set());
  const pendingInbox = items?.filter((item) => item.state === "open" && !dismissed.has(item.id)) ?? null;
  const dismissWorkItem = async (id: WorkItem["id"]) => {
    const result = await api.dismiss(id);
    if (result.ok) setDismissed((old) => new Set(old).add(id));
    return result.ok;
  };
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (document.visibilityState === "visible") {
        const [sessions, nodes] = await Promise.all([api.sessions(), api.nodes()]);
        if (!live) return;
        setDirectory((old) => ({ sessions: sessions.ok ? sessions.value : old.sessions, nodes: nodes.ok ? nodes.value : old.nodes }));
      }
      if (live) timer = setTimeout(poll, 3000);
    };
    const visible = () => { if (document.visibilityState === "visible") { clearTimeout(timer); void poll(); } };
    void poll();
    document.addEventListener("visibilitychange", visible);
    return () => { live = false; clearTimeout(timer); document.removeEventListener("visibilitychange", visible); };
  }, []);
  return <Context.Provider value={{ ...directory, pendingInbox, dismissWorkItem }}>{children}</Context.Provider>;
}
export const useDirectory = () => useContext(Context);

export function sessionRoots(sessions: SessionSummary[]) {
  return sessions.filter((s) => !s.tree || s.tree.root === s.session).map((s) => {
    const members = sessions.filter((m) => (m.tree?.root ?? m.session) === s.session);
    return { s, agents: members.length, approvals: members.reduce((n, m) => n + m.pending_approvals, 0), spend: members.reduce((n, m) => n + m.spend_nanousd, 0) };
  });
}
