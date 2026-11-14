// A small ACP client for the M5.2 probe: newline-delimited JSON-RPC over a child's stdio. The
// wire log keeps method names, ids and error codes only, never a prompt, a reply or a tool output.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

export class Rpc {
  constructor(child, wireLog = null) {
    this.child = child;
    this.next = 1;
    this.pending = new Map();
    this.handlers = {};
    this.listeners = [];
    this.wireLog = wireLog;
    this.methodsIn = [];
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        this.log("in", msg);
        this.dispatch(msg);
      }
    });
    child.on("exit", (code, sig) => {
      for (const p of this.pending.values()) p.reject(new Error(`agent exited ${code ?? sig}`));
      this.pending.clear();
    });
  }
  log(dir, msg) {
    if (msg.method) this.methodsIn.push(`${dir}:${msg.method}`);
    if (!this.wireLog) return;
    const kind = msg.method ? `${msg.method}${msg.params?.update?.sessionUpdate ? `/${msg.params.update.sessionUpdate}` : ""}` : msg.error ? `error:${msg.error.code}` : "result";
    appendFileSync(this.wireLog, `${JSON.stringify({ dir, at: Date.now(), id: msg.id ?? null, kind })}\n`);
  }
  send(msg) {
    this.log("out", msg);
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }
  request(method, params, timeoutMs = 60_000) {
    const id = this.next++;
    this.send({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve: (v) => (clearTimeout(t), resolve(v)), reject: (e) => (clearTimeout(t), reject(e)) });
    });
  }
  notify(method, params) {
    this.send({ jsonrpc: "2.0", method, params });
  }
  async dispatch(msg) {
    if (msg.id !== undefined && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      return msg.error ? p.reject(Object.assign(new Error(msg.error.message ?? "rpc error"), { rpc: msg.error })) : p.resolve(msg.result);
    }
    for (const l of this.listeners) l(msg);
    if (msg.id === undefined) return;
    const h = this.handlers[msg.method];
    if (!h) return this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not handled by the probe" } });
    try {
      this.send({ jsonrpc: "2.0", id: msg.id, result: await h(msg.params) });
    } catch (e) {
      this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: e.message } });
    }
  }
}

export function spawnGroup(cmd, args, { env, cwd, stderrLog }) {
  const child = spawn(cmd, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  child.stderrTail = "";
  child.stderr.on("data", (d) => {
    if (stderrLog) appendFileSync(stderrLog, d);
    child.stderrTail = (child.stderrTail + d).slice(-4000);
  });
  child.exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
  return child;
}

export const killGroup = (child) => {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {}
};
