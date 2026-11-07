// Whether the control plane answers GET /api/me, as the app's first screen needs it: a reply lost on
// the way (no answer, a 5xx, a body that is not the control plane's JSON) is asked again with a
// bounded backoff before the app says it cannot reach the control plane, and once it has said so it
// keeps asking until the control plane answers.
import type { Failure, Result } from "./api.ts";

export type Reach = "paired" | "unpaired" | "offline";

/** The waits between the tries of one check: five tries over 7.5 s. */
export const RETRY_MS = [500, 1000, 2000, 4000];
/** While offline, the wait before the next check. */
export const OFFLINE_POLL_MS = 10_000;

/** A failure that asking again may not repeat. */
export function transient(r: { status: number; failure: Failure }): boolean {
  return r.failure.error === "network" || r.failure.error === "malformed" || r.status >= 500;
}

export function reachOf<T>(r: Result<T>): Reach {
  if (r.ok) return "paired";
  return r.failure.error === "unauthorized" ? "unpaired" : "offline";
}

/** `me` until it answers something other than a transient failure, or the waits run out. */
export async function settle<T>(me: () => Promise<Result<T>>, wait: (ms: number) => Promise<void>, waits = RETRY_MS): Promise<Result<T>> {
  let r = await me();
  for (const ms of waits) {
    if (r.ok || !transient(r)) return r;
    await wait(ms);
    r = await me();
  }
  return r;
}
