// A scripted execution node for tests: speaks the §1.4 node link over a real WebSocket.
//
// CLI (plan name scripts/fake-node.mjs):
//   fake-node --url http://127.0.0.1:8794 --token TOKEN --node node:... --script events.json
// connects, says hello, and for each start_session job replays the script into that session.
// The script is a JSON array of { type, payload, actor? }. Each `approval_request` waits for
// its approval_decision job before the replay goes on. Events get node eids and node_seq. A
// later turn's `prompt` job (a conversation's follow-up) is answered with one turn whose result
// is the prompt's text, ending `idle`.
import type { Actor, CpToNode, EventId, ForkRef, HarnessId, Job, LoginCallId, LoginOffer, LoginProvider, LoginState, NodeCapabilities, NodeEvent, ProviderId, NodeId, Seq, SessionId, SetLoginOutcome } from "@alethio/protocol";

import { parseArgs } from "node:util";
import { ulid } from "../src/util.ts";

export type Frame = CpToNode;

const gateway = { state: "ready", detail: null, auth: "gateway_api_key" } as const;

/** What a node with every harness but Pi reports (OpenCode on API keys only): efforts per docs/M2-P0.md, OpenRouter configured without a key. */
export const FAKE_CAPABILITIES: NodeCapabilities = {
  os: "linux-x86_64",
  harnesses: [
    { id: "claude-code" as HarnessId, version: "2.1.318", adapter_version: "0.100.0", models: ["deepseek-flash"], efforts: ["low", "medium", "high", "max"], approval_model: "per_tool", ...gateway },
    { id: "codex" as HarnessId, version: "0.165.0", adapter_version: "2.5.0", models: ["deepseek-flash", "openrouter/qwen3-coder"], efforts: ["low", "medium", "high", "max"], approval_model: "escalation_only", ...gateway },
    { id: "dsh" as HarnessId, version: "0.2.1-rc.5", adapter_version: "0.2.1-rc.5", models: ["deepseek-flash"], efforts: ["low", "high", "max"], approval_model: "escalation_only", ...gateway },
    { id: "opencode" as HarnessId, version: "1.19.6", adapter_version: "1.19.6", models: ["deepseek-flash"], efforts: ["low", "medium", "high", "max"], approval_model: "per_tool", ...gateway },
    { id: "pi" as HarnessId, version: "missing", adapter_version: "missing", models: [], efforts: [], approval_model: "none", ...gateway, state: "not_installed", detail: "pi is not installed under apps/node/harness/pi" },
  ],
  gateway: {
    models: [
      { id: "deepseek-flash", provider: "deepseek" as ProviderId, available: true, display_name: "DeepSeek-V4.1-Flash", upstream_model: "deepseek-flash", required_request_reserve_nanousd: 100_000_000, price: { input_cache_miss_nanousd_per_mtok: 150_000_000, output_nanousd_per_mtok: 600_000_000, tiered: true } },
      { id: "openrouter/qwen3-coder", provider: "openrouter" as ProviderId, available: false, price: null },
    ],
  },
};
/** An M3 node: runs trees, every harness ready. */
export const AGENT_CAPABILITIES: NodeCapabilities = {
  ...FAKE_CAPABILITIES,
  harnesses: FAKE_CAPABILITIES.harnesses.map((h) => (h.id === "pi" ? { ...h, version: "0.80.1", adapter_version: "0.0.30", models: ["deepseek-flash"], efforts: ["low"], state: "ready", detail: null } : h)),
  features: ["agents"],
  max_live_sessions: 12,
};

/** One login offer. `signed_in` carries `models` and any other state none, as the parser requires. */
export function loginOffer(state: LoginState, models: string[] = ["gpt-5-codex"], provider: LoginProvider = "openai"): LoginOffer {
  return { provider, state, models: state === "signed_in" ? models : [] };
}

/**
 * `caps` as an M5.2 node reports it: the `logins` feature (named only together with `capabilities`)
 * and, per harness id, the offers that harness carries.
 */
export function withLogins(caps: NodeCapabilities, offers: Record<string, LoginOffer[]>, feature = true): NodeCapabilities {
  return {
    ...caps,
    ...(feature ? { features: [...new Set([...(caps.features ?? []), "capabilities", "logins"])] } : {}),
    harnesses: caps.harnesses.map((h) => {
      const logins = offers[h.id];
      return logins ? { ...h, logins } : h;
    }),
  };
}

/** The fake's default login node: every OpenAI harness signed in with one plan model. */
export const LOGIN_CAPABILITIES: NodeCapabilities = withLogins(AGENT_CAPABILITIES, { codex: [loginOffer("signed_in")], pi: [loginOffer("signed_in")], dsh: [loginOffer("signed_in")] });

type JobFrame = Extract<CpToNode, { t: "job" }>;
type SetLoginFrame = Extract<CpToNode, { t: "set_login" }>;
type LoginsOffFrame = Extract<CpToNode, { t: "logins_off" }>;
export interface Draft {
  type: NodeEvent["type"];
  payload: unknown;
  actor?: Actor;
  causation_id?: EventId | null;
}

export class FakeNode {
  readonly node: NodeId;
  readonly frames: Frame[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private nodeSeq = new Map<string, number>();
  private waiters: { match: (f: Frame) => boolean; resolve: (f: Frame) => void; reject: (e: Error) => void }[] = [];
  private ws: WebSocket;
  private texts: string[] = [];
  private unclaimed: Frame[] = [];

  private constructor(ws: WebSocket, node: NodeId) {
    this.ws = ws;
    this.node = node;
    this.closed = new Promise((resolve) => ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })));
    // A waiter outliving the link would hold its timer, and so the process, open for its whole timeout.
    ws.addEventListener("close", () => {
      for (const w of this.waiters.splice(0)) w.reject(new Error("node link closed"));
    });
    ws.addEventListener("message", (e) => {
      const text = String(e.data);
      if (!text.startsWith("{")) {
        this.texts.push(text);
        return;
      }
      const frame = JSON.parse(text) as Frame;
      this.frames.push(frame);
      const i = this.waiters.findIndex((w) => w.match(frame));
      if (i >= 0) this.waiters.splice(i, 1)[0]!.resolve(frame);
      else this.unclaimed.push(frame);
    });
  }

  static async connect(baseUrl: string, token: string, node: NodeId): Promise<FakeNode> {
    const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/node/connect`, { headers: { authorization: `Bearer ${token}` } } as never);
    const fake = new FakeNode(ws, node);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("node link failed to open")));
    });
    return fake;
  }

  send(frame: unknown): void {
    this.ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  /**
   * Resolves with the first frame matching `match`: one already received that no earlier call
   * claimed, or else the next to arrive. With `fresh`, only frames arriving from now on count.
   */
  next<T extends Frame>(match: (f: Frame) => boolean, ms = 10_000, fresh = false): Promise<T> {
    const i = fresh ? -1 : this.unclaimed.findIndex(match);
    if (i >= 0) return Promise.resolve(this.unclaimed.splice(i, 1)[0] as T);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no matching frame in ${ms} ms; got ${JSON.stringify(this.frames.slice(-5))}`)), ms);
      this.waiters.push({
        match,
        resolve: (f) => {
          clearTimeout(timer);
          resolve(f as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  async hello(name = "fake", capabilities: NodeCapabilities = FAKE_CAPABILITIES): Promise<Frame> {
    const welcome = this.next((f) => f.t === "welcome", 10_000, true);
    this.send({
      t: "hello",
      protocol: 1,
      node: this.node,
      name,
      version: "fake-0",
      capabilities,
      pending_events: 0,
    });
    return welcome;
  }

  /**
   * The whole capability set after a harness changed state (M5 §1.4). A node sends it only after a
   * welcome with `capability_updates`; the fake sends it whenever asked, so tests can send it early.
   */
  capabilities(capabilities: NodeCapabilities): void {
    this.send({ t: "capabilities", capabilities });
  }

  /** The next `SetLogin` the control plane sends; answer it with `setLoginResult`. */
  setLogin(ms?: number): Promise<SetLoginFrame> {
    return this.next<SetLoginFrame>((f) => f.t === "set_login", ms);
  }

  setLoginResult(call: LoginCallId, outcome: SetLoginOutcome): void {
    this.send({ t: "set_login_result", call, outcome });
  }

  /** The next `LoginsOff` frame. With `fresh`, only one sent from now on. */
  loginsOff(fresh = false, ms?: number): Promise<LoginsOffFrame> {
    return this.next<LoginsOffFrame>((f) => f.t === "logins_off", ms, fresh);
  }

  /** A native tool call as a hub forwards it (M3 §1.6), and its reply. */
  async coord(session: SessionId, tool: string, args: unknown, call = `hc_${ulid()}`, ms = 30_000, fork: ForkRef | null = null): Promise<Extract<Frame, { t: "coord_reply" }>["reply"] & { call: string }> {
    const reply = this.next<Extract<Frame, { t: "coord_reply" }>>((f) => f.t === "coord_reply" && f.call === call, ms, true);
    this.send({ t: "coord", call, session, tool, args, ...(fork ? { fork } : {}) });
    return { ...(await reply).reply, call };
  }

  /** Sends events one batch each, in order, failing on a reject. */
  async emit(session: SessionId, drafts: Draft[]): Promise<void> {
    for (const d of drafts) {
      const r = await this.batch(session, [this.event(session, d)]);
      if (r.t === "reject") throw new Error(`rejected: ${JSON.stringify(r)}`);
    }
  }

  /** A node event for `session` with the next node_seq and a fresh node eid. */
  event(session: SessionId, d: Draft): NodeEvent {
    const n = (this.nodeSeq.get(session) ?? 0) + 1;
    this.nodeSeq.set(session, n);
    return {
      v: 1,
      eid: `${this.node}/ev_${ulid()}` as EventId,
      ts: new Date().toISOString(),
      actor: d.actor ?? { kind: "node", node: this.node },
      causation_id: d.causation_id ?? null,
      node_seq: n,
      type: d.type,
      payload: d.payload,
    } as NodeEvent;
  }

  /** Sends one batch and waits for its ack or reject. */
  async batch(session: SessionId, events: NodeEvent[]): Promise<Extract<Frame, { t: "ack" | "reject" }>> {
    const reply = this.next<Extract<Frame, { t: "ack" | "reject" }>>((f) => (f.t === "ack" || f.t === "reject") && f.session === session, 10_000, true);
    this.send({ t: "events", session, events });
    return reply;
  }

  job(session?: SessionId, ms?: number): Promise<JobFrame> {
    return this.next<JobFrame>((f) => f.t === "job" && (session === undefined || f.session === session), ms);
  }

  ack(job: JobFrame, ok = true): void {
    this.send({ t: "job_ack", session: job.session, seq: job.seq, result: ok ? { ok: true } : { ok: false, reason: "fake" } });
  }

  async ping(): Promise<string> {
    const before = this.texts.length;
    this.ws.send("ping");
    const end = Date.now() + 5000;
    while (this.texts.length === before) {
      if (Date.now() > end) throw new Error("no pong");
      await new Promise((r) => setTimeout(r, 10));
    }
    return this.texts[before]!;
  }

  close(): void {
    this.ws.close();
  }
}

/** One later turn as a node runs it: `running`, the answer, the turn's result, `idle`. */
export async function answerPrompt(fake: FakeNode, session: SessionId, turn: number, text: string): Promise<void> {
  const turnEvents: Draft[] = [
    { type: "status", payload: { state: "running", turn } },
    { type: "message_chunk", payload: { channel: "answer", text, parts: 1, meta: [null] } },
    { type: "result", payload: { turn, text, stop_reason: "end_turn", checks: [] } },
    { type: "status", payload: { state: "idle", turn } },
  ];
  const r = await fake.batch(session, turnEvents.map((d) => fake.event(session, d)));
  if (r.t === "reject") throw new Error(`rejected: ${JSON.stringify(r)}`);
}

/** Replays `script` into each started session. Runs until the socket closes. */
export async function replay(fake: FakeNode, script: Draft[], log: (s: string) => void = console.log): Promise<void> {
  for (;;) {
    const job = await fake.job(undefined, 24 * 3600_000);
    fake.ack(job);
    if (job.body.kind === "prompt") {
      await answerPrompt(fake, job.session, job.body.turn, job.body.text);
      log(`TURN ${job.session} ${job.body.turn}`);
      continue;
    }
    if (job.body.kind !== "start_session") continue;
    const session = job.session;
    log(`START ${session}`);
    for (const d of [{ type: "status", payload: { state: "starting" } }, { type: "status", payload: { state: "running" } }, ...script] as Draft[]) {
      const r = await fake.batch(session, [fake.event(session, d)]);
      if (r.t === "reject") throw new Error(`rejected: ${JSON.stringify(r)}`);
      if (d.type === "approval_request") {
        const want = (d.payload as { request_id: string }).request_id;
        for (;;) {
          const decision = await fake.job(session, 24 * 3600_000);
          fake.ack(decision);
          const body: Job = decision.body;
          if (body.kind === "approval_decision" && body.decision.request_id === want) break;
          if (body.kind === "cancel") return log(`CANCELLED ${session}`);
        }
      }
    }
    log(`DONE ${session} seq ${(fake.frames.at(-1) as { acks?: { seq: Seq }[] }).acks?.at(-1)?.seq}`);
  }
}

export async function main(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { url: { type: "string" }, token: { type: "string" }, node: { type: "string" }, script: { type: "string" } } });
  const { readFileSync } = await import("node:fs");
  const fake = await FakeNode.connect(values.url!, values.token!, values.node as NodeId);
  await fake.hello();
  setInterval(() => fake.send("ping"), 15_000).unref();
  console.log(`CONNECTED ${values.node}`);
  await replay(fake, JSON.parse(readFileSync(values.script!, "utf8")) as Draft[]);
}
