// Park-and-resend, step two (§1.3): once a deposed primary has re-snapshotted from the new primary
// and follows it, it re-sends each parked command, in log order, through the new primary's
// `resend` route, which calls the same public RPC unless the command's key is already in its log.
import type { ResendReply } from "@alethio/protocol";
import type { Replicator } from "./transport.ts";

export async function resendParked(r: Replicator, url: string): Promise<void> {
  const o = r.obj;
  const self = o.self;
  if (!self) return;
  for (const p of o.parked()) {
    const res = await r.net.send(url, `/repl/${o.cls}/${encodeURIComponent(o.name() ?? "")}/resend`, { from: self.cp, entry: { seq: p.seq, epoch: p.epoch }, cmd: p.cmd });
    const reply = res.body as ResendReply;
    if (res.status !== 200 || typeof reply !== "object" || reply === null) return;
    if (!reply.ok && reply.reason === "not_primary") return;
    const outcome = reply.ok ? reply.outcome : reply.reason === "not_resendable" ? "not_resendable" : `${reply.reason}: ${reply.detail}`.slice(0, 200);
    o.store.tx(() => o.markResent(p.seq, p.epoch, outcome));
  }
}
