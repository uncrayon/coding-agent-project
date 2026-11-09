// Polling while the page is visible (every view refreshes every 2 s, docs/M4-PLAN.md §4), and the
// deployment's replication status, which decides whether this copy takes writes.
import type { ReplicationStatus } from "@alethio/protocol";
import { useEffect, useState } from "preact/hooks";
import { api } from "./api.ts";
import { useCan } from "./scope.ts";

export const POLL_MS = 2000;

export function usePoll<T>(load: () => Promise<{ ok: true; value: T } | { ok: false; status: number }>, deps: unknown[]): { value: T | null; missing: boolean } {
  const [value, setValue] = useState<T | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (document.visibilityState === "visible") {
        const r = await load();
        if (!live) return;
        if (r.ok) setValue(r.value);
        else if (r.status === 404) {
          setMissing(true);
          return;
        }
      }
      if (live) timer = setTimeout(poll, POLL_MS);
    };
    const onVisible = () => {
      if (document.visibilityState !== "visible" || !live) return;
      clearTimeout(timer);
      void poll();
    };
    void poll();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, deps);
  return { value, missing };
}

let shared: ReplicationStatus | null = null;
const subscribers = new Set<(s: ReplicationStatus | null) => void>();
let polling = false;

/** One poll of `/api/replication` for every component that reads it. */
function pollReplication(): void {
  if (polling) return;
  polling = true;
  const tick = async () => {
    if (!subscribers.size) {
      polling = false;
      return;
    }
    if (document.visibilityState === "visible") {
      const r = await api.replication();
      if (r.ok || r.status === 404) {
        shared = r.ok ? r.value : null;
        for (const f of subscribers) f(shared);
      }
    }
    setTimeout(tick, POLL_MS);
  };
  void tick();
}

/**
 * This deployment's replication status, or null on a single deployment (the API answers 404 there)
 * and for a credential without `act`, which may not read it (M5.1 §1.2).
 * `readOnly` is true on any copy that is not the primary: new tasks, approvals and kills are off.
 */
export function useReplication(): { status: ReplicationStatus | null; readOnly: boolean } {
  const reads = useCan()("act");
  const [status, setStatus] = useState<ReplicationStatus | null>(reads ? shared : null);
  useEffect(() => {
    if (!reads) return;
    subscribers.add(setStatus);
    pollReplication();
    return () => void subscribers.delete(setStatus);
  }, []);
  return { status, readOnly: status !== null && status.self.role !== "primary" };
}
