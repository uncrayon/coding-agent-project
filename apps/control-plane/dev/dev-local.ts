// Runs the control plane locally on workerd, or checks the local setup with --check.
//
//   dev-local [--data DIR] [--port N] [--listen HOST:PORT] [--enroll-node-cmd CMD]
//   dev-local --check
//
// On a data dir it creates, it mints one node and one device bootstrap code. workerd only gets
// their salted PBKDF2. The node code goes to CMD on stdin when given, otherwise it is printed.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { bootstrapCodes } from "./codes.ts";
import { appDir, capnp, configFor, startWorkerd, workerdBin } from "./workerd.ts";

const { values: opt } = parseArgs({
  options: {
    data: { type: "string", default: join(appDir, "../../.data/control-plane") },
    port: { type: "string", default: "8790" },
    listen: { type: "string" },
    "enroll-node-cmd": { type: "string" },
    check: { type: "boolean", default: false },
    "cp-id": { type: "string" },
    "cp-index": { type: "string" },
    "cp-url": { type: "string" },
    "repl-secret-stdin": { type: "boolean", default: false },
    "seal-key-stdin": { type: "boolean", default: false },
    "outbound-via": { type: "string" },
    "force-after-ms": { type: "string" },
    "allow-wipe-for": { type: "string" },
    bundle: { type: "string" },
  },
});

const observe = (k: string, v: string) => console.log(`OBSERVE ${k}: ${v}`);

function build(): void {
  const out = execFileSync(process.execPath, [join(appDir, "build.mjs")], { encoding: "utf8" });
  process.stdout.write(out);
}

function origins(port: number, listen?: string): string {
  const list = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  if (listen) list.push(`http://${listen}`);
  return list.join(",");
}

const CELLD_KEYS = new Set(["$schema", "name", "main", "no_bundle", "compatibility_date", "compatibility_flags", "durable_objects", "migrations", "vars", "services", "triggers"]);

function lintWrangler(): string {
  const text = readFileSync(join(appDir, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "");
  const cfg = JSON.parse(text) as Record<string, unknown> & {
    name: string;
    durable_objects: { bindings: { class_name: string }[] };
    migrations: Record<string, unknown>[];
  };
  const extra = Object.keys(cfg).filter((k) => !CELLD_KEYS.has(k));
  if (extra.length) return `cloudflare-only keys ${extra.join(", ")}`;
  if (cfg.name !== "control-plane") return `worker name ${cfg.name}`;
  const badMigration = cfg.migrations.flatMap((m) => Object.keys(m)).filter((k) => k !== "tag" && k !== "new_sqlite_classes");
  if (badMigration.length) return `migration keys ${badMigration.join(", ")}`;
  const wranglerClasses = cfg.durable_objects.bindings.map((b) => b.class_name).sort().join(",");
  const migrated = cfg.migrations.flatMap((m) => m.new_sqlite_classes as string[]).sort().join(",");
  const capnpClasses = [...readFileSync(capnp, "utf8").matchAll(/className = "(\w+)"/g)].map((m) => m[1]).sort().join(",");
  if (wranglerClasses !== capnpClasses || migrated !== capnpClasses) return `classes differ: wrangler ${wranglerClasses}, migrations ${migrated}, capnp ${capnpClasses}`;
  const outdir = mkdtempSync(join(tmpdir(), "cp-wrangler-"));
  try {
    execFileSync(join(appDir, "node_modules/.bin/wrangler"), ["deploy", "--dry-run", "--outdir", outdir], {
      cwd: appDir,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", CLOUDFLARE_API_TOKEN: "" },
      stdio: "pipe",
    });
  } catch (e) {
    return `wrangler deploy --dry-run failed: ${(e as { stderr?: Buffer }).stderr?.toString().trim()}`;
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
  return `ok, same classes (${capnpClasses.split(",").length}), no cloudflare-only keys`;
}

const userFiles = (data: string) => {
  const dir = join(data, "control-plane-UserDO");
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite") : [];
};

/** A deployment started with the M4 flags answers hello with its identity, behind the secret. */
async function checkDeployment(port: number, data: string): Promise<{ ok: boolean; hello: string }> {
  const secret = "dev-local-check-secret";
  const env = { ALETHIO_ORIGINS: origins(port), ALETHIO_CP_ID: "local", ALETHIO_CP_INDEX: "1", ALETHIO_CP_URL: `http://127.0.0.1:${port}`, ALETHIO_REPL_SECRET: secret };
  const hello = (wd: { url: string }, bearer: string) =>
    fetch(`${wd.url}/repl/_/hello`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify({ probe: [] }) });
  const wd = await startWorkerd({ data: join(data, "repl"), port, env, quiet: true });
  try {
    const ok = await hello(wd, secret);
    const body = (await ok.json()) as { cp: string; index: number };
    const bad = (await hello(wd, "wrong")).status;
    const good = ok.status === 200 && body.cp === "local" && body.index === 1 && bad === 401;
    return { ok: good, hello: `${ok.status} ${body.cp}/${body.index}, wrong secret ${bad}` };
  } finally {
    await wd.kill();
  }
}

async function check(): Promise<boolean> {
  build();
  const port = Number(opt.port);
  const data = mkdtempSync(join(tmpdir(), "cp-check-"));
  const { device, env: bootstrap } = bootstrapCodes();
  const env = { ALETHIO_ORIGINS: origins(port), ALETHIO_BOOTSTRAP_CODES: bootstrap };
  const results: boolean[] = [];
  const expect = (k: string, v: string, ok: boolean) => {
    observe(k, v);
    results.push(ok);
  };
  try {
    const version = execFileSync(workerdBin, ["--version"], { encoding: "utf8" }).trim();
    expect("workerd", version, version === "workerd 2026-11-04");
    const lint = lintWrangler();
    expect("wrangler_lint", lint, lint.startsWith("ok"));

    let wd = await startWorkerd({ data, port, env, quiet: true });
    const health = await (await fetch(`${wd.url}/healthz`)).text();
    expect("healthz", health, health === "ok");

    const claim = await fetch(`${wd.url}/api/pair/claim`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ code: device.code, kind: "device", name: "check" }),
    });
    const cookie = claim.headers.get("set-cookie")?.split(";")[0] ?? "";
    const before = await (await fetch(`${wd.url}/api/me`, { headers: { cookie } })).text();
    const filesBefore = userFiles(data);
    await wd.kill("SIGKILL");
    wd = await startWorkerd({ data, port, env, quiet: true });
    const after = await (await fetch(`${wd.url}/api/me`, { headers: { cookie } })).text();
    const filesAfter = userFiles(data);
    await wd.kill();
    const same = claim.status === 200 && before === after && filesBefore.length === 1 && filesAfter.join() === filesBefore.join();
    expect("restart_same_storage", same ? "ok" : `claim ${claim.status}, me before ${before}, after ${after}, files ${filesBefore} -> ${filesAfter}`, same);
    const repl = await checkDeployment(port, data);
    expect("repl_hello", repl.hello, repl.ok);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
  const ok = results.every(Boolean);
  console.log(ok ? "RESULT PASS" : "RESULT FAIL");
  return ok;
}

/**
 * The M4 deployment bindings from the flags: identity, the egress relay, and the replication
 * secret and seal key read from stdin (one per line, in that order), never from a file or argv.
 */
async function deploymentEnv(port: number): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  if (opt["cp-id"]) {
    env.ALETHIO_CP_ID = opt["cp-id"];
    env.ALETHIO_CP_INDEX = opt["cp-index"] ?? "1";
    env.ALETHIO_CP_URL = opt["cp-url"] ?? `http://127.0.0.1:${port}`;
  }
  if (opt["outbound-via"]) env.ALETHIO_OUTBOUND_VIA = opt["outbound-via"];
  for (const k of ["ALETHIO_REPL_TICK_MS", "ALETHIO_LIVENESS_MS", "LOGINS_OFF"]) if (process.env[k]) env[k] = process.env[k]!;
  if (opt["force-after-ms"]) env.ALETHIO_FORCE_AFTER_MS = opt["force-after-ms"];
  if (opt["allow-wipe-for"]) env.ALETHIO_WIPE_UNTIL = new Date(Date.now() + Number(opt["allow-wipe-for"]) * 60_000).toISOString();
  const wanted = [opt["repl-secret-stdin"] && "ALETHIO_REPL_SECRET", opt["seal-key-stdin"] && "ALETHIO_SEAL_KEY"].filter(Boolean) as string[];
  if (wanted.length) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    const lines = Buffer.concat(chunks).toString("utf8").split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length < wanted.length) throw new Error(`stdin holds ${lines.length} line(s); ${wanted.join(" and ")} need ${wanted.length}`);
    wanted.forEach((k, i) => (env[k] = lines[i]!));
  }
  return env;
}

async function serve(): Promise<void> {
  const port = Number(opt.port);
  const fresh = !existsSync(opt.data);
  const env: Record<string, string> = { ALETHIO_ORIGINS: origins(port, opt.listen) };
  let nodeCode: string | null = null;
  if (fresh) {
    const { node, device, env: bootstrap } = bootstrapCodes();
    env.ALETHIO_BOOTSTRAP_CODES = bootstrap;
    nodeCode = node.code;
    console.log(`PAIRING_CODE ${device.code} kind=device expires_in=3600s`);
  }
  if (!opt.bundle && !existsSync(join(appDir, "dist/worker.js"))) build();
  Object.assign(env, await deploymentEnv(port));
  const config = opt.bundle ? configFor(opt.bundle) : undefined;
  const wd = await startWorkerd({ data: opt.data, port, ...(opt.listen ? { listen: opt.listen } : {}), env, ...(config ? { config } : {}) });
  if (env.ALETHIO_CP_ID) console.log(`DEPLOYMENT ${env.ALETHIO_CP_ID} index=${env.ALETHIO_CP_INDEX} url=${env.ALETHIO_CP_URL}`);
  console.log(`WORKERD_PID ${wd.proc.pid}`);
  console.log(`LISTENING ${wd.url}`);
  if (opt.listen) {
    console.log(`LISTENING http://${opt.listen.replace(/:\d+$/, "")}:${wd.lanPort}`);
    console.log(`WARNING the device cookie is not Secure on plain HTTP to ${opt.listen}`);
  }
  if (nodeCode && opt["enroll-node-cmd"]) {
    const child = spawn("sh", ["-c", opt["enroll-node-cmd"]], { stdio: ["pipe", "inherit", "inherit"] });
    child.stdin.end(`${nodeCode}\n`);
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    console.log(`ENROLL_NODE exit=${code}`);
  } else if (nodeCode) {
    console.log(`PAIRING_CODE ${nodeCode} kind=node expires_in=3600s`);
  }
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void wd.kill(sig));
  process.exitCode = (await wd.exited) ?? 0;
}

if (opt.check) process.exitCode = (await check()) ? 0 : 1;
else await serve();
