// Rasterizes a QR SVG from qr.rs (its rect and `M x y h w v h…` path) and decodes it with jsQR.
//   node qr-decode.mjs <file.svg>   prints the decoded text
// jsqr comes from apps/desktop's node_modules, or from the directory in $JSQR_DIR.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(join(process.env.JSQR_DIR ?? join(import.meta.dirname, "../.."), "package.json"));
const jsQR = require("jsqr");
const svg = readFileSync(process.argv[2], "utf8");
const [w, h] = svg.match(/viewBox="0 0 (\d+) (\d+)"/).slice(1).map(Number);
const S = 4;
const px = new Uint8ClampedArray(w * S * h * S * 4).fill(255);
for (const [, x, y, rw, rh] of svg.matchAll(/M(\d+) (\d+)h(\d+)v(\d+)/g)) {
  for (let yy = +y * S; yy < (+y + +rh) * S; yy++)
    for (let xx = +x * S; xx < (+x + +rw) * S; xx++) px.fill(0, (yy * w * S + xx) * 4, (yy * w * S + xx) * 4 + 3);
}
const hit = jsQR(px, w * S, h * S);
if (!hit) {
  console.error("no QR code found");
  process.exit(1);
}
process.stdout.write(hit.data);
