// The ref advertisement of both services, and upload-pack (docs/M4-PLAN.md §1.8, M0-5).
import { band, concat, FLUSH, pkt, readPkts, ZERO } from "./pktline.ts";
import type { Plan } from "./plan.ts";
import { RECEIVE_CAPS } from "./receive.ts";
import { splice } from "./splice.ts";

const UPLOAD_CAPS = "multi_ack_detailed side-band-64k ofs-delta no-progress";

/** `info/refs?service=<service>`: upload-pack also names HEAD, a symref to trunk when trunk exists. */
export function advertisement(service: "git-upload-pack" | "git-receive-pack", refs: { name: string; tip: string }[], trunk: string): Response {
  const head = refs.find((r) => r.name === `refs/heads/${trunk}`);
  const caps = service === "git-upload-pack" ? `${UPLOAD_CAPS}${head ? ` symref=HEAD:${head.name}` : ""} agent=alethio/0` : RECEIVE_CAPS;
  const all = service === "git-upload-pack" && head ? [{ name: "HEAD", tip: head.tip }, ...refs] : refs;
  const lines = all.length === 0 ? [pkt(`${ZERO} capabilities^{}\0${caps}\n`)] : all.map((r, i) => pkt(i === 0 ? `${r.tip} ${r.name}\0${caps}\n` : `${r.tip} ${r.name}\n`));
  return new Response(concat([pkt(`# service=${service}\n`), FLUSH, ...lines, FLUSH]), {
    headers: { "content-type": `application/x-${service}-advertisement`, "cache-control": "no-cache" },
  });
}

export interface UploadRequest {
  wants: string[];
  haves: string[];
  caps: string[];
  done: boolean;
}

/** The wants, haves and capabilities of one stateless upload-pack round. */
export function parseUpload(body: Uint8Array): UploadRequest {
  const r: UploadRequest = { wants: [], haves: [], caps: [], done: false };
  for (const line of readPkts(body, false).lines) {
    if (line === null) continue;
    if (line.startsWith("want ")) {
      const [w, ...c] = line.slice(5).split(" ");
      if (!/^[0-9a-f]{40}$/.test(w!)) throw new Error(`bad want ${JSON.stringify(line)}`);
      if (r.wants.length === 0) r.caps = c;
      r.wants.push(w!);
    } else if (line.startsWith("have ")) r.haves.push(line.slice(5, 45));
    else if (line === "done") r.done = true;
    else throw new Error(`upload-pack: ${line.split(" ")[0]} is not supported`);
  }
  return r;
}

const RESULT = { "content-type": "application/x-git-upload-pack-result", "cache-control": "no-cache" };

/**
 * One upload-pack round with `multi_ack_detailed` (M0-5: plain ACK/NAK breaks over stateless HTTP):
 * without `done`, the common haves and NAK; with it, the final ACK or NAK and the spliced pack.
 */
export function uploadResponse(req: UploadRequest, plan: Plan): Response {
  if (!plan.ok) return new Response(pkt(`ERR ${plan.error}\n`), { headers: RESULT });
  const last = plan.known.at(-1);
  const negotiation = plan.known.map((h) => pkt(`ACK ${h} common\n`));
  if (!req.done) {
    if (last) negotiation.push(pkt(`ACK ${last} ready\n`));
    negotiation.push(pkt("NAK\n"));
    return new Response(concat(negotiation), { headers: RESULT });
  }
  negotiation.push(pkt(last ? `ACK ${last}\n` : "NAK\n"));
  const sideband = req.caps.includes("side-band-64k") || req.caps.includes("side-band");
  const pieces = splice(plan.sources);
  let started = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (!started) {
          started = true;
          return c.enqueue(concat(negotiation));
        }
        const { value, done } = pieces.next();
        if (done) {
          if (sideband) c.enqueue(FLUSH);
          return c.close();
        }
        c.enqueue(sideband ? band(1, value) : value);
      },
    }),
    { headers: RESULT },
  );
}
