// A private control plane for the web checks: the control plane's Worker source bundled with
// this build of apps/web/dist, next to a copy of its workerd.capnp, under apps/web/.e2e/. The
// control plane's own dist/ is never written, so its builder's tests and these never share a file.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { build } from "esbuild";
import { mintCode } from "../../control-plane/dev/codes.ts";

const web = join(import.meta.dirname, "..");
const cp = join(web, "../control-plane");
const workerdBin = process.env.WORKERD_BIN ?? join(web, "node_modules/workerd/bin/workerd");

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

function walk(dir) {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
}

function webAssets(dist) {
  const out = {};
  for (const f of walk(dist)) out[`/${relative(dist, f)}`] = [TYPES[f.slice(f.lastIndexOf("."))] ?? "application/octet-stream", readFileSync(f).toString("base64")];
  return out;
}

/** Builds apps/web, then the Worker with those assets into `<dir>/cp/`. */
export async function bundle(dir) {
  execFileSync(process.execPath, [join(web, "build.mjs")], { stdio: "inherit" });
  const out = join(dir, "cp");
  mkdirSync(join(out, "dist"), { recursive: true });
  copyFileSync(join(cp, "workerd.capnp"), join(out, "workerd.capnp"));
  const assets = webAssets(join(web, "dist"));
  await build({
    entryPoints: [join(cp, "src/index.ts")],
    outfile: join(out, "dist/worker.js"),
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    external: ["cloudflare:workers"],
    logLevel: "warning",
    plugins: [
      {
        name: "web-assets",
        setup(b) {
          b.onResolve({ filter: /^alethio:web-assets$/ }, (a) => ({ path: a.path, namespace: "web-assets" }));
          b.onLoad({ filter: /.*/, namespace: "web-assets" }, () => ({ contents: `export const ASSETS = ${JSON.stringify(assets)};`, loader: "js" }));
        },
      },
    ],
  });
  return { capnp: join(out, "workerd.capnp"), assets: Object.keys(assets).length };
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
    void exited.then((code) => reject(new Error(`workerd exited ${code}: ${stderr.join("\n")}`)));
  });
  return { proc, exited, listening, stderr };
}

/** A running control plane on `port` with fresh storage and one node and one device bootstrap code. */
export async function stack(dir, port) {
  const { capnp } = await bundle(dir);
  const data = join(dir, "data");
  mkdirSync(data, { recursive: true });
  const codes = { node: mintCode(), device: mintCode() };
  const origin = `http://127.0.0.1:${port}`;
  const env = { ALETHIO_ORIGINS: origin, ALETHIO_BOOTSTRAP_CODES: `${codes.node.hash}:node,${codes.device.hash}:device` };
  let wd = startWorkerd(capnp, data, port, env);
  await wd.listening;
  const s = {
    url: origin,
    data,
    codes: { node: codes.node.code, device: codes.device.code },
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
