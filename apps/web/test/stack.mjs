// A private control plane for the web checks: the control plane's Worker, built by its own
// build.mjs with this build of apps/web/dist, next to a copy of its workerd.capnp, under
// apps/web/.e2e/. The control plane's own dist/ is never written, so its tests and these never share a file.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { bootstrapCodes, mintCode } from "../../control-plane/dev/codes.ts";
import { onFreePort } from "../../control-plane/dev/workerd.ts";

const web = join(import.meta.dirname, "..");
const cp = join(web, "../control-plane");
const workerdBin = process.env.WORKERD_BIN ?? join(web, "node_modules/workerd/bin/workerd");

/** Builds apps/web, then the Worker with those assets into `<dir>/cp/` through the control plane's own build. */
export async function bundle(dir) {
  execFileSync(process.execPath, [join(web, "build.mjs")], { stdio: "inherit" });
  const out = join(dir, "cp");
  mkdirSync(join(out, "dist"), { recursive: true });
  copyFileSync(join(cp, "workerd.capnp"), join(out, "workerd.capnp"));
  execFileSync(process.execPath, [join(cp, "build.mjs"), "--out", join(out, "dist")], { stdio: ["ignore", "ignore", "inherit"] });
  return { capnp: join(out, "workerd.capnp") };
}

function startWorkerd(capnp, data, port, env) {
  const proc = spawn(workerdBin, ["serve", capnp, "--control-fd=3", "-s", `http=127.0.0.1:${port}`, "-s", "lan=127.0.0.1:0", "-d", `do-disk=${data}`], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    stdio: ["ignore", "ignore", "pipe", "pipe"],
  });
  const stderr = [];
  createInterface({ input: proc.stderr }).on("line", (l) => stderr.push(l));
  const exited = new Promise((r) => proc.on("exit", r));
  const listening = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`workerd did not listen: ${stderr.join("\n")}`)), 10_000);
    createInterface({ input: proc.stdio[3] }).on("line", (line) => {
      if (JSON.parse(line).socket === "http") {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.once("close", (code) => reject(new Error(`workerd exited ${code}: ${stderr.join("\n")}`)));
  });
  return { proc, exited, listening, stderr };
}

/**
 * A running control plane on a free port with fresh storage and one node, one device and one
 * viewer bootstrap code (the desktop's, M5). `o.env` adds bindings (a deployment's identity, the
 * shared secrets; `ALETHIO_CP_URL` is the stack's own URL); `o.capnp` reuses a bundle another
 * stack built, so two deployments run the same Worker.
 */
export async function stack(dir, o = {}) {
  const { capnp } = o.capnp ? { capnp: o.capnp } : await bundle(dir);
  const codes = bootstrapCodes();
  const viewer = mintCode("viewer", [codes.node.id, codes.device.id]);
  const started = await onFreePort(async (port) => {
    const data = join(dir, `data-${port}`);
    mkdirSync(data, { recursive: true });
    const origin = `http://127.0.0.1:${port}`;
    const env = { ALETHIO_ORIGINS: origin, ALETHIO_BOOTSTRAP_CODES: `${codes.env},${viewer.entry}`, ...(o.env?.ALETHIO_CP_ID ? { ALETHIO_CP_URL: origin } : {}), ...(o.env ?? {}) };
    const wd = startWorkerd(capnp, data, port, env);
    await wd.listening;
    return { port, data, origin, env, wd };
  });
  const { port, data, origin, env } = started;
  let wd = started.wd;
  const s = {
    url: origin,
    capnp,
    data,
    codes: { node: codes.node.code, device: codes.device.code, viewer: viewer.code },
    async kill(signal = "SIGKILL") {
      wd.proc.kill(signal);
      await wd.exited;
    },
    async start() {
      wd = startWorkerd(capnp, data, port, env);
      await wd.listening;
    },
    stop: () => s.kill("SIGKILL"),
    async claimNode(name = "laptop") {
      const r = await fetch(`${origin}/api/pair/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: s.codes.node, kind: "node", name }) });
      if (!r.ok) throw new Error(`node claim: ${r.status} ${await r.text()}`);
      return r.json();
    },
    /** Runs SQL on the SessionDO file that holds `where`; workerd must be stopped. */
    writeSessionDO(where, statements) {
      const dirDO = join(data, "control-plane-SessionDO");
      const script = `
import sqlite3, sys, os
hits = 0
for f in os.listdir(sys.argv[1]):
    if not f.endswith(".sqlite") or f == "metadata.sqlite":
        continue
    c = sqlite3.connect(os.path.join(sys.argv[1], f))
    try:
        if c.execute(sys.argv[2]).fetchone():
            hits += 1
            for s in sys.argv[3:]:
                c.execute(s)
            c.commit()
    except sqlite3.OperationalError:
        pass
    c.close()
print(hits)`;
      return Number(execFileSync("python3", ["-c", script, dirDO, where, ...statements], { encoding: "utf8" }).trim());
    },
  };
  return s;
}
