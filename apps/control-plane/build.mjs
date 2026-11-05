// Bundles the Worker into dist/worker.js with the PWA from apps/web/dist inlined as the
// `alethio:web-assets` module, then fails if the gzipped bundle is over the budget.
import { build } from "esbuild";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";

const here = import.meta.dirname;
const webDist = join(here, "../web/dist");
const BUDGET = 1 << 20;

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function assets() {
  if (!existsSync(webDist)) return {};
  const out = {};
  for (const file of walk(webDist)) {
    const ext = file.slice(file.lastIndexOf("."));
    out[`/${relative(webDist, file).split("\\").join("/")}`] = [TYPES[ext] ?? "application/octet-stream", readFileSync(file).toString("base64")];
  }
  return out;
}

const webAssets = assets();
await build({
  entryPoints: [join(here, "src/index.ts")],
  outfile: join(here, "dist/worker.js"),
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
        b.onLoad({ filter: /.*/, namespace: "web-assets" }, () => ({
          contents: `export const ASSETS = ${JSON.stringify(webAssets)};`,
          loader: "js",
        }));
      },
    },
  ],
});

const gz = gzipSync(readFileSync(join(here, "dist/worker.js"))).length;
console.log(`OBSERVE web_assets: ${Object.keys(webAssets).length} files${existsSync(webDist) ? "" : " (apps/web/dist absent)"}`);
console.log(`OBSERVE bundle_gzip_bytes: ${gz} budget ${BUDGET}`);
if (gz > BUDGET) {
  console.error(`FAIL bundle is ${gz} gzipped bytes, over the ${BUDGET} budget`);
  process.exit(1);
}
