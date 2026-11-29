// Rótulo design-system document and screen gallery, regenerated from the code.
//   node design/rotulo/build.mjs            capture + html + verify
//   node design/rotulo/build.mjs capture    web and native screenshots into images/ (needs Playwright Chromium)
//   node design/rotulo/build.mjs html       both pages and sources/ from apps/desktop/ui/rotulo.css
//   node design/rotulo/build.mjs verify     links, images, filters and layout at 1440 and 390 px
//   node design/rotulo/build.mjs --check    exit 1 if the committed pages, sources or token json disagree with rotulo.css
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { PRESETS, SCREENS, openScreen } from "../../apps/web/test/gallery.ts";
import { ENGRANE } from "../../apps/web/src/engrane.ts";

const here = import.meta.dirname;
const repo = join(here, "../..");
const ui = join(repo, "apps/desktop/ui");
const read = (path) => readFileSync(path, "utf8");
const e = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const NAMES = { original: "Original", quiet: "Quiet", "low-light": "Low-light" };
const DESCRIPTIONS = {
  original: "Matte sign enamel on warm paper: a cobalt rail, magenta decision bands and orange trim, near-black keylines, painted titles and hard ink offsets on decisions and primary buttons.",
  quiet: "The same signs turned down for long reading: a pale blue rail with plain group labels, one small amber offset on lettering, and no trim or ink offsets.",
  "low-light": "Warm navy for dim rooms. Text is the brightest thing on screen; the wordmark and rail ribbons stay, the ink offsets and trim go.",
};
// Gallery screens drawn from a Claude canvas artboard (sources/canvas-boards.json).
const ARTBOARDS = { "new-task": "Main.dc.html", "live-session": "Session.dc.html", "raw-events": "Events.dc.html", settings: "Settings.dc.html", "high-start": "HighStart.dc.html", "high-working": "HighWorking.dc.html", "high-result": "HighResult.dc.html", "phone-sessions": "PhoneSessions.dc.html", "phone-approval": "PhoneApproval.dc.html", "phone-high": "PhoneHigh.dc.html" };
const NATIVE = [["connections", "Connections"], ["computer", "This computer"], ["access", "Phone & access"]];
const ALL_SCREENS = [
  ...SCREENS.map(({ key, title, width, height }) => ({ key, title, width, height, source: ARTBOARDS[key] ?? null })),
  ...NATIVE.map(([key, label]) => ({ key: `native-${key}`, title: `Settings · ${label}`, width: 1440, height: 900, source: null })),
];
// [screen, name, title, use, element, crop down to (optional)]
const COMPONENTS = [
  ["new-task", "composer", "Composer", "Prompt and execution choices. Keep run scope, model and workspace visible.", '[data-testid="new-task-sheet"]'],
  ["live-session", "approval-card", "Approval card", "The exact command, context and recorded choices under a painted band, with the hard ink offset in Original.", '[data-testid="approval-card"]'],
  ["phone-sessions", "pending-plate", "Pending plate", "Something needs you. Original paints a sign-yellow plate with a keyline border; Quiet a warm wash with a dark amber edge; Low-light a dim amber wash with an amber edge.", '[data-testid="pending-banner"]'],
  ["live-session", "rail","Rail, wordmark and ribbons", "Keylined wordmark with its ✦, the mode switch with the --selection fill and underline, the bold New task button, swallowtail group ribbons.", ".app-sidebar", ".app-sidebar .sidebar-session"],
  ["raw-events", "event-row", "Event row", "Sequence, actor, event type and time. Expand to inspect the recorded payload.", '[data-testid="event-row"]'],
  ["tree", "agent-tree-node", "Agent tree node", "The participant, state, harness and limits together.", '[data-testid="tree-agent"]'],
  ["phone-sessions", "session-list-item", "Session list item", "Title, state and execution metadata together. Selected rows carry text and a border or underline.", ".phone-sessions .row"],
  ["sessions", "engrane-rail", "Engrane icons on the rail", "The Inbox envelope and Settings cog in the rail footer: a --rail-ink body, an --icon-keyline keyline and flap and a 2-unit --icon-shadow offset.", ".sidebar-actions"],
  ["inbox", "engrane-rail-current", "Engrane icons, current page", "Inbox is the current page: the --selection fill and an underline. Original's fill is cream, so the current or hovered icon takes --accent instead of the ink.", ".sidebar-actions"],
  ["sessions", "engrane-header", "Engrane cog in the header button", "The Settings button in the Sessions header: the cog's body in --accent, with the same keyline and offset as the rail.", '[data-testid="open-settings"]'],
];
// Components wider than a tile keep their first 760 px so the text stays legible; the rest are cropped whole.
const WIDE = new Set(["event-row", "agent-tree-node"]);
const GROUPS = {
  "Surfaces and text": { bg: "Window and application background", surface: "Reading and working panels", "surface-raised": "Cards, menus, selects and raised controls", "surface-sunken": "Inset controls and raw material", "surface-hover": "Hover surface", ink: "Primary text", "ink-muted": "Metadata and secondary text", "ink-faint": "Lower-priority text", line: "Dividers", "line-strong": "Keyline on controls, cards and selects", keyline: "Near-black line behind lettering, the ✦ and ink offsets" },
  "Rail and lettering": { rail: "Navigation surface and page-header band", "rail-ink": "Navigation text", "rail-line": "Navigation separators", "brand-shadow": "Wordmark: keyline all round, then the stacked extrusion", "rail-sparkle": "The ✦ after the wordmark", ribbon: "Swallowtail group tags on the rail (transparent in Quiet: plain labels)", "on-ribbon": "Text on the ribbons", letter: "Painted page-title lettering", "letter-shadow": "Title offset at 900 px and wider", "letter-shadow-sm": "Single-layer title offset below 900 px" },
  "Paint, trim and offsets": { paint: "Approval and decision header band", "on-paint": "Text on the painted band", "paint-line": "3 px rule under page headers and the selected session", "band-line": "Border of approval and decision cards", tile: "5 px rule above page headers", trim: "Dark band under the header paint rule", "hard-shadow": "Zero-blur offset on approval and decision cards", "button-drop": "Zero-blur drop on primary buttons; a press moves into it", "shadow-pop": "Popover menus such as pickers" },
  "Needs you": { banner: "Pending-approval plate", "banner-ink": "Text on the plate", "banner-line": "Plate border", "banner-link": "Link on the plate", "banner-glyph": "◆ glyph on the plate" },
  Interaction: { accent: "Primary action fill", "on-accent": "Primary action label", "accent-ink": "Links and action text", "accent-wash": "Attention surface and notices", focus: "Palette focus token", selection: "Selected fill on the rail, bars, tabs and filters: cream in Original, near-white on Quiet's pale rail, lifted navy in Low-light", "selection-ink": "Selected text", "selection-muted": "Selected metadata", "chip-bg": "Chip fill", "chip-line": "Chip border", "chip-ink": "Chip text" },
  Icons: { "icon-keyline": "Engrane keyline round the icon body and the envelope flap", "icon-shadow": "Engrane 2-unit hard offset under the icon" },
  Status: { "status-running": "Working", "status-waiting": "Awaiting approval", "status-blocked": "Blocked", "status-done": "Finished", "status-failed": "Failed", "status-cancelled": "Cancelled" },
};
const TEXT_SHADOWS = new Set(["brand-shadow", "letter-shadow", "letter-shadow-sm"]);
const BOX_SHADOWS = new Set(["trim", "hard-shadow", "button-drop", "shadow-pop"]);

/** Custom properties of every rule whose selector is exactly `selector`, comments stripped. */
function declarations(css, selector) {
  const props = {};
  // Rules inside @media (the phone control heights) are not the preset's own values.
  const top = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
  for (const [, sel, body] of top.matchAll(/([^{}]+)\{([^{}]*)\}/g))
    if (sel.trim() === selector) for (const [, name, value] of body.matchAll(/--([\w-]+)\s*:\s*([^;]+)/g)) props[name] = value.trim().replace(/\s+/g, " ");
  return props;
}

function tokens(css = read(join(ui, "rotulo.css"))) {
  const out = { shared: declarations(css, "[data-preset]") };
  for (const preset of PRESETS) out[preset] = declarations(css, `[data-preset="${preset}"]`);
  const documented = Object.values(GROUPS).flatMap(Object.keys);
  for (const preset of PRESETS) {
    for (const name of Object.keys(out[preset])) if (!documented.includes(name)) throw new Error(`token --${name} (${preset}) is in rotulo.css but has no row in design/rotulo/build.mjs GROUPS`);
    for (const name of documented) if (!(name in out[preset])) throw new Error(`token --${name} is documented but ${preset} in rotulo.css does not define it`);
  }
  return out;
}

const resolve = (palette, value) => value.replace(/var\(--([\w-]+)\)/g, (_, name) => resolve(palette, palette[name] ?? "unset"));
const isColor = (value) => /^(#[0-9a-f]{3,8}|transparent)$/i.test(value);

function cell(palette, name, label) {
  const raw = palette[name];
  const value = resolve(palette, raw);
  const alias = raw !== value ? ` <small>= ${e(raw.replace(/var\((--[\w-]+)\)/g, "$1"))}</small>` : "";
  if (isColor(value)) return `<td data-label="${label}"><span class="swatch" style="background:${e(value)}" aria-hidden="true"></span><code>${e(value.toUpperCase())}</code>${alias}</td>`;
  let sample = "";
  if (TEXT_SHADOWS.has(name)) {
    const [ground, ink] = name === "brand-shadow" ? [palette.rail, palette["rail-ink"]] : [palette.bg, palette.letter];
    const title = name === "brand-shadow" ? "" : " title"; // painted titles: Impact upright 400, .03em; the wordmark is italic 900
    sample = `<span class="sample letter${title}" style="background:${e(ground)};color:${e(ink)};text-shadow:${e(value)}" aria-hidden="true">Rótulo</span>`;
  } else if (BOX_SHADOWS.has(name)) {
    sample = `<span class="sample" style="background:${e(palette.bg)}" aria-hidden="true"><span class="box" style="background:${e(palette["surface-raised"])};border-color:${e(palette["line-strong"])};box-shadow:${e(value)}"></span></span>`;
  }
  return `<td class="long" data-label="${label}">${sample}<code>${e(value)}</code>${alias}</td>`;
}

function page(title, description, body, peer, peerLabel) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(title)} · Alethio</title><link rel="stylesheet" href="reference.css"><script src="reference.js" defer></script></head>
<body><main id="main"><header class="hero"><nav aria-label="Rótulo reference"><a href="${e(peer)}">${e(peerLabel)} →</a></nav><p class="eyebrow">Alethio reference</p><h1>${e(title)}</h1><p>${e(description)}</p></header>
${body}
<footer>Alethio · Rótulo · generated from <code>apps/desktop/ui/rotulo.css</code> by <code>design/rotulo/build.mjs</code></footer></main></body></html>
`;
}

const picture = (file, label) => {
  assert.ok(existsSync(join(here, file)), `${file} is missing: run node design/rotulo/build.mjs capture`);
  return `<a class="image-link" href="${e(file)}" aria-label="Open full size: ${e(label)}"><img src="${e(file)}" alt="${e(label)}" loading="lazy"></a>`;
};
const variants = (file, label) => PRESETS.map((p) => `<figure data-variant="${p}">${picture(`images/${p}-${file}.jpg`, `${label} · ${NAMES[p]}`)}<figcaption>${NAMES[p]}</figcaption></figure>`).join("");
const presetSelect = (label) => `<label>${label} <select id="preset">${PRESETS.map((p) => `<option value="${p}">${NAMES[p]}</option>`).join("")}<option value="all">Compare all</option></select></label>`;

function screensPage() {
  const boards = JSON.parse(read(join(here, "sources/canvas-boards.json")));
  assert.deepEqual(new Set(Object.values(ARTBOARDS)), new Set(Object.keys(boards)), "every canvas artboard has one gallery screen");
  for (const s of ALL_SCREENS) if (s.source) assert.deepEqual([s.width, s.height], [boards[s.source].width, boards[s.source].height], `${s.key} matches the size of ${s.source}`);
  let body = `<div class="filters">${presetSelect("Preset")}<label>Device <select id="device"><option value="all">All devices</option><option value="desktop">Desktop</option><option value="phone">Phone</option></select></label><p id="count" role="status"></p></div>`;
  for (const [fromCanvas, heading] of [[true, "Claude artboards"], [false, "Additional app screens and states"]]) {
    const list = ALL_SCREENS.filter((s) => Boolean(s.source) === fromCanvas);
    body += `<section class="catalog" data-catalog><h2>${heading} · ${list.length}</h2><div class="tiles">`;
    for (const s of list) {
      const device = s.width >= 900 ? "desktop" : "phone";
      body += `<article data-device="${device}" class="screen ${device}"><header><p class="eyebrow">${device} · ${s.width} × ${s.height}</p><h3>${e(s.title)}</h3>${s.source ? `<p class="source">Claude source <code>${e(s.source)}</code></p>` : ""}</header>${variants(s.key, s.title)}</article>`;
    }
    body += "</div></section>";
  }
  body += `<aside class="coverage"><h2>Coverage</h2><p>Every artboard declared in the Claude canvas is represented. The second group adds current app states and the native Settings pages. These are full-size viewport captures of the implemented screens with sample data; open an image to see it at its captured size.</p><p>Sign-in, offline, pairing and permission-prompt variations are outside this gallery. Phone artboards use the responsive app layout.</p></aside>`;
  return page("Rótulo screens", `${ALL_SCREENS.length} desktop and phone states, each in Original, Quiet and Low-light. Choose a preset or compare all three.`, body, "Rótulo-Design-System.html", "Design system");
}

/** Stripe colours of a preset's swatch in Settings · Appearance (`.appearance-preset::before` in rotulo.css). */
function appearanceSwatch(preset, css = read(join(ui, "rotulo.css"))) {
  const rule = css.match(new RegExp(`\\.appearance-preset:has\\(input\\[value=${preset}\\]\\)::before\\s*\\{([^}]*)\\}`));
  assert.ok(rule, `rotulo.css has no appearance swatch for ${preset}`);
  return [...rule[1].matchAll(/#[0-9a-f]{6}/gi)].map(([hex]) => hex.toUpperCase());
}

const px = (value) => (value.endsWith("rem") ? `${parseFloat(value) * 16}px` : value);

/** The control scale, read from the shared [data-preset] block. */
function controlScale(t) {
  const c = (name) => { assert.ok(t.shared[name], `rotulo.css [data-preset] has no --${name}`); return px(t.shared[name]); };
  const rows = [
    ["Buttons and picker triggers", `<code>.btn</code>, the composer's picker triggers and recipe plate. <code>--control-h</code> ${c("control-h")} on a desk and <code>--control-h-touch</code> ${c("control-h-touch")} below 900 px; <code>--control-pad</code> ${c("control-pad")} inline padding. Filled, outlined and danger buttons share one height, padding and type size; the hard drop is a shadow, so it never changes the box.`],
    ["Form fields", `<code>.form-field</code>: a text, number or select field that sets a value in a form or a settings row (the rail search, the New task project select and API thresholds, the Settings appearance selects). As tall as a button, <code>--control-h</code> ${c("control-h")}, with ${c("control-pad-compact")} start padding; the end padding stays free for a select arrow or number spinner.`],
    ["Compact controls", `Chips, filters, segmented tabs, <code>.filter-field</code> (a field that narrows a list beside filter chips: the Raw events actor select and payload filter) and <code>.control-compact</code> (a clickable chip, such as a machine's workspace). <code>--control-h-compact</code> ${c("control-h-compact")} on a desk with <code>--control-pad-compact</code> ${c("control-pad-compact")} padding; a full ${c("control-h-touch")} touch target below 900 px.`],
    ["Phone decisions", `Approval and High decision buttons below 900 px are one step larger: <code>--control-h-lg</code> ${c("control-h-lg")} with <code>--control-font-lg</code> ${c("control-font-lg")} type.`],
    ["Control type", `<code>--control-font</code> ${c("control-font")} for every button, field, chip, filter and tab.`],
    ["Icons in controls", `<code>--control-icon</code> ${c("control-icon")} is the only size an icon inside a button or rail action gets; its fill and lines belong to the icon set.`],
  ];
  return `<section><h2>Control scale</h2><p>One scale for every control, so controls that share a row are one height and one class of control keeps one size on every screen. <code>apps/web/test/rotulo-accessibility.test.ts</code> checks both, and that every phone button is a full touch target.</p><dl class="spec">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("\n")}</dl></section>`;
}

/** Engrane samples drawn from apps/web/src/engrane.ts with each preset's resolved colours. */
function engraneSamples(t) {
  const paths = (name) => ENGRANE[name].map((attrs) => `<path ${Object.entries(attrs).map(([k, v]) => `${k}="${e(v)}"`).join(" ")}/>`).join("");
  const svg = (name, size) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${paths(name)}</svg>`;
  const kits = PRESETS.map((p) => {
    const v = (name) => e(resolve(t[p], t[p][name]));
    const paint = `--icon-keyline:${v("icon-keyline")};--icon-shadow:${v("icon-shadow")}`;
    const current = p === "original" ? v("accent") : v("selection-ink");
    return `<div class="engrane-kit" data-variant="${p}"><p class="eyebrow">${NAMES[p]}</p><div class="engrane-row" aria-hidden="true">`
      + `<span class="engrane-ground" style="background:${v("rail")};color:${v("rail-ink")};${paint}" title="Rail">${svg("inbox", 22)}${svg("settings", 22)}</span>`
      + `<span class="engrane-ground" style="background:${v("rail")};${paint}" title="Rail, current or hovered"><span class="engrane-cell" style="background:${v("selection")};color:${current}">${svg("settings", 22)}</span></span>`
      + `<span class="engrane-button" style="background:${v("surface-raised")};color:${v("ink")};border-color:${v("line-strong")};${paint}"><span style="color:${v("accent")}">${svg("settings", 22)}</span>Settings</span>`
      + `<span class="engrane-ground" style="background:${v("rail")};color:${v("rail-ink")};${paint}" title="48 px">${svg("settings", 48)}${svg("inbox", 48)}</span>`
      + `</div><p class="source">Rail · rail current or hovered · header button · 48 px. Keyline ${v("icon-keyline").toUpperCase()}, offset ${v("icon-shadow").toUpperCase()}.</p></div>`;
  }).join("");
  const classic = `<div class="engrane-kit"><p class="eyebrow">Classic Dark, Light and System</p><div class="engrane-row" aria-hidden="true"><span class="engrane-ground classic" style="--icon-keyline:currentColor;--icon-shadow:transparent">${svg("inbox", 22)}${svg("settings", 22)}${svg("settings", 48)}${svg("inbox", 48)}</span></div><p class="source">Flat in currentColor: no offset, the keyline in the body colour and the flap cut in the ground colour.</p></div>`;
  return `<article class="engrane"><header><h3>Engrane icons</h3><p>The Settings cog and Inbox envelope, drawn from <code>apps/web/src/engrane.ts</code> on the rail and in the header button.</p></header>${kits}${classic}</article>`;
}

function systemPage(t) {
  const P = (preset, name) => resolve(t[preset], t[preset][name]).toUpperCase();
  const dim = appearanceSwatch("low-light");
  const NOTES = { "low-light": `The Low-light swatch in Settings · Appearance is brighter on purpose (${dim.join(", ")}) than these rail and paint stripes, so it still reads on a dark card.` };
  let body = `<section><h2>Presets</h2><div class="palette-intro">`;
  for (const p of PRESETS) {
    const v = (name) => e(resolve(t[p], t[p][name]));
    const stripes = ["rail", "paint", "tile", "banner"].map((name) => `<span style="background:${v(name)}"></span>`).join("");
    const sparkle = `<span style="color:${v("rail-sparkle")};text-shadow:${p === "quiet" ? "none" : `1px 1px 0 ${v("keyline")}`}">✦</span>`;
    const ribbon = p === "quiet" ? `<span class="label" style="color:${v("rail-ink")}">ACTIVE</span>` : `<span class="label ribbon" style="background:${v("ribbon")};color:${v("on-ribbon")}">✦ ACTIVE</span>`;
    body += `<article><div class="stripes" aria-hidden="true">${stripes}</div><div class="kit" style="background:${v("rail")}" aria-hidden="true"><span class="mark" style="color:${v("rail-ink")};text-shadow:${v("brand-shadow")}">Alethio</span>${sparkle}${ribbon}</div><div class="kit plate" style="background:${v("banner")};color:${v("banner-ink")};border-color:${v("banner-line")}" aria-hidden="true"><span style="color:${v("banner-glyph")}">◆</span> 1 approval waiting</div><h3>${NAMES[p]}</h3><p>${e(DESCRIPTIONS[p])}</p>${NOTES[p] ? `<p class="source">${e(NOTES[p])}</p>` : ""}</article>`;
  }
  body += `</div><p>Every preset uses the same screen structure and controls. Strong colour is reserved for navigation, page edges and decisions; task content stays on the reading surface. Classic Dark, Light and System remain available as appearance choices.</p></section>`;
  for (const [group, rows] of Object.entries(GROUPS)) {
    body += `<section><h2>${group}</h2><div class="table-wrap"><table><thead><tr><th scope="col">Token and use</th>${PRESETS.map((p) => `<th scope="col">${NAMES[p]}</th>`).join("")}</tr></thead><tbody>`;
    for (const [name, use] of Object.entries(rows)) body += `<tr><th scope="row"><code>--${name}</code><small>${e(use)}</small></th>${PRESETS.map((p) => cell(t[p], name, NAMES[p])).join("")}</tr>`;
    body += "</tbody></table></div></section>";
  }
  const rules = [
    ["Finish", "Matte, flat enamel. Solid fills only: no gradients, blur, glow or translucency. Every shadow is a hard, zero-blur offset; the preset swatches are flat hard-stop bands."],
    ["Keylines", `Near-black keylines, as on a painted sign: ${P("original", "line-strong")} in Original and ${P("quiet", "line-strong")} in Quiet around controls, cards and selects. Low-light outlines its lettering in ${P("low-light", "keyline")} and keeps control borders light (${P("low-light", "line-strong")}) so they read on navy.`],
    ["Painted titles", `Impact lettering (<code>${e(t.shared.display ?? "")}</code>) in <code>--letter</code> only on short page titles: the top-bar title, the Settings heading and the New task heading. Never on task titles, the approval heading or long sentences. At 900 px and wider the title carries <code>--letter-shadow</code> (two orange steps and a keyline in Original); below 900 px it drops to the single layer <code>--letter-shadow-sm</code>. The High-level question is a sentence, so it gets open spacing and one 1 px offset.`],
    ["Wordmark", "Impact italic 900, up to 44 px. Original and Low-light draw a keyline all round, then a stacked extrusion of orange, keyline and magenta; Quiet uses one 2 px amber offset. A ✦ in <code>--rail-sparkle</code> follows the wordmark, with a keyline drop except in Quiet. The Settings wordmark drops the ✦ below 760 px."],
    ["Rail ribbons", "In Original and Low-light the rail group labels are flat swallowtail ribbons (an 8 px notch) in <code>--ribbon</code>; the first group starts with ✦. Quiet keeps plain labels."],
    ["Needs you", `The pending-approval plate means “needs you” and nothing else, with a 2 px border in <code>--banner-line</code>. Original paints it sign yellow (${P("original", "banner")}) with a keyline; Quiet uses a warm wash (${P("quiet", "banner")}, the same as its <code>--accent-wash</code>) with a dark amber edge (${P("quiet", "banner-line")}); Low-light a dim amber wash (${P("low-light", "banner")}) with an amber edge (${P("low-light", "banner-line")}). Selection, focus and decoration never use the plate colours.`],
    ["Selection", `On the rail and every bar (the mode switch, rail actions, Settings navigation and the phone bottom bar) and on tabs and filters, the selected item is a light, neutral <code>--selection</code> fill plus an underline: cream (${P("original", "selection")}) in Original, ${P("quiet", "selection")} on Quiet's pale rail and ${P("low-light", "selection")} in Low-light. It is never the sign yellow. The current session adds a 2 px border, a paint underline and “✓ Selected”.`],
    ["New task", `The rail's primary action is bold with a 2 px border, so it never reads as the search field under it. Original fills it with paper (<code>--surface-raised</code>, ${P("original", "surface-raised")}), outlines it in <code>--keyline</code> and gives it <code>--button-drop</code>; a press moves into the drop. Quiet and Low-light fill it and its border with <code>--accent</code> (${P("quiet", "accent")} and ${P("low-light", "accent")}) with the label in <code>--on-accent</code>, and no drop.`],
    ["Offsets", `Hard zero-blur ink offsets appear only on approval and decision cards (<code>--hard-shadow</code>, ${e(t.original["hard-shadow"])}), on enabled primary buttons and on the rail New task button (<code>--button-drop</code>, ${e(t.original["button-drop"])}); a pressed button moves into its drop. Below 900 px, where decision buttons stack full width, the primary takes <code>--trim</code> (${e(t.original.trim)}) instead of the diagonal drop, so it falls straight down and its edges line up with the button below; a press moves 3 px down into it. Original also trims page headers with a 3 px dark band. Quiet and Low-light have no ink offsets or trim.`],
    ["Low-light", `Keeps warm navy surfaces (${P("low-light", "bg")} and ${P("low-light", "surface")}) and makes text the brightest thing on screen (${P("low-light", "ink")}, rail text ${P("low-light", "rail-ink")}). Paint fills stay dark so the bright text on them still reads.`],
    ["Interface type", "Instrument Sans for titles, labels and prose; Rótulo body text starts at 1 rem. IBM Plex Mono for commands, paths, model IDs, event data, cost and counters."],
    ["Reading size", "100%, 115%, 130% and 200%, saved independently of the preset and spacing."],
    ["Spacing", "16 px work gap in Comfortable and 10 px in Compact. Compact keeps mobile target sizes."],
    ["Shape", `Square plates and 2 px corners (<code>--radius-xs</code> ${e(t.shared["radius-xs"] ?? "")}, others ${e(t.shared["radius-md"] ?? "")}). Status pills keep rounded ends. Page headers carry a 5 px <code>--tile</code> rule above and a 3 px <code>--paint-line</code> rule below.`],
    ["Controls", `One control scale: buttons and form fields ${px(t.shared["control-h"])}, compact chips, tabs and filters ${px(t.shared["control-h-compact"])} on a desk and ${px(t.shared["control-h-touch"])} on a phone, phone decision buttons ${px(t.shared["control-h-lg"])}, ${px(t.shared["control-font"])} control type and <code>--control-icon</code> ${px(t.shared["control-icon"])} icons. See Control scale below.`],
    ["Engrane icons", `The Settings cog and Inbox envelope (<code>apps/web/src/engrane.ts</code>, 24-unit grid) are built in three layers: a body in currentColor; a 1.25-unit keyline round the body, and the envelope flap, in <code>--icon-keyline</code>; and the same shape 2 units down and right as a hard, zero-blur offset in <code>--icon-shadow</code>. The offset's cog hole lies under the body's hole, so the hole shows the ground. Original: keyline <code>--keyline</code> (${P("original", "icon-keyline")}), offset <code>--rail-sparkle</code> (${P("original", "icon-shadow")}). Quiet: keyline <code>--surface</code> (${P("quiet", "icon-keyline")}), offset ${P("quiet", "icon-shadow")}. Low-light: keyline <code>--keyline</code> (${P("low-light", "icon-keyline")}), offset <code>--rail-sparkle</code> (${P("low-light", "icon-shadow")}). On the rail the body is <code>--rail-ink</code>; in the header Settings button it is <code>--accent</code>. Original's rail hover and current fill is cream, so the hovered or current icon takes <code>--accent</code> rather than turning into an ink blob. Classic Dark, Light and System draw the same shapes flat in currentColor: the offset is transparent, the keyline is the body colour and the envelope flap is cut in the ground colour.`],
    ["Desktop", "264 px session rail, work area and a contextual inspector where the screen needs it."],
    ["Phone", "Below 900 px navigation moves to a drawer or bottom bar and content reflows. Primary touch controls are at least 44 px. The bottom bar takes up real space in the layout."],
  ];
  body += `<section><h2>Rules</h2><dl class="spec">${rules.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("\n")}</dl></section>`;
  body += controlScale(t);
  body += `<section><h2>Sign references</h2><p>Rótulo takes its cues from the hand-painted shop signs (rótulos) of Mexico City: fondas, tlapalerías, misceláneas and taquerías lettered by sign painters in flat enamel on plaster. From them come the black-outlined, extruded letters, the swallowtail ribbons, the small sparkles and the yellow plate that calls out what matters. The reference photographs stay out of this document.</p></section>`;
  body += `<section><h2>Component library</h2><div class="filters">${presetSelect("Preview preset")}</div><div class="tiles components">`;
  for (const [, name, title, use] of COMPONENTS) body += `<article><header><h3>${e(title)}</h3><p>${e(use)}</p></header>${variants(`component-${name}`, title)}</article>`;
  body += engraneSamples(t);
  body += `<article><header><h3>Status pill and harness plate</h3><p>Pair the colour with a state label and glyph. Use the harness name or a mono plate for identity.</p></header><ul class="states"><li>◌ Running</li><li>◆ Awaiting approval</li><li>○ Blocked</li><li>✓ Done</li><li>× Failed</li><li>⊘ Cancelled</li></ul><p class="plates"><code>CC</code> Claude Code · <code>CX</code> Codex · <code>PI</code> Pi · <code>DS</code> DeepSeek Harness · <code>OC</code> OpenCode</p></article></div></section>`;
  body += `<section><h2>Interaction and accessibility</h2><ul class="guidelines">
<li>Selection, status and decisions always carry a visible label, checkmark, underline or glyph as well as colour.</li>
<li>Keyboard focus is a 3 px white outline with a dark outer ring. The skip link leads straight to the content. The phone drawer moves focus inside, closes with Escape and returns focus to its trigger.</li>
<li>Reading content stays usable at 200% text. Long commands wrap or scroll in their own region. The composer and approval controls never cover the content above them.</li>
<li>Reduced-motion and forced-colour cues stay visible. Action labels are scoped, such as “Allow this command once”, and exact commands and event data are shown when they matter.</li>
</ul><p><code>apps/web/test/rotulo-gallery.test.ts</code> and <code>apps/web/test/rotulo-accessibility.test.ts</code> check text contrast (4.5:1, 3:1 for large text), non-text contrast and fit on every gallery screen in all three presets.</p></section>
<section><h2>Implementation sources</h2><ul class="guidelines"><li>Rótulo palette and layout rules <a href="sources/rotulo.css">rotulo.css</a> · <a href="sources/rotulo-tokens.json">Rótulo tokens in JSON</a></li><li>Shared fonts and Classic tokens <a href="sources/design-system.css">design-system.css</a></li><li>Preset and reading preference model <a href="sources/appearance.js">appearance.js</a></li><li>Archived Claude foundations <a href="sources/classic-README.md">original documentation</a> · <a href="sources/classic-tokens.json">original tokens</a> · <a href="sources/classic-tokens.css">original CSS</a></li></ul></section>`;
  return page("Rótulo design system", "One design system in three presets: matte sign enamel for desktop and phone. Use these tokens, components and rules.", body, "Rótulo-Screens.html", "Screen gallery");
}

const COPIES = ["rotulo.css", "design-system.css", "appearance.js"];
function outputs() {
  const t = tokens();
  return { t, files: { "sources/rotulo-tokens.json": JSON.stringify(t, null, 2) + "\n", "Rótulo-Design-System.html": systemPage(t), "Rótulo-Screens.html": screensPage(), ...Object.fromEntries(COPIES.map((f) => [`sources/${f}`, read(join(ui, f))])) } };
}

function html() {
  for (const [file, text] of Object.entries(outputs().files)) writeFileSync(join(here, file), text);
  console.log(`html: wrote the two pages and sources/ from apps/desktop/ui/rotulo.css`);
}

function check() {
  let failed = false;
  const fail = (line) => { failed = true; console.log(`FAIL ${line}`); };
  let built;
  try { built = outputs(); } catch (error) { fail(error.message); process.exit(1); }
  const committedPath = join(here, "sources/rotulo-tokens.json");
  const committed = existsSync(committedPath) ? JSON.parse(read(committedPath)) : {};
  for (const [block, values] of Object.entries(built.t))
    for (const name of new Set([...Object.keys(values), ...Object.keys(committed[block] ?? {})]))
      if (values[name] !== committed[block]?.[name]) fail(`token --${name} (${block}): design/rotulo has ${committed[block]?.[name] ?? "nothing"}, rotulo.css has ${values[name] ?? "nothing"}`);
  for (const [file, text] of Object.entries(built.files))
    if (!existsSync(join(here, file)) || read(join(here, file)) !== text) fail(`design/rotulo/${file} is stale`);
  if (failed) console.log("Regenerate with: node design/rotulo/build.mjs   (or `html` alone when no screen changed)");
  else console.log(`OK design tokens: ${Object.values(GROUPS).flatMap(Object.keys).length} tokens in ${PRESETS.length} presets match apps/desktop/ui/rotulo.css`);
  process.exit(failed ? 1 : 0);
}

async function pool(items, size, work) {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (next < items.length) await work(items[next++]); }));
}

/** Painted titles and the wordmark need the system Impact font (macOS ships it); stop before capturing a fallback. */
async function requireImpact(browser) {
  const page = await browser.newPage();
  try {
    const widths = await page.evaluate(() => {
      const ctx = document.createElement("canvas").getContext("2d");
      return ["monospace", "serif"].map((fallback) => {
        ctx.font = `48px ${fallback}`;
        const plain = ctx.measureText("Rótulo Alethio 0123").width;
        ctx.font = `48px Impact, ${fallback}`;
        return [plain, ctx.measureText("Rótulo Alethio 0123").width];
      });
    });
    if (widths.every(([plain, impact]) => plain === impact)) throw new Error("capture: the Impact font did not resolve in Chromium, so titles and the wordmark would render in a fallback. Run the capture on macOS, which ships Impact.");
  } finally { await page.close(); }
}

// Representative `desktop_status` for the native Settings captures; the test mock's defaults are empty placeholders.
// Paths and the install line follow apps/desktop/src-tauri/src/claude.rs (candidates, INSTALL); versions follow pnpm-workspace.yaml.
const NATIVE_STATUS = {
  sidecars: [
    { name: "workerd", state: { t: "healthy" }, pid: 48211, restarts: 0, last_exit: null },
    { name: "node", state: { t: "healthy" }, pid: 48236, restarts: 0, last_exit: null },
  ],
  harnesses: [
    { id: "claude-code", version: "missing", adapter_version: "0.100.0", models: [], efforts: [], state: "not_installed", detail: "Claude Code CLI not found", approval_model: "per_tool", auth: "gateway_api_key" },
    { id: "codex", version: "2.5.0", adapter_version: "2.5.0", models: ["gpt-5.5"], efforts: [], state: "ready", detail: null, approval_model: "per_tool", auth: "gateway_api_key" },
    { id: "pi", version: "1.5.0", adapter_version: "0.0.34", models: ["deepseek-flash"], efforts: [], state: "ready", detail: null, approval_model: "per_tool", auth: "gateway_api_key" },
    { id: "opencode", version: "1.19.6", adapter_version: "1.19.6", models: ["deepseek-flash"], efforts: [], state: "ready", detail: null, approval_model: "per_tool", auth: "gateway_api_key" },
  ],
  claude: {
    t: "missing",
    searched: ["/usr/bin/claude", "/bin/claude", "/usr/sbin/claude", "/sbin/claude", "/Users/sam/.claude/local/claude", "/Users/sam/.local/bin/claude", "/opt/homebrew/bin/claude", "/usr/local/bin/claude", "/bin/zsh -lic 'command -v claude'"],
    install: "curl -fsSL https://claude.ai/install.sh | bash",
  },
};

async function capture() {
  const { bundle, launch } = await import("../../apps/web/test/pwa.ts");
  mkdirSync(join(here, "images"), { recursive: true });
  const shot = { type: "jpeg", quality: 87, animations: "disabled" };
  const [browser, built] = await Promise.all([launch(), bundle()]);
  try {
    await requireImpact(browser);
    await pool(PRESETS.flatMap((p) => SCREENS.map((s) => [p, s])), 3, async ([preset, screen]) => {
      const view = await openScreen(browser, built, screen, preset);
      try {
        assert.equal(await view.page.locator("html").getAttribute("data-preset"), preset);
        assert.deepEqual(view.errors, []);
        if (screen.key === "appearance") {
          // /settings#general lands with General at the bottom of the page and the section before it flush at the top.
          // Room below lets General sit at the top with a margin instead.
          await view.page.evaluate(() => {
            const general = document.getElementById("general");
            general.parentElement.style.paddingBottom = `${innerHeight}px`; // inside the layout, so the sticky rail and the page background run on
            scrollTo(0, scrollY + general.getBoundingClientRect().top - 32);
          });
        }
        await view.page.screenshot({ ...shot, path: join(here, "images", `${preset}-${screen.key}.jpg`) });
        for (const [key, name, , , selector, until] of COMPONENTS.filter(([key]) => key === screen.key)) {
          // Crop with an 8 px margin so the hard offsets and keylines stay in the picture.
          const element = view.page.locator(selector).first();
          await element.scrollIntoViewIfNeeded();
          const box = await element.boundingBox();
          const end = until ? await view.page.locator(until).first().boundingBox() : box;
          assert.ok(box && end, `${key}: ${selector} ${until ?? ""} is on screen`);
          const side = until ? 0 : 8; // the rail crop stops at its own edge
          const x = Math.max(0, box.x - side), y = Math.max(0, box.y - 8);
          // Wide rows (events, tree nodes) keep their first 760 px so the text stays legible in the tile; everything else keeps its right edge and offset.
          const right = Math.min(screen.width, box.x + box.width + side, WIDE.has(name) ? x + 760 : Infinity);
          const clip = { x, y, width: right - x, height: Math.min(screen.height, end.y + end.height + 8) - y };
          await view.page.screenshot({ ...shot, quality: 90, path: join(here, "images", `${preset}-component-${name}.jpg`), clip });
        }
        console.log(`${preset} · ${screen.key}`);
      } finally { await view.close(); }
    });
    const runner = read(join(ui, "test/run.mjs"));
    const mock = runner.slice(runner.indexOf("function mockIpc("));
    assert.ok(mock.startsWith("function mockIpc("));
    const policy = JSON.parse(read(join(repo, "packages/protocol/data/login-policy.json")));
    const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2" };
    for (const preset of PRESETS) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      try {
        const page = await context.newPage();
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.addInitScript({ content: `${mock}\nmockIpc(${JSON.stringify({ labels: { openai: policy.labels.openai }, holdStatus: false, productName: JSON.parse(read(join(repo, "product.json"))).name })}); Object.assign(window.__mock.status, ${JSON.stringify(NATIVE_STATUS)}); window.__mock.status.appearance.style = ${JSON.stringify(preset)};` });
        await page.route("http://native-settings.test/**", (route) => {
          const path = new URL(route.request().url()).pathname.slice(1) || "index.html";
          const type = types[extname(path)];
          return type && existsSync(join(ui, path)) ? route.fulfill({ contentType: type, body: readFileSync(join(ui, path)) }) : route.fulfill({ status: 404 });
        });
        for (const [key] of NATIVE) {
          await page.goto(`http://native-settings.test/#${key}`);
          await page.evaluate(() => AppAppearance.ready);
          await page.locator(`#${key}-page`).waitFor({ state: "visible" });
          await page.evaluate(() => document.fonts.ready);
          assert.equal(await page.locator("html").getAttribute("data-preset"), preset);
          assert.deepEqual(errors, []);
          await page.screenshot({ ...shot, path: join(here, "images", `${preset}-native-${key}.jpg`) });
          console.log(`${preset} · native-${key}`);
        }
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
}

async function verify() {
  const { launch } = await import("../../apps/web/test/pwa.ts");
  const rows = Object.values(GROUPS).flatMap(Object.keys).length;
  const browser = await launch();
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      for (const file of ["Rótulo-Screens.html", "Rótulo-Design-System.html"]) {
        await page.goto(pathToFileURL(join(here, file)).href);
        assert.equal(await page.locator("h1").count(), 1);
        for (const link of await page.locator("a[href]").evaluateAll((list) => list.map((a) => a.href))) assert.ok(readFileSync(new URL(link)).length, link);
        const expected = file.includes("Screens") ? ALL_SCREENS.length : COMPONENTS.length;
        for (const name of [...PRESETS, "all"]) {
          await page.locator("#preset").selectOption(name);
          assert.equal(await page.locator("figure[data-variant]:visible").count(), expected * (name === "all" ? 3 : 1), `${file} ${name}`);
        }
        const decoded = await page.locator("img").evaluateAll((images) => Promise.all(images.map(async (image) => { image.loading = "eager"; await image.decode(); return image.naturalWidth; })));
        assert.ok(decoded.every((w) => w > 0));
        if (await page.locator("#device").count()) {
          await page.locator("#device").selectOption("phone");
          assert.equal(await page.locator('[data-device="phone"]:visible').count(), ALL_SCREENS.filter((s) => s.width < 900).length);
          assert.equal(await page.locator('[data-device="desktop"]:visible').count(), 0);
          await page.locator("#device").selectOption("all");
        } else assert.equal(await page.locator("tbody tr").count(), rows);
        await page.locator("#preset").selectOption("all");
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${file} scrolls sideways at ${width}px`);
        assert.deepEqual(errors, []);
        console.log(`${width} · ${file} · links, image decode, filters and layout passed`);
      }
      await page.close();
    }
  } finally { await browser.close(); }
}

const mode = process.argv[2] ?? "all";
if (mode === "--check") check();
else if (mode === "capture") await capture();
else if (mode === "html") html();
else if (mode === "verify") await verify();
else if (mode === "all") { await capture(); html(); await verify(); }
else { console.error(`unknown mode ${mode}: use capture, html, verify or --check`); process.exit(2); }
