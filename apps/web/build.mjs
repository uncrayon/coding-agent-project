// Builds the PWA into dist/: app.js and app.css from src, the static files in public/, and
// the latin woff2 subsets of the two font families. The control plane inlines dist/ (its build.mjs).
import { build } from "esbuild";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const here = import.meta.dirname;
const dist = join(here, "dist");
const require = createRequire(import.meta.url);

/**
 * The display name from the repo's product.json, the one place it is kept (docs/M5-PLAN.md §1.1).
 * Until that file exists, the working name, so builds that predate it keep working.
 */
function productName() {
  const file = join(here, "../../product.json");
  if (!existsSync(file)) {
    console.warn("apps/web: no product.json at the repo root; using the working name");
    return "Alethio";
  }
  const { name } = JSON.parse(readFileSync(file, "utf8"));
  if (typeof name !== "string" || !name || /[<>&"]/.test(name)) throw new Error(`product.json name ${JSON.stringify(name)} is not a plain display name`);
  return name;
}

const FONTS = [
  ["@fontsource/instrument-sans", "instrument-sans-latin-400-normal.woff2"],
  ["@fontsource/instrument-sans", "instrument-sans-latin-500-normal.woff2"],
  ["@fontsource/instrument-sans", "instrument-sans-latin-600-normal.woff2"],
  ["@fontsource/ibm-plex-mono", "ibm-plex-mono-latin-400-normal.woff2"],
  ["@fontsource/ibm-plex-mono", "ibm-plex-mono-latin-500-normal.woff2"],
  ["@fontsource/ibm-plex-mono", "ibm-plex-mono-latin-600-normal.woff2"],
];

rmSync(dist, { recursive: true, force: true });
cpSync(join(here, "public"), dist, { recursive: true });
copyFileSync(join(here, "../desktop/ui/appearance.js"), join(dist, "appearance.js"));
for (const f of ["index.html", "manifest.webmanifest"]) {
  const path = join(dist, f);
  writeFileSync(path, readFileSync(path, "utf8").replaceAll("%PRODUCT_NAME%", productName()));
}
mkdirSync(join(dist, "fonts"));
for (const [pkg, file] of FONTS) copyFileSync(join(dirname(require.resolve(`${pkg}/package.json`)), "files", file), join(dist, "fonts", file));

await build({
  entryPoints: [
    { in: join(here, "src/main.tsx"), out: "app" },
    { in: join(here, "src/app.css"), out: "app" },
  ],
  outdir: dist,
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
  jsx: "automatic",
  jsxImportSource: "preact",
  external: ["/fonts/*"],
  logLevel: "warning",
});
