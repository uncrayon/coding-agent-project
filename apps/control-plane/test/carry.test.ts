// The M3 review's carry-overs (docs/M4-PLAN.md §1.13 a to e) and the SwarmDO side of tree budget
// leases (f): the pairing ticket lane, atomic inbound A2A creates, wait_for limited to the roster,
// replies only to a session's own pending call, one session per client_request_id, and a lease
// ledger whose grants never pass the tree's cap however many nodes ask at once.
import type { CpToNode, ForkRef, LeaseAmount, NodeCapabilities, NodeId, SessionId } from "@alethio/protocol";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { AGENT_CAPABILITIES, FakeNode, type Draft } from "../dev/fake-node.ts";
import { Gate, GateRefused, TICKET_LANE, type Hash } from "../src/pairing.ts";
import { ulid } from "../src/util.ts";
import { claimNode, paired, stack, until, writeSqlite, type Paired, type Stack } from "./lib.ts";

const CAPS: NodeCapabilities = {
  ...AGENT_CAPABILITIES,
  workspaces: [
    { provider: "git-worktree", ready: true, detail: null },
    { provider: "repo", ready: true, detail: null },
  ],
  features: ["agents", "leases"],
};
const modelCall = (nanousd: number): Draft => ({
  type: "model_call",
  payload: {
    call_id: `mc_${ulid()}`,
    wire: "anthropic_messages",
    provider: "deepseek",
    requested_model: "deepseek-flash",
    upstream_model: "deepseek-flash",
    served_model: "deepseek-flash",
    stream: true,
    request_effort: null,
    request_tools: [],
    status: 200,
    outcome: "ok",
    partial: false,
    tokens: { input_total: 100, input_cache_hit: 0, input_cache_miss: 100, input_cache_write: 0, output: 10, reasoning: null },
    cost: { nanousd, price_id: "deepseek-flash", tier: "off_peak" },
    usage_raw: null,
    started_at: new Date().toISOString(),
    ttfb_ms: 1,
    duration_ms: 2,
    request_bytes: 1,
    response_bytes: 1,
    error: null,
  },
});
const FORK = { repo: "app", base: "0123456789abcdef0123456789abcdef01234567" } as ForkRef;
const LIMITS = (cap: { tokens: number | null; nanousd: number | null }) => ({
  budget: { ...cap, wall_ms: 3_600_000 },
  max_depth: 2,
  max_fanout: 8,
  max_agents: 16,
  max_pair_rounds: 20,
  max_turns: 8,
  send_back_rounds: 1,
  stuck_after_ms: 300_000,
  coordination_budget_pct: 10,
});
const brief = (roster: string[] = []) => ({ goal: "do it", acceptance: [{ id: "c1", text: "done" }], report: "one line", roster });

describe("pairing ticket lane (carry a)", () => {
  /** A hash that records the order secrets start in and holds the first until released. */
  function held(): { hash: Hash; order: string[]; release: () => void } {
    const order: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    return {
      order,
      release: () => release(),
      hash: async (secret) => {
        order.push(secret);
        if (order.length === 1) await gate;
        return "h";
      },
    };
  }

  test("carry: ticket claim is the next hash started while 1000 ticketless claims share one source", async () => {
    const h = held();
    const gate = new Gate(h.hash, 0);
    const flood = Array.from({ length: 1000 }, (_, i) => gate.run("listener:lan/ip:10.0.0.9", String(i), `flood-${i}`, "00").catch((e) => (e instanceof GateRefused ? "refused" : "error")));
    const owner = gate.runTicket("4321", "ticket", "00");
    h.release();
    await Promise.all([owner, ...flood]);
    assert.deepEqual(h.order.slice(0, 2), ["flood-0", "ticket"], "only the hash in flight ran before the ticket claim");
  });

  test("carry: ticket lane never exceeds 8", async () => {
    const h = held();
    const gate = new Gate(h.hash, 0);
    const first = gate.run("s", "0", "busy", "00");
    const lane = Array.from({ length: TICKET_LANE }, (_, i) => gate.runTicket(String(100 + i), `t${i}`, "00"));
    await assert.rejects(gate.runTicket("999", "t-over", "00"), GateRefused);
    await assert.rejects(gate.runTicket("100", "same-code", "00"), GateRefused, "one per code");
    h.release();
    await Promise.all([first, ...lane]);
    assert.equal(h.order.length, 1 + TICKET_LANE);
  });
});

describe("carry-overs on workerd", () => {
  let s: Stack;
  let p: Paired;
  let n1: FakeNode;
  let n2: FakeNode;

  async function enroll(name: string): Promise<{ node: NodeId; token: string }> {
    const code = await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind: "node" } });
    const n = await claimNode(s, code.body.code, name);
    assert.equal(n.res.status, 200, JSON.stringify(n.res.body));
    return { node: n.node as NodeId, token: n.token };
  }

  async function root(o: { cap?: { tokens: number | null; nanousd: number | null }; crq?: string } = {}): Promise<SessionId> {
    const r = await s.api("/api/sessions", {
      cookie: p.cookie,
      body: {
        client_request_id: o.crq ?? `crq-${Math.random()}`,
        prompt: "lead",
        node: n1.node,
        nodes: "any",
        harness: "claude-code",
        model: "deepseek-flash",
        repo: { provider: "remote", repo: "app", base: "refs/heads/main" },
        limits: LIMITS(o.cap ?? { tokens: null, nanousd: 50_000_000 }),
        approval_floor: "none",
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const session = r.body.session as SessionId;
    await start(n1, session);
    return session;
  }

  async function start(on: FakeNode, session: SessionId): Promise<void> {
    const job = await on.job(session);
    on.ack(job);
    await on.emit(session, [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running", turn: 1 } }]);
  }

  async function spawn(lead: SessionId, name: string, o: { node?: string; roster?: string[]; on?: FakeNode } = {}): Promise<SessionId> {
    const reply = await n1.coord(lead, "agents__spawn", { name, harness: "codex", model: "deepseek-flash", workspace: "fork", node: o.node ?? "same", brief: brief(o.roster) }, undefined, 30_000, FORK);
    assert.equal(reply.ok, true, reply.text);
    const child = (reply.data as { session: SessionId }).session;
    await start(o.on ?? n1, child);
    return child;
  }

  async function lease(on: FakeNode, root: SessionId, want: LeaseAmount, spent: LeaseAmount = { tokens: 0, nanousd: 0 }) {
    const grant = on.next<Extract<CpToNode, { t: "budget_grant" }>>((f) => f.t === "budget_grant" && f.root === root, 10_000, true);
    on.send({ t: "budget_lease", root, want, held: { tokens: 0, nanousd: 0 }, spent });
    return (await grant).lease;
  }

  test("an explicit unlimited dollar cap survives creation, helper inheritance and leases while token limits still apply", async () => {
    const r = await root({ cap: { tokens: 500, nanousd: null } });
    const start = n1.frames.find((frame) => frame.t === "job" && frame.session === r && frame.body.kind === "start_session");
    assert.ok(start?.t === "job" && start.body.kind === "start_session");
    assert.deepEqual(start.body.agent?.limits, { tokens: 500, nanousd: null });
    const tree = await s.api(`/api/trees/${r.slice(r.indexOf(":") + 1)}`, { cookie: p.cookie });
    assert.deepEqual(tree.body.limits.budget, { tokens: 500, nanousd: null, wall_ms: 3_600_000 });
    const granted = await lease(n1, r, { tokens: 100, nanousd: 5_000_000_000 });
    assert.deepEqual(granted.grant, { tokens: 100, nanousd: 5_000_000_000 });

    const child = await spawn(r, "uncapped-helper");
    const childStart = n1.frames.find((frame) => frame.t === "job" && frame.session === child && frame.body.kind === "start_session");
    assert.ok(childStart?.t === "job" && childStart.body.kind === "start_session");
    assert.deepEqual(childStart.body.agent?.limits, { tokens: 500, nanousd: null });
    await n1.emit(r, [modelCall(200_000_000)]);
    await n1.emit(child, [modelCall(200_000_000)]);
    const charged = await until("uncapped tree usage is still counted", async () => {
      const view = await s.api(`/api/trees/${r.slice(r.indexOf(":") + 1)}`, { cookie: p.cookie });
      return view.body.spent.nanousd === 400_000_000 ? view.body : null;
    });
    assert.equal(charged.spent.tokens, 220);
    assert.equal((await n1.coord(r, "agents__status", {})).ok, true);

    await n1.emit(r, [modelCall(200_000_000), modelCall(200_000_000), modelCall(200_000_000)]);
    const close = await n1.job(r);
    n1.ack(close);
    assert.deepEqual(close.body, { kind: "close", reason: "limit" });
    const notice = await until("the uncapped tree's token limit", async () => {
      const log = await s.api(`/api/sessions/${r.slice(r.indexOf(":") + 1)}/events`, { cookie: p.cookie });
      return log.body.events.find((event: { type: string; payload: { kind?: string; limit?: string } }) => event.type === "swarm" && event.payload.kind === "limit");
    });
    assert.equal(notice.payload.limit, "tokens");
    assert.equal(notice.payload.spent, 550);
    assert.equal(notice.payload.cap, 500);
  });

  before(async () => {
    s = await stack();
    p = await paired(s);
    const second = await enroll("n2");
    n1 = await FakeNode.connect(s.url, p.token, p.node as NodeId);
    await n1.hello("laptop", CAPS);
    n2 = await FakeNode.connect(s.url, second.token, second.node);
    await n2.hello("n2", CAPS);
  });
  after(async () => {
    n1?.close();
    n2?.close();
    await s?.stop();
  });

  test("carry: wrong ticket is an ordinary claim", async () => {
    const mint = async (kind: string) => (await s.api("/api/pair/codes", { cookie: p.cookie, body: { kind } })).body;
    const target = await mint("device");
    assert.match(target.link, /^#pair=\d{4}-\d{12}\.[A-Za-z0-9_-]{43}$/);
    const [code, ticket] = target.link.slice("#pair=".length).split(".");
    const others: { code: string; kind: string }[] = [];
    for (const kind of ["device", "node"]) for (let i = 0; i < (kind === "device" ? 6 : 7); i++) others.push({ code: (await mint(kind)).code, kind });
    const wrong = (c: string) => c.replace(/\d$/, (d) => String((Number(d) + 1) % 10));
    const claim = (body: object) => s.api("/api/pair/claim", { body, origin: null });
    const flood = others.map((o) => claim({ code: wrong(o.code), kind: o.kind, name: "x" }));
    const [miss, hit] = await Promise.all([claim({ code, kind: "device", name: "tablet", ticket: "not-the-ticket" }), claim({ code, kind: "device", name: "tablet", ticket })]);
    await Promise.all(flood);
    assert.equal(miss.status, 429, "a wrong ticket waits in the shared queue like any claim, which the flood has filled");
    assert.equal(hit.status, 200, "the right ticket skips the flood");
  });

  test("carry: two concurrent creates with one client_request_id make one session", async () => {
    const crq = `crq-dup-${Math.random()}`;
    const body = { client_request_id: crq, prompt: "once", node: n1.node, harness: "claude-code", model: "deepseek-flash", repo: { provider: "node_local", node: n1.node, name: "scratch" } };
    const rs = await Promise.all(Array.from({ length: 4 }, () => s.api("/api/sessions", { cookie: p.cookie, body })));
    assert.deepEqual(rs.map((r) => r.status), [200, 200, 200, 200]);
    assert.equal(new Set(rs.map((r) => r.body.session)).size, 1);
    assert.equal(s.sql("UserDO", `SELECT count(*) AS n FROM create_requests WHERE client_request_id = '${crq}'`)[0]!.n, 1);
    n1.ack(await n1.job(rs[0]!.body.session));
  });

  test("carry: wait_for a non-roster cousin is not_allowed", async () => {
    const lead = await root();
    await spawn(lead, "aunt");
    const mom = await spawn(lead, "mom");
    const kid = await n1.coord(mom, "agents__spawn", { name: "kid", harness: "codex", model: "deepseek-flash", workspace: "fork", brief: brief() }, undefined, 30_000, FORK);
    assert.equal(kid.ok, true, kid.text);
    const kidSession = (kid.data as { session: SessionId }).session;
    await start(n1, kidSession);
    const cousin = await n1.coord(kidSession, "agents__inbox", { wait_for: "aunt", timeout_ms: 0 });
    assert.deepEqual([cousin.ok, cousin.code], [false, "not_allowed"], cousin.text);
    const parent = await n1.coord(kidSession, "agents__inbox", { wait_for: "mom", timeout_ms: 0 });
    assert.equal(parent.ok, true, parent.text);
    const rostered = await spawn(lead, "pal", { roster: ["aunt"] });
    assert.equal((await n1.coord(rostered, "agents__inbox", { wait_for: "aunt", timeout_ms: 0 })).ok, true, "a roster member may be waited for");
  });

  test("carry: a2a_reply for another session's out is not_allowed, and a2a_reply twice is not_allowed", async () => {
    const put = await s.api("/api/registry/items/a2a_agent/helper", { method: "PUT", cookie: p.cookie, body: { kind: "a2a_agent", name: "helper", card_url: "https://helper.example/card", auth: "none" } });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const lead = await root();
    const other = await spawn(lead, "other");
    const out = await n1.coord(lead, "a2a__call", { agent: "helper", text: "What is two plus two?" });
    assert.equal(out.ok, true, out.text);
    const id = (out.data as { message_id: string }).message_id;
    const stolen = await n1.coord(other, "a2a__reply", { agent: "helper", out: id, text: "4" });
    assert.deepEqual([stolen.ok, stolen.code], [false, "not_allowed"], "a2a_reply for another session's out is not_allowed");
    const first = await n1.coord(lead, "a2a__reply", { agent: "helper", out: id, text: "4" });
    assert.equal(first.ok, true, first.text);
    const twice = await n1.coord(lead, "a2a__reply", { agent: "helper", out: id, text: "5" });
    assert.deepEqual([twice.ok, twice.code], [false, "not_allowed"], "a2a_reply twice is not_allowed");
  });

  test("lease: two nodes asking for leases concurrently are granted at most the cap in total", async () => {
    const cap = { tokens: 100_000, nanousd: 1_000_000 };
    const lead = await root({ cap });
    await spawn(lead, "far", { node: "n2", on: n2 });
    const asks = [...Array.from({ length: 20 }, () => lease(n1, lead, cap)), ...Array.from({ length: 20 }, () => lease(n2, lead, cap))];
    const grants = await Promise.all(asks);
    const total = grants.reduce((t, g) => ({ tokens: t.tokens + g.grant.tokens, nanousd: t.nanousd + g.grant.nanousd }), { tokens: 0, nanousd: 0 });
    assert.ok(total.tokens <= cap.tokens && total.nanousd <= cap.nanousd, JSON.stringify(total));
    assert.ok(total.nanousd > cap.nanousd * 0.9, "almost all of the cap is leased out");
    assert.equal(grants[0]!.grant.nanousd, cap.nanousd / 2, "the first grant is half the cap");
  });

  test("lease: a returned lease is granted again", async () => {
    const cap = { tokens: null, nanousd: 1_000_000 };
    const lead = await root({ cap });
    await spawn(lead, "far", { node: "n2", on: n2 });
    const want = { tokens: 1, nanousd: 1_000_000 };
    const a = await lease(n2, lead, want);
    assert.equal(a.grant.nanousd, 500_000);
    const b = await lease(n1, lead, want);
    assert.equal(b.grant.nanousd, 250_000);
    const back = await lease(n2, lead, { tokens: 0, nanousd: 0 }, { tokens: 0, nanousd: 100_000 });
    assert.equal(back.grant.nanousd, 0);
    const c = await lease(n1, lead, want);
    assert.equal(c.grant.nanousd, Math.floor((1_000_000 - 250_000 - 100_000) / 2), "the 400 000 n2 returned is leasable again");
    assert.equal(c.total_granted.nanousd, 250_000 + c.grant.nanousd);
    assert.equal(c.grant.tokens, 1, "a dimension with no cap grants what is asked");
  });

  test("lease: rejoining after a return receives only net credit including prior spend", async () => {
    const lead = await root({ cap: { tokens: null, nanousd: 1_000_000 } });
    await spawn(lead, "returning", { node: "n2", on: n2 });
    const first = await lease(n2, lead, { tokens: 0, nanousd: 1_000_000 });
    assert.equal(first.total_granted.nanousd, 500_000);
    const returned = await lease(n2, lead, { tokens: 0, nanousd: 0 }, { tokens: 0, nanousd: 100_000 });
    assert.equal(returned.total_granted.nanousd, 100_000);
    const rejoined = await lease(n2, lead, { tokens: 0, nanousd: 1_000_000 }, { tokens: 0, nanousd: 100_000 });
    assert.equal(rejoined.grant.nanousd, 450_000);
    assert.equal(rejoined.total_granted.nanousd, 550_000, "the returned 400000 is not included twice");
  });

  test("lease: a return that under-reports spend gives back only what the gateway's charges leave", async () => {
    const cap = { tokens: null, nanousd: 1_000_000 };
    const lead = await root({ cap });
    const far = await spawn(lead, "far", { node: "n2", on: n2 });
    const a = await lease(n2, lead, { tokens: 0, nanousd: 1_000_000 });
    assert.equal(a.grant.nanousd, 500_000);
    await n2.emit(far, [modelCall(300_000)]);
    const ulid = lead.slice(lead.indexOf(":") + 1);
    await until("the charge on the tree", async () => (await s.api(`/api/trees/${ulid}`, { cookie: p.cookie })).body?.spent?.nanousd === 300_000);
    const back = await lease(n2, lead, { tokens: 0, nanousd: 0 }, { tokens: 0, nanousd: 0 });
    assert.equal(back.grant.nanousd, 0);
    const b = await lease(n1, lead, { tokens: 0, nanousd: 1_000_000 });
    assert.equal(b.grant.nanousd, Math.floor((1_000_000 - 300_000) / 2), "the 300 000 charged on n2 stays spent though n2 reported 0");
  });

  test("lease: a fake two-node tree spending its leases flat out ends at or under the cap", async () => {
    const cap = { tokens: 1_000_000, nanousd: 2_000_000 };
    const lead = await root({ cap });
    await spawn(lead, "far", { node: "n2", on: n2 });
    const call = { tokens: 3_000, nanousd: 7_000 };
    const run = async (on: FakeNode) => {
      const spent = { tokens: 0, nanousd: 0 };
      const held = { tokens: 0, nanousd: 0 };
      for (let i = 0; i < 400; i++) {
        if (held.tokens < call.tokens || held.nanousd < call.nanousd) {
          const g = await lease(on, lead, { tokens: call.tokens * 8, nanousd: call.nanousd * 8 }, spent);
          held.tokens += g.grant.tokens;
          held.nanousd += g.grant.nanousd;
          if (held.tokens < call.tokens || held.nanousd < call.nanousd) break;
        }
        held.tokens -= call.tokens;
        held.nanousd -= call.nanousd;
        spent.tokens += call.tokens;
        spent.nanousd += call.nanousd;
      }
      await lease(on, lead, { tokens: 0, nanousd: 0 }, spent);
      return spent;
    };
    const [a, b] = await Promise.all([run(n1), run(n2)]);
    const total = { tokens: a.tokens + b.tokens, nanousd: a.nanousd + b.nanousd };
    assert.ok(total.tokens <= cap.tokens && total.nanousd <= cap.nanousd, `spent ${JSON.stringify(total)} of ${JSON.stringify(cap)}`);
    assert.ok(a.nanousd > 0 && b.nanousd > 0, "both nodes spent");
    assert.ok(total.nanousd > cap.nanousd * 0.8, `the tree used most of its cap: ${total.nanousd}`);
  });

  test("carry: a2aCreate leaves no session without its a2a_tasks row when the second write throws", async () => {
    const put = (kind: string, name: string, body: object) => s.api(`/api/registry/items/${kind}/${name}`, { method: "PUT", cookie: p.cookie, body: { kind, name, ...body } });
    assert.equal((await put("profile", "echo", { role: "Echo.", harness: "claude-code", model: "deepseek-flash", effort: null, skills: null, tool_rules: [], budget: null })).status, 200);
    assert.equal((await put("a2a_endpoint", "echo", { profile: "echo", node: n1.node, description: "Echoes.", skills: [{ id: "echo", name: "Echo", description: "Echo." }], limits: null, approval_floor: null, allow_tools: [], max_live_trees: 8 })).status, 200);
    const token = (await s.api("/api/a2a/endpoints/echo/tokens", { method: "POST", cookie: p.cookie })).body.token as string;
    const send = (text: string) =>
      fetch(`${s.url}/a2a/echo`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: `m-${Math.random()}`, role: "ROLE_USER", parts: [{ text, mediaType: "text/plain" }] } } }),
      });
    assert.equal((await send("Echo the word one")).status, 200);
    const count = () => s.sql("UserDO", "SELECT (SELECT count(*) FROM sessions) AS s, (SELECT count(*) FROM create_requests) AS c, (SELECT count(*) FROM objects) AS o")[0]!;
    const before_ = count();
    n1.close();
    n2.close();
    await s.wd.kill();
    writeSqlite(s.data, "UserDO", ["DROP TABLE a2a_tasks"], "SELECT 1 FROM sqlite_master WHERE name = 'a2a_tasks'");
    await s.restart();
    const r = await send("Echo the word two");
    assert.notEqual(r.status, 200, "the create failed at the a2a_tasks insert");
    assert.deepEqual(count(), before_, "no sessions, create_requests or objects row was left behind");
  });
});
