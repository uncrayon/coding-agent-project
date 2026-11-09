// The one bootstrap code generator: tests, dev-local and the desktop shell use it. The shell runs
// it bundled as `codes.mjs` (`esbuild dev/codes.ts --bundle --platform=node --format=esm`):
//   node codes.mjs node device desktop
// prints one line, {"codes":[{"kind":"node","code":"…","entry":"…"},…]}, with distinct ids.
import { pbkdf2Sync, randomBytes, randomInt } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

type Kind = "node" | "device" | "viewer" | "desktop";
const KINDS: readonly string[] = ["node", "device", "viewer", "desktop"];

export interface MintedCode {
  /** What a person types or pipes to `enroll`: `<4-digit id>-<12-digit secret>`. */
  code: string;
  id: string;
  /** One `ALETHIO_BOOTSTRAP_CODES` entry: `<id>:<salt>:<pbkdf2>:<kind>`. workerd never sees the secret. */
  entry: string;
}

/** A bootstrap code of `kind` whose id is not in `taken`; hashed like src/pairing.ts hashes minted codes. */
export function mintCode(kind: Kind, taken: string[] = []): MintedCode {
  let id: string;
  do id = String(randomInt(0, 10_000)).padStart(4, "0");
  while (taken.includes(id));
  const secret = String(randomInt(0, 1_000_000)).padStart(6, "0") + String(randomInt(0, 1_000_000)).padStart(6, "0");
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(secret, salt, 100_000, 32, "sha256").toString("hex");
  return { code: `${id}-${secret}`, id, entry: `${id}:${salt.toString("hex")}:${hash}:${kind}` };
}

/** One node and one device bootstrap code with distinct ids, and the env value that carries them. */
export function bootstrapCodes(): { node: MintedCode; device: MintedCode; env: string } {
  const node = mintCode("node");
  const device = mintCode("device", [node.id]);
  return { node, device, env: `${node.entry},${device.entry}` };
}

/** One code per kind named, ids distinct, as the CLI prints them. */
export function mintCodes(kinds: Kind[]): { codes: { kind: Kind; code: string; entry: string }[] } {
  const codes: { kind: Kind; code: string; entry: string }[] = [];
  for (const kind of kinds) {
    const m = mintCode(kind, codes.map((c) => c.code.slice(0, 4)));
    codes.push({ kind, code: m.code, entry: m.entry });
  }
  return { codes };
}

function isMain(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const kinds = process.argv.slice(2);
  const bad = kinds.filter((k) => !KINDS.includes(k));
  if (!kinds.length || bad.length) {
    process.stderr.write(`usage: codes.mjs <node|device|viewer|desktop>...${bad.length ? ` (unknown: ${bad.join(" ")})` : ""}\n`);
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(mintCodes(kinds as Kind[]))}\n`);
}
