// How the PWA reaches the control plane (docs/M5.1-PLAN.md §1.5). In a browser it calls the control
// plane directly and the session stream is a WebSocket. In the desktop's main window the page is
// served at cp://localhost by the shell's scheme handler, which answers whole bodies only, so the
// open session's stream polls its events page instead and delivers each page as one stream frame.
import type { EventsPage } from "@alethio/protocol";
import type { SocketLike } from "./store.ts";

export type Transport = "browser" | "desktop";

export const transport = (loc: { protocol: string } = location): Transport => (loc.protocol === "cp:" ? "desktop" : "browser");

/** Events per page; a full page is followed at once by the next. */
export const PAGE_LIMIT = 500;
/** The wait between pages that were not full (P0 row 6: p95 4 ms through the handler). */
export const STREAM_POLL_MS = 1000;

/** A page in its wire form, or the close code a WebSocket would have ended with. */
export type Page = EventsPage | { close: number };

/**
 * A `SocketLike` over `GET .../events?after=`: starts after the `after` in `url`, as the WebSocket
 * would, delivers each non-empty page as one `{"t":"events"}` frame and resumes after its last seq.
 * A failed page ends it with that page's close code; `openStream` reconnects from `last_seq`.
 */
export function pollSocket(url: string, every: number, fetchPage: (after: number) => Promise<Page>): SocketLike {
  let after = Number(new URL(url).searchParams.get("after")) || 0;
  let closed = false;
  let opened = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const socket: SocketLike = {
    onopen: null,
    onmessage: null,
    onclose: null,
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
  const tick = async () => {
    let page: Page;
    try {
      page = await fetchPage(after);
    } catch {
      page = { close: 1006 };
    }
    if (closed) return;
    if ("close" in page) {
      closed = true;
      return socket.onclose?.({ code: page.close });
    }
    if (!opened) {
      opened = true;
      socket.onopen?.({});
    }
    const last = page.events.at(-1);
    if (last) {
      after = last.seq;
      socket.onmessage?.({ data: JSON.stringify({ t: "events", events: page.events }) });
    }
    if (closed) return;
    if (page.events.length >= PAGE_LIMIT) void tick();
    else timer = setTimeout(tick, every);
  };
  void tick();
  return socket;
}
