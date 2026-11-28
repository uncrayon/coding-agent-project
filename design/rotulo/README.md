# Rótulo design reference

The Rótulo design-system document and the screen mockups, kept next to the code
and regenerated from it. Open the pages straight from disk:

- `Rótulo-Design-System.html`: the three presets (Original, Quiet, Low-light),
  every token from `apps/desktop/ui/rotulo.css`, the rules of the matte
  sign-enamel revision and a component library.
- `Rótulo-Screens.html`: every desktop and phone state in all three presets,
  first the ten Claude canvas artboards, then the other app screens and the
  native Settings pages.

Everything here is generated except `build.mjs`, `reference.css`,
`reference.js`, this README and the archived inputs in `sources/`
(`classic-*` are the original Claude design-system foundations;
`canvas-boards.json` holds the artboard sizes the gallery must match).

## Regenerate

```sh
node design/rotulo/build.mjs
```

This captures every screen and component with Playwright Chromium (install it
once with `pnpm exec playwright install chromium`), writes both pages and
`sources/` from the current `rotulo.css`, and then verifies the pages at 1440
and 390 px: every link and image resolves, the preset and device filters work,
and nothing scrolls sideways. The steps also run on their own:
`build.mjs capture`, `build.mjs html` (no browser needed) and `build.mjs verify`.
The screens come from `apps/web/test/gallery.ts` with the fixtures in
`apps/web/test/design-fixtures.ts`; the native Settings pages are served from
`apps/desktop/ui` behind the `mockIpc` in `apps/desktop/ui/test/run.mjs`, with
its placeholder status replaced by representative data (`NATIVE_STATUS` in
`build.mjs`: local services, agent tools, and the Claude Code search paths and
install line from `apps/desktop/src-tauri/src/claude.rs`).

Run the capture on macOS. Painted titles and the wordmark use the system Impact
font, which macOS ships and Linux usually does not; the capture measures Impact
against a fallback first and stops with an error if it did not resolve, rather
than saving screenshots in the wrong typeface. `html` and `verify` run anywhere.

When `rotulo.css` gains a token, add a row for it to `GROUPS` in `build.mjs`;
the build stops and names any token without one.

## Check

```sh
node design/rotulo/build.mjs --check
```

Rebuilds the token data and both pages in memory and exits 1 if the committed
`sources/rotulo-tokens.json`, the pages or the copied sources disagree with
`apps/desktop/ui/rotulo.css`, naming each token that differs. It needs no
browser and runs in `scripts/test-all.sh` as `design-tokens`, but it does need
the repo's `node_modules` (`pnpm install`): `build.mjs` imports
`apps/web/test/gallery.ts`, which loads Playwright and esbuild. It does not
compare screenshots: after a visual change, run the full build.

## Copy into Open Design

The owner's Open Design project keeps a copy under
`explorations/rotulo-reference/`. To refresh it (not done automatically),
point `OPEN_DESIGN_PROJECT` at the project folder, which lives under
`~/Library/Application Support/Open Design/namespaces/<namespace>/data/projects/<project id>`,
and copy the generated pages, styles, images and sources:

```sh
OPEN_DESIGN_PROJECT="$HOME/Library/Application Support/Open Design/namespaces/<namespace>/data/projects/<project id>"
rsync -a --exclude build.mjs --exclude README.md design/rotulo/ "$OPEN_DESIGN_PROJECT/explorations/rotulo-reference/"
```

The project's existing `*.artifact.json` files are left in place.
