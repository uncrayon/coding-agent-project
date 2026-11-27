// The landing page inlines Rótulo colour tokens; this keeps them equal to apps/desktop/ui/rotulo.css.
// Each preset block on the page must declare every Rótulo token the page uses, with the app's exact value.
//
//   node scripts/check-site-tokens.mjs [site.html] [rotulo.css]
// Prints OK or FAIL lines; exits non-zero on any FAIL.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dirname, "..");
const [sitePath = join(repo, "site/index.html"), rotuloPath = join(repo, "apps/desktop/ui/rotulo.css")] = process.argv.slice(2);

/** The page's preset blocks, by selector, and the Rótulo preset each must copy. */
const SITE_BLOCKS = [
  [":root", "original"],
  [':root:not([data-theme="light"])', "low-light"],
  [':root[data-theme="dark"]', "low-light"],
];

/** Custom properties of every rule whose selector is exactly `selector`, merged in source order. */
function declarations(css, selector) {
  const props = new Map();
  let found = false;
  for (const [, sel, body] of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (sel.trim() !== selector) continue;
    found = true;
    for (const [, name, value] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) props.set(name, value.trim().replace(/\s+/g, " ").toLowerCase());
  }
  return found ? props : null;
}

const site = readFileSync(sitePath, "utf8");
const css = site.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
const rotulo = readFileSync(rotuloPath, "utf8");
const presets = new Map(["original", "low-light"].map((p) => [p, declarations(rotulo, `[data-preset="${p}"]`)]));
const rotuloNames = new Set([...presets.values()].flatMap((p) => (p ? [...p.keys()] : [])));
const used = new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]).filter((n) => rotuloNames.has(n)));

let failed = false;
const fail = (line) => {
  failed = true;
  console.log(`FAIL ${line}`);
};
for (const [preset, tokens] of presets) if (!tokens) fail(`${rotuloPath} has no [data-preset="${preset}"] block`);
for (const [selector, preset] of SITE_BLOCKS) {
  const block = declarations(css, selector);
  const tokens = presets.get(preset);
  if (!block) {
    fail(`site: no ${selector} block (the ${preset} preset)`);
    continue;
  }
  if (!tokens) continue;
  for (const name of used) if (!block.has(name)) fail(`site ${selector}: ${name} is used but not declared (${preset}: ${tokens.get(name)})`);
  for (const [name, value] of block)
    if (rotuloNames.has(name) && tokens.get(name) !== value) fail(`site ${selector}: ${name} is ${value}, ${preset} has ${tokens.get(name) ?? "no such token"}`);
}
const themeColors = [...site.matchAll(/<meta name="theme-color" content="([^"]+)"/g)].map((m) => m[1].toLowerCase());
const rails = [presets.get("original")?.get("--rail"), presets.get("low-light")?.get("--rail")];
if (JSON.stringify(themeColors) !== JSON.stringify(rails)) fail(`site theme-color ${themeColors.join(", ")} should be the rails ${rails.join(", ")}`);
if (!failed) console.log(`OK site tokens: ${used.size} Rótulo tokens match original and low-light in ${rotuloPath}`);
process.exit(failed ? 1 : 0);
