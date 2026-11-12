import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "./api.ts";
import { endedReason, initialStream, openStream, streamUrl, type Stream, type StreamState } from "./store.ts";
import { pollSocket, STREAM_POLL_MS, transport } from "./transport.ts";
import type { Block, SessionId } from "@alethio/protocol";

export function hasStreamedAnswer(blocks: readonly Block[], resultIndex: number): boolean {
  for (let i = resultIndex - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b?.kind === "prompt" || b?.kind === "result") return false;
    if (b?.kind === "message" && b.channel === "answer" && b.text.trim()) return true;
  }
  return false;
}

interface SessionResource {
  state: StreamState;
  stream: Stream | null;
  listeners: Set<(state: StreamState) => void>;
  cleanup: ReturnType<typeof setTimeout> | null;
}

const sessions = new Map<string, SessionResource>();

function resourceFor(session: SessionId): SessionResource {
  const previous = sessions.get(session);
  if (previous) return previous;
  const resource: SessionResource = { state: initialStream(session), stream: null, listeners: new Set(), cleanup: null };
  sessions.set(session, resource);
  return resource;
}

export function useSessionStream(ulid: string, onUnauthorized: () => void) {
  const session = `session:${ulid}` as SessionId;
  const resource = resourceFor(session);
  const [state, setState] = useState(() => resource.state);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  useEffect(() => {
    if (resource.cleanup) clearTimeout(resource.cleanup);
    resource.cleanup = null;
    resource.listeners.add(setState);
    setState(resource.state);
    if (!resource.stream) {
      const polled = transport() === "desktop" ? { open: (url: string) => pollSocket(url, STREAM_POLL_MS, (after) => api.events(ulid, after)) } : {};
      resource.stream = openStream(session, (next) => {
        resource.state = next;
        for (const listener of resource.listeners) listener(next);
      }, { url: streamUrl(ulid), ...polled });
    }
    return () => {
      resource.listeners.delete(setState);
      if (!resource.listeners.size) resource.cleanup = setTimeout(() => {
        resource.stream?.close();
        sessions.delete(session);
      }, 250);
    };
  }, [ulid]);
  const current = state.view.session === session ? state : resource.state;
  const ended = endedReason(current.conn);
  useEffect(() => {
    if (ended === "unauthorized") unauthorized.current();
  }, [ended]);
  return { state: current, session, ended, retry: () => resource.stream?.retry() };
}
