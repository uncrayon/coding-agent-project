import { createContext, type ComponentChildren } from "preact";
import { useContext, useEffect, useState } from "preact/hooks";
import type { NodeView, SessionSummary } from "@alethio/protocol";
import { api } from "./api.ts";

interface Directory {
  sessions: SessionSummary[] | null;
  nodes: NodeView[] | null;
}
const Context = createContext<Directory>({ sessions: null, nodes: null });

export function DirectoryProvider({ children }: { children: ComponentChildren }) {
  const [directory, setDirectory] = useState<Directory>({ sessions: null, nodes: null });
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
  return <Context.Provider value={directory}>{children}</Context.Provider>;
}
export const useDirectory = () => useContext(Context);

export function sessionRoots(sessions: SessionSummary[]) {
  return sessions.filter((s) => !s.tree || s.tree.root === s.session).map((s) => {
    const members = sessions.filter((m) => (m.tree?.root ?? m.session) === s.session);
    return { s, agents: members.length, approvals: members.reduce((n, m) => n + m.pending_approvals, 0), spend: members.reduce((n, m) => n + m.spend_nanousd, 0) };
  });
}
