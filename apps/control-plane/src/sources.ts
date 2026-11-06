// GitHub as a Source (docs/M4-PLAN.md §1.9): which signed deliveries open a work item. The
// signature is checked before this runs; this decides only from the payload and the source item.
import type { GithubEvent, RegistryItem, WebhookIgnored, WorkItem } from "@alethio/protocol";

export type GithubSource = Extract<RegistryItem, { kind: "github_source" }>;
export const WEBHOOK_MAX_BYTES = 1 << 20;
const BODY_MAX_BYTES = 16 << 10;

export type Opened = Pick<WorkItem, "event" | "repo" | "number" | "title" | "url" | "author" | "body">;
export type Verdict = { ignored: WebhookIgnored } | { open: Opened } | { malformed: string };

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** The text after the trigger, cut to 16 KiB of UTF-8 without splitting a character. */
function bodyAfter(text: string, trigger: string): string {
  const rest = text.slice(trigger.length).trim();
  const bytes = new TextEncoder().encode(rest);
  if (bytes.length <= BODY_MAX_BYTES) return rest;
  return new TextDecoder().decode(bytes.slice(0, BODY_MAX_BYTES)).replace(/�+$/, "");
}

/** Each filter in order; the first that fails names why the delivery is ignored. */
export function evaluate(src: GithubSource, event: string | null, payload: unknown): Verdict {
  if (!event || !(src.events as string[]).includes(event)) return { ignored: "event" };
  const p = obj(payload);
  if (!p) return { malformed: "the payload is not an object" };
  if (p.action !== "created") return { ignored: "action" };
  if (str(obj(p.repository)?.full_name) !== src.repo) return { ignored: "repo" };
  const comment = obj(p.comment);
  const text = str(comment?.body);
  const url = str(comment?.html_url);
  const author = str(obj(comment?.user)?.login);
  const thread = obj(event === "issue_comment" ? p.issue : p.pull_request);
  const number = thread?.number;
  const title = str(thread?.title);
  if (text === null || url === null || author === null || typeof number !== "number" || !Number.isSafeInteger(number) || title === null) {
    return { malformed: `the ${event} payload lacks a comment body, url, author or thread` };
  }
  if (!text.startsWith(src.trigger)) return { ignored: "trigger" };
  if (!src.allow_authors.includes(author)) return { ignored: "author" };
  return { open: { event: event as GithubEvent, repo: src.repo, number, title, url, author, body: bodyAfter(text, src.trigger) } };
}
