// A Cloudflare machine in placement (docs/CLOUDFLARE-COMPUTE.md §4): no rule of its own, so these
// rows pin down how the existing table treats one. It offers only the `repo` workspace and two live
// sessions, and is never in a tree's allow-list unless the user allowed other machines.
import type { HarnessId, NodeCapabilities, NodeId, WorkspaceInfo } from "@alethio/protocol";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AGENT_CAPABILITIES } from "../dev/fake-node.ts";
import { place, type Need, type NodeRow } from "../src/placement.ts";

const MAC = "node:00000000000000000000000001" as NodeId;
const CF = "node:00000000000000000000000002" as NodeId;
const caps = (workspaces: WorkspaceInfo[], max: number, features: string[] = []): NodeCapabilities => ({
  ...AGENT_CAPABILITIES,
  harnesses: AGENT_CAPABILITIES.harnesses.filter((h) => ["codex", "pi"].includes(h.id)),
  workspaces,
  max_live_sessions: max,
  features: [...(AGENT_CAPABILITIES.features ?? []), ...features],
});
const mac = (live = 0): NodeRow => ({ node: MAC, name: "Mac", caps: caps([{ provider: "git-worktree", ready: true, detail: null }, { provider: "repo", ready: true, detail: null }], 12), online: true, last_seen: null, live_sessions: live });
const cloud = (o: Partial<NodeRow> = {}): NodeRow => ({ node: CF, name: "Cloudflare 1", caps: caps([{ provider: "repo", ready: true, detail: null }], 2, ["cloudflare_compute"]), online: true, last_seen: "2026-11-28T00:00:00.000Z", live_sessions: 0, ...o });
const spawn = (o: Partial<Need> = {}): Need => ({ harness: "codex" as HarnessId, model: "deepseek-flash", provider: "repo", pinned: null, spawner: MAC, allowed: "any", exclude: [], ...o });

describe("a Cloudflare machine in placement", () => {
  test("a helper stays on this computer while it has room", () => {
    const p = place(spawn(), [mac(3), cloud()]);
    assert.deepEqual(p.ok && [p.node, p.reason], [MAC, "same_as_spawner"]);
  });

  test("a helper overflows to the Cloudflare machine when this computer is full", () => {
    const p = place(spawn(), [mac(12), cloud()]);
    assert.deepEqual(p.ok && [p.node, p.reason], [CF, "capability"]);
    const why = p.candidates.find((c) => c.node === MAC)?.why;
    assert.equal(why, "busy", "the placement event says why this computer was passed over");
  });

  test("by default a tree's allow-list is its own machine, so the Cloudflare machine is never chosen", () => {
    const p = place(spawn({ allowed: [MAC] }), [mac(12), cloud()]);
    assert.equal(p.ok && p.node === CF, false);
    assert.equal(p.candidates.find((c) => c.node === CF)?.why, "not_allowed");
  });

  test("work that needs this computer's folders (git-worktree, share) never goes to Cloudflare", () => {
    const p = place(spawn({ provider: "git-worktree" }), [mac(12), cloud()]);
    assert.equal(p.ok && p.node === CF, false);
    assert.equal(p.candidates.find((c) => c.node === CF)?.why, "workspace_missing");
  });

  test("the Cloudflare machine full or off: work queues for it, it is not started by placement", () => {
    const full = place(spawn(), [mac(12), cloud({ live_sessions: 2 })]);
    assert.equal(full.candidates.find((c) => c.node === CF)?.why, "busy");
    const off = place(spawn(), [mac(12), cloud({ online: false })]);
    assert.deepEqual(off.ok && [off.node, off.candidates.find((c) => c.node === CF)?.why], [CF, "offline"], "queued until the user turns it on");
  });

  test("a model the machine has no key for is refused there with the key reason", () => {
    const keyless = cloud({ caps: { ...cloud().caps!, gateway: { models: (cloud().caps!.gateway.models ?? []).map((m) => ({ ...m, available: false })) } } });
    const p = place(spawn({ cappedApi: true }), [mac(12), keyless]);
    assert.equal(p.ok && p.node === CF, false);
  });
});
