#!/usr/bin/env node
// agentctl: deploy, replicate, promote and migrate the user's control plane (docs/M4-PLAN.md §1.5).
// No dependencies: HTTP is fetch, Cloudflare goes through apps/control-plane's installed wrangler.
import { parseArgs } from "node:util";
import { DEFAULT_STATE, login, readStdinLines } from "./client.ts";
import { digest, migrate, promote, replicate, status, wipe } from "./cmd-repl.ts";
import { deployCloudflare } from "./cmd-deploy.ts";
import { ensureEnvProxy } from "./proxy.ts";

const USAGE = `usage:
  agentctl login     --cp <url> --code-stdin [--state f]
  agentctl deploy cloudflare --name alethio-dev --cp-id cf --cp-index 2 --repl-secret-stdin --seal-key-stdin
                     [--bootstrap-codes-file f] [--allow-wipe-for <minutes>] [--bundle f] [--origin <url>]
  agentctl status    --cp <url> [--objects]
  agentctl replicate --from <url> --to <url> [--sync|--async]
  agentctl promote   --to <cp> --cp <url> [--force --acknowledge-lag n]
  agentctl migrate   --from <url> --to <url>
  agentctl digest    --cp <url> --repl-secret-stdin [--object <name>]
  agentctl wipe      --cp <url> --repl-secret-stdin`;

export async function main(argv: string[]): Promise<unknown> {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      cp: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      state: { type: "string", default: DEFAULT_STATE },
      "code-stdin": { type: "boolean", default: false },
      name: { type: "string", default: "alethio-dev" },
      "cp-id": { type: "string" },
      "cp-index": { type: "string" },
      "repl-secret-stdin": { type: "boolean", default: false },
      "seal-key-stdin": { type: "boolean", default: false },
      "bootstrap-codes-file": { type: "string" },
      "allow-wipe-for": { type: "string" },
      bundle: { type: "string" },
      origin: { type: "string", multiple: true, default: [] },
      objects: { type: "boolean", default: false },
      object: { type: "string" },
      sync: { type: "boolean", default: false },
      async: { type: "boolean", default: false },
      "refresh-links": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "acknowledge-lag": { type: "string" },
    },
  });
  const need = (k: keyof typeof o): string => {
    const v = o[k];
    if (typeof v !== "string" || !v) throw new Error(`--${String(k)} is required\n${USAGE}`);
    return v;
  };
  switch (positionals[0]) {
    case "login": {
      const [code] = await readStdinLines(1);
      return { device: await login(o.state!, need("cp"), code!) };
    }
    case "deploy": {
      if (positionals[1] !== "cloudflare") throw new Error(USAGE);
      if (!o["repl-secret-stdin"] || !o["seal-key-stdin"]) throw new Error("deploy needs --repl-secret-stdin and --seal-key-stdin (two lines on stdin)");
      const [replSecret, sealKey] = await readStdinLines(2);
      const { readFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { APP } = await import("./cmd-deploy.ts");
      return deployCloudflare({
        name: o.name!,
        cpId: need("cp-id"),
        cpIndex: Number(need("cp-index")),
        bundle: o.bundle ?? join(APP, "dist/worker.js"),
        replSecret: replSecret!,
        sealKey: sealKey!,
        bootstrapCodes: o["bootstrap-codes-file"] ? readFileSync(o["bootstrap-codes-file"], "utf8").trim() : null,
        allowWipeForMinutes: o["allow-wipe-for"] ? Number(o["allow-wipe-for"]) : null,
        origins: o.origin ?? [],
      });
    }
    case "status":
      return status(o.state!, need("cp"), o.objects!);
    case "replicate":
      return replicate(o.state!, need("from"), need("to"), o.sync ? true : o.async ? false : null);
    case "promote":
      return promote(o.state!, need("cp"), need("to"), o.force!, o["acknowledge-lag"] === undefined ? null : Number(o["acknowledge-lag"]));
    case "migrate":
      return migrate(o.state!, need("from"), need("to"));
    case "digest": {
      const [secret] = await readStdinLines(1);
      return digest(need("cp"), secret!, o.object ?? null);
    }
    case "wipe": {
      const [secret] = await readStdinLines(1);
      return wipe(need("cp"), secret!);
    }
    default:
      throw new Error(USAGE);
  }
}

if (import.meta.main) {
  ensureEnvProxy();
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
  } catch (e) {
    console.error(String((e as Error).message ?? e));
    process.exitCode = 1;
  }
}
