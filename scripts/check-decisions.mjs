#!/usr/bin/env node
// Checks that docs/ARCHITECTURE.md records one `**M4 decision.**` line per topic the M4 plan lists
// (docs/M4-PLAN.md §8). Each topic is matched by the words its line must carry.
//
//   node scripts/check-decisions.mjs M4
import { readFileSync } from "node:fs";
import { join } from "node:path";

const TOPICS = {
  M4: [
    ["physical replication and the §3.1 amendment", /captured row changes/i],
    ["the object set as the promotion unit, fence-drain-assume, measured links", /fence.*drain.*assume/i],
    ["hand-off from the primary, force from the sync replica", /force.*sync replica/i],
    ["park-and-resend, non-resendable commands, ack after replication", /park-and-resend/i],
    ["read-only replicas and single-use login tickets", /single-use login/i],
    ["NodeDO not replicated", /NodeDO.*not replicated/i],
    ["one bundle on Cloudflare, outbound through ALETHIO_OUTBOUND_VIA", /ALETHIO_OUTBOUND_VIA/],
    ["packs in RepoDO chunks, R2 not enabled", /R2/],
    ["git through the node, pusher fixed by the token, trunk plus own refs", /pusher/i],
    ["workspace providers, container boundary, Dolt on the host, no Docker for agents", /four providers/i],
    ["the pack limit measured on Cloudflare", /PACK_MAX_BYTES/],
    ["tree budget leases across nodes", /lease/i],
    ["placement, the machine allow-list, the offline move", /allow-list/i],
    ["GitHub sources open work items only", /work item/i],
    ["Celld per P0", /Celld/],
    ["TLA+ deferred for the simulation", /TLA\+/],
  ],
};

const milestone = process.argv[2];
const topics = TOPICS[milestone];
if (!topics) {
  console.error(`usage: check-decisions.mjs ${Object.keys(TOPICS).join("|")}`);
  process.exit(2);
}
const doc = readFileSync(join(import.meta.dirname, "../docs/ARCHITECTURE.md"), "utf8");
const lines = doc.split("\n").filter((l) => l.startsWith(`**${milestone} decision.**`));
const missing = topics.filter(([, re]) => !lines.some((l) => re.test(l))).map(([t]) => t);
if (missing.length) {
  console.log(`FAIL decisions: ${lines.length} ${milestone} decision lines; no line for: ${missing.join("; ")}`);
  process.exit(1);
}
console.log(`OK decisions: ${lines.length} ${milestone} decision lines, one per required topic (${topics.length})`);
