// Starts the real workerd binary on apps/control-plane/workerd.capnp. Used by dev-local.ts and
// by the tests, so both run the exact config and bundle that ships.
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";

export const appDir = join(import.meta.dirname, "..");
export const capnp = join(appDir, "workerd.capnp");
/** The binary itself: pnpm's .bin/workerd is a shell shim, and killing the shim leaves workerd holding the port. */
export const workerdBin = process.env.WORKERD_BIN ?? join(appDir, "node_modules/workerd/bin/workerd");

/** workerd waits for open WebSockets to close on SIGTERM; after this it gets SIGKILL. */
const GRACE_MS = 2000;

export interface WorkerdOptions {
  data: string;
  port: number;
  /** Second socket, `host:port`, for a LAN or Tailscale address. */
  listen?: string;
  env?: Record<string, string>;
  quiet?: boolean;
  /** A workerd config other than workerd.capnp (a bundle built by `buildBundle`). */
  config?: string;
}

export interface Workerd {
  proc: ChildProcess;
  port: number;
  lanPort: number;
  url: string;
  stderr: string[];
  exited: Promise<number | null>;
  kill(signal?: NodeJS.Signals): Promise<void>;
}

/** A port the kernel just handed out and released. Another socket may take it before it is bound again: see `onFreePort`. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer().once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Runs `start` on a free port, and again on another when the bind failed because something took
 * the port first. For a server whose own URL is in its env, so the port must be known before it binds.
 */
export async function onFreePort<T>(start: (port: number) => Promise<T>, tries = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await start(await freePort());
    } catch (e) {
      if (i >= tries || !String((e as Error).message).includes("Address already in use")) throw e;
    }
  }
}

export async function startWorkerd(o: WorkerdOptions): Promise<Workerd> {
  mkdirSync(o.data, { recursive: true });
  const args = ["serve", o.config ?? capnp, "--control-fd=3", "-s", `http=127.0.0.1:${o.port}`, "-s", `lan=${o.listen ?? "127.0.0.1:0"}`, "-d", `do-disk=${o.data}`];
  const proc = spawn(workerdBin, args, {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...o.env },
    stdio: ["ignore", "inherit", "pipe", "pipe"],
  });
  const stderr: string[] = [];
  createInterface({ input: proc.stderr! }).on("line", (l) => {
    stderr.push(l);
    if (!o.quiet) process.stderr.write(`[workerd] ${l}\n`);
  });
  const exited = new Promise<number | null>((resolve) => proc.on("exit", (code) => resolve(code)));
  const ports = new Map<string, number>();
  const control = createInterface({ input: proc.stdio[3] as NodeJS.ReadableStream });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`workerd did not listen in 10 s: ${stderr.join("\n")}`)), 10_000);
    control.on("line", (line) => {
      const ev = JSON.parse(line) as { event: string; socket: string; port: number };
      if (ev.event === "listen") ports.set(ev.socket, ev.port);
      if (ports.has("http") && ports.has("lan")) {
        clearTimeout(timer);
        resolve();
      }
    });
    // "close", not "exit": by then every stderr line is read, so the reason is in the message.
    proc.once("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`workerd exited ${code} before listening: ${stderr.join("\n")}`));
    });
  });
  return {
    proc,
    port: ports.get("http")!,
    lanPort: ports.get("lan")!,
    url: `http://127.0.0.1:${ports.get("http")}`,
    stderr,
    exited,
    async kill(signal = "SIGTERM") {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      proc.kill(signal);
      const drained = await Promise.race([exited.then(() => true), new Promise((r) => setTimeout(() => r(false), GRACE_MS))]);
      if (!drained) {
        proc.kill("SIGKILL");
        await exited;
      }
    },
  };
}

/**
 * Bundles `entry` (a path under src/, or source text importing from it) into `<out>/worker.js` the
 * way build.mjs does, without the PWA, and writes `<out>/workerd.capnp` embedding it. Returns the
 * config path for `startWorkerd({ config })`.
 */
export async function buildBundle(entry: { file: string } | { source: string }, out: string): Promise<string> {
  const { build } = await import("esbuild");
  mkdirSync(out, { recursive: true });
  await build({
    ...("file" in entry ? { entryPoints: [entry.file] } : { stdin: { contents: entry.source, resolveDir: join(appDir, "src"), loader: "ts", sourcefile: "entry.ts" } }),
    outfile: join(out, "worker.js"),
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    external: ["cloudflare:workers", "node:*"],
    logLevel: "warning",
    plugins: [
      {
        name: "web-assets",
        setup(b) {
          b.onResolve({ filter: /^alethio:web-assets$/ }, (a) => ({ path: a.path, namespace: "web-assets" }));
          b.onLoad({ filter: /.*/, namespace: "web-assets" }, () => ({ contents: 'export const ASSETS = {}; export const CSP = "";', loader: "js" }));
        },
      },
    ],
  });
  return configFor(join(out, "worker.js"));
}

/** A workerd config beside `bundle` (a `worker.js` built for this app) that embeds it instead of dist/. */
export function configFor(bundle: string): string {
  const config = join(dirname(bundle), "workerd.capnp");
  writeFileSync(config, readFileSync(capnp, "utf8").replace('embed "dist/worker.js"', `embed "${basename(bundle)}"`));
  return config;
}
