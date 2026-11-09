// Devices of each kind and one session waiting on an approval, as the API would answer them.
import { parseApi, type MeResponse, type Permission, type SessionSummary } from "@alethio/protocol";
import { approvalRequest, DEVICE, NODE, opening, REQ1, SESSION, SESSION_ULID, tool } from "../../../packages/protocol/ts/test/events.ts";
import { wireOf } from "./pwa.ts";

export type KindName = "device" | "desktop_phone_only" | "desktop" | "viewer";

export const PERMISSIONS: Record<KindName, Permission[]> = {
  device: ["act", "approve", "grant", "read", "settings"],
  desktop_phone_only: ["act", "read"],
  desktop: ["act", "approve", "grant", "read"],
  viewer: ["read"],
};

export function me(k: KindName): MeResponse {
  const kind = k === "device" ? "device" : k === "viewer" ? "viewer" : "desktop";
  const r = parseApi("me_response", JSON.stringify({ device: DEVICE, name: kind, scope: kind === "viewer" ? "view" : "full", kind, permissions: PERMISSIONS[k] }));
  if (!r.ok) throw new Error(r.message);
  return r.value;
}

export function summary(o: Partial<Record<keyof SessionSummary, unknown>> = {}): SessionSummary {
  const r = parseApi(
    "session_list",
    JSON.stringify([
      { session: SESSION, title: "write the notes", state: "awaiting_approval", node: NODE, harness: "claude-code", model: "deepseek-flash", created_at: "2026-11-05T10:00:00Z", updated_at: "2026-11-05T10:00:05Z", last_seq: 7, pending_approvals: 1, effort: null, registry_version: 1, spend_nanousd: 0, ...o },
    ]),
  );
  if (!r.ok) throw new Error(r.message);
  return r.value[0]!;
}

export const pendingEvents = () =>
  wireOf([...opening(), tool(6, "toolu_1", "create", { title: "Write notes.md", kind: "edit", status: "pending", raw_input: { file_path: "notes.md", content: "one\n" } }), approvalRequest(7, REQ1, "toolu_1")]);

export { SESSION, SESSION_ULID };
