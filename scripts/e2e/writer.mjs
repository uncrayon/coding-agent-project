// The deterministic data plane of scripts/e2e/m4.mjs (docs/M4-PLAN.md §6). It runs inside m4.mjs, so
// it shares the pid node 1 trusts (`--unsafe-trust-peer-pid`), and acts as a live session's agent
// through the node's MCP hub: every `everyMs` it calls `board__add` with task id `<prefix>-<n>`
// (a SwarmDO coord, a TaskBoardDO write and an `mcp_call` event in the session's log). A reply that
// says the control plane is moving, draining or does not know the outcome is retried with the same
// task id; the acked set is the ground truth for "acked".

/** Replies that mean "not applied yet, or not known": the same task id is sent again. */
const RETRY = /draining|unknown_outcome|unknown outcome|read_only|read-only|moved|not connected|unavailable|timed? ?out|503|502|409|link|reconnect|closed/i;
/** A retried add that finds its own task already there was applied by an earlier try. */
const PRESENT = /already exists|exists|duplicate|taken/i;

export class Writer {
  /** `call(tool, args)` resolves `{ isError, text }` from the hub. */
  constructor({ call, prefix = "w", everyMs = 250, log = () => {} }) {
    Object.assign(this, { call, prefix, everyMs, log });
    this.sent = new Set();
    this.acked = new Map();
    this.ackedAt = [];
    this.retried = 0;
    this.errors = [];
    this.n = 0;
    this.paused = false;
    this.stopped = true;
  }

  start() {
    this.stopped = false;
    this.startedAt = Date.now();
    this.done = this.loop();
    return this;
  }

  async loop() {
    while (!this.stopped) {
      if (this.paused) {
        await sleep(50);
        continue;
      }
      const t0 = Date.now();
      await this.one(`${this.prefix}-${++this.n}`);
      await sleep(Math.max(0, this.everyMs - (Date.now() - t0)));
    }
  }

  async one(id) {
    this.sent.add(id);
    const end = Date.now() + 90_000;
    for (let attempt = 0; ; attempt++) {
      let r;
      try {
        r = await this.call("board__add", { task: id, title: id, files: [] });
      } catch (e) {
        r = { isError: true, text: `transport: ${e.message ?? e}` };
      }
      if (!r.isError) {
        this.acked.set(id, { at: Date.now(), attempt });
        this.ackedAt.push(Date.now());
        return;
      }
      if (attempt > 0 && PRESENT.test(r.text)) {
        this.acked.set(id, { at: Date.now(), attempt, present: true });
        this.ackedAt.push(Date.now());
        return;
      }
      if (!RETRY.test(r.text) || Date.now() > end) {
        this.errors.push({ id, text: String(r.text).slice(0, 300) });
        this.log(`writer ${id}: ${String(r.text).slice(0, 200)}`);
        return;
      }
      this.retried++;
      this.last = String(r.text).slice(0, 200);
      await sleep(250);
    }
  }

  /** Waits for the call in flight, then holds. */
  async pause() {
    this.paused = true;
    const n = this.n;
    await sleep(this.everyMs * 2);
    return n;
  }

  resume() {
    this.paused = false;
  }

  async stop() {
    this.stopped = true;
    await this.done;
  }

  /** The longest gap between two consecutive acks, a measure of the write pause a promotion caused. */
  longestGapMs(from = 0, to = Infinity) {
    const at = this.ackedAt.filter((t) => t >= from && t <= to);
    let g = 0;
    for (let i = 1; i < at.length; i++) g = Math.max(g, at[i] - at[i - 1]);
    return g;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
