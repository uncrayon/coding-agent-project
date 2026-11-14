import type { SessionState, SessionSummary, SessionView } from "@alethio/protocol";

export function sessionTitle(view: SessionView, summary: SessionSummary | null | undefined): string {
  if (summary?.tree?.parent) return summary.tree.name;
  if (summary?.title) return summary.title;
  const prompt = view.blocks.find((block) => block.kind === "prompt" && block.origin.kind === "human");
  return prompt?.kind === "prompt" ? prompt.text.split("\n")[0]?.slice(0, 80) || "Session" : "Session";
}

export function relTime(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 45) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

export const stateLabel = (s: SessionState | "killing") => s.replace("_", " ");

export function tokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

/** A link from data an agent or a webhook sender wrote: an `href` only for an `https:` URL (M5.1 §1.7). */
export function safeHref(url: string): string | undefined {
  try {
    return new URL(url).protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}
