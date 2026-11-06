// Mirroring trunk to GitHub (docs/M4-PLAN.md §1.8): config-ready, untested against GitHub itself.
// When trunk moves, RepoDO records one job for the commit; the alarm hands it to a node that
// advertises `mirror` (it holds the token), or marks it waiting for one. A newer trunk supersedes
// a job no node has finished.

/** `https://github.com/<owner>/<repo>.git` and nothing else; the node checks it again before it attaches the token. */
export const MIRROR_URL = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}\.git$/;

/**
 * A job's life: `pending` until the alarm looks for a node, then `queued` for one or
 * `pending_credentials` while no online node advertises `mirror`; the node reports `done` or
 * `failed`; `superseded` once a newer trunk replaces it first.
 */
export type MirrorState = "pending" | "pending_credentials" | "queued" | "done" | "failed" | "superseded";

/** States a newer trunk supersedes, and the alarm (re)assigns. */
export const OPEN: readonly MirrorState[] = ["pending", "pending_credentials", "queued"];

export interface MirrorJob {
  id: number;
  ref: string;
  commit: string;
  url: string;
  node: string | null;
  state: MirrorState;
  at: string;
}

/** How long a job waits for a mirror node before the alarm looks again. */
export const REASSIGN_MS = 5 * 60_000;
