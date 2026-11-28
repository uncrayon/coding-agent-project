// Bundles the relay Worker into dist/worker.js (docs/CLOUDFLARE-COMPUTE.md §6). Setup copies it
// into the wrangler project it deploys; nothing else is bundled with it.
import { build } from "esbuild";
import { join } from "node:path";

const here = import.meta.dirname;
await build({
  entryPoints: [join(here, "src/worker.ts")],
  outfile: join(here, "dist/worker.js"),
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2023",
  external: ["cloudflare:workers"],
  legalComments: "none",
});
