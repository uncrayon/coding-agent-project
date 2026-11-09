// The M5.1 Rust pins (docs/M5.1-PLAN.md §2 and §5 Dependencies), as one idempotent edit of the
// workspace and desktop manifests. P0 applies it in place to measure `cargo tree` and restores the
// files; U0 applies it for good.
//
//   node scripts/probe/m51/pins.mjs [--check]
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "../../..");
export const WORKSPACE = join(root, "Cargo.toml");
export const DESKTOP = join(root, "apps/desktop/src-tauri/Cargo.toml");

const WS_LINES = ['url = "=2.5.8"', 'zeroize = "=1.9.1"', 'security-framework = "=3.7.0"', 'dbus-secret-service = "=4.1.0"'];
const DESKTOP_DEPS = ["http.workspace = true", "url.workspace = true", "zeroize.workspace = true"];
const MAC = "[target.'cfg(target_os = \"macos\")'.dependencies]\nsecurity-framework.workspace = true\n";
const LINUX = "[target.'cfg(target_os = \"linux\")'.dependencies]\ndbus-secret-service.workspace = true\n";

export function applyPins() {
  let ws = readFileSync(WORKSPACE, "utf8");
  const anchor = /^qrcode = .*$/m;
  for (const line of WS_LINES.slice().reverse()) {
    const name = line.split(" ")[0];
    if (!new RegExp(`^${name} = `, "m").test(ws)) ws = ws.replace(anchor, (m) => `${m}\n${line}`);
  }
  writeFileSync(WORKSPACE, ws);
  let d = readFileSync(DESKTOP, "utf8");
  d = d.replace(/^\[dependencies\]\n([\s\S]*?)\n\n/m, (_, body) => {
    const lines = new Set(body.split("\n"));
    for (const line of DESKTOP_DEPS) lines.add(line);
    return `[dependencies]\n${[...lines].sort().join("\n")}\n\n`;
  });
  for (const block of [MAC, LINUX]) {
    if (!d.includes(block.split("\n")[0])) d = d.replace("\n[dev-dependencies]", `\n${block}\n[dev-dependencies]`);
  }
  writeFileSync(DESKTOP, d);
}

export function pinsApplied() {
  const ws = readFileSync(WORKSPACE, "utf8");
  const d = readFileSync(DESKTOP, "utf8");
  return WS_LINES.every((l) => ws.includes(l)) && DESKTOP_DEPS.every((l) => d.includes(l)) && d.includes(MAC) && d.includes(LINUX);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes("--check")) {
    console.log(pinsApplied() ? "OK pins applied" : "FAIL pins not applied");
    process.exit(pinsApplied() ? 0 : 1);
  }
  applyPins();
  console.log("applied");
}
