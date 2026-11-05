// The per-source allow-list (§1.4). `checkNodeEvent` from the protocol holds the context-free
// half; this adds what needs the session and the authenticated node.
import { checkNodeEvent, type EventId, type HarnessId, type NodeEvent, type NodeId } from "@alethio/protocol";

export const originOf = (eid: EventId) => eid.slice(0, eid.indexOf("/"));

/** Null when the node may append `events` to a session owned by `owner`, else the reason. */
export function nodeBatchViolation(
  session: { node: NodeId; harness: HarnessId },
  from: NodeId,
  events: NodeEvent[],
): { eid: EventId | null; why: string } | null {
  if (from !== session.node) return { eid: null, why: `node ${from} does not own this session` };
  for (const e of events) {
    const why =
      checkNodeEvent(e) ??
      (originOf(e.eid) !== from ? `eid origin ${originOf(e.eid)} is not ${from}` : null) ??
      (e.actor.kind === "agent" && e.actor.harness !== session.harness ? `agent harness ${e.actor.harness}` : null);
    if (why) return { eid: e.eid, why };
  }
  return null;
}
