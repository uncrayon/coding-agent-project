// Builds the PWA into dist/: app.js and app.css from src, the static files in public/, and
// the latin woff2 subsets of the two font families. The control plane inlines dist/ (its build.mjs).
import { build } from "esbuild";
import { copyFileSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const here = import.meta.dirname;
const dist = join(here, "dist");
const require = createRequire(import.meta.url);

const FONTS = [
  ["@fontsource/instrument-sans", "instrument-sans-latin-400-normal.woff2"],
  ["@fontsource/instrument-sans", "instrument-sans-latin-500-normal.woff2"],
  ["@fontsource/instrument-sans", "instrument-sans-latin-600-normal.woff2"],
  ["@fontsource/ibm-plex-mono", "ibm-plex-mono-latin-400-normal.woff2"],
];

rmSync(dist, { recursive: true, force: true });
cpSync(join(here, "public"), dist, { recursive: true });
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
