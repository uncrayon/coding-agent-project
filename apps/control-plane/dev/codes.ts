import { pbkdf2Sync, randomBytes, randomInt } from "node:crypto";

export interface MintedCode {
  /** What a person types or pipes to `enroll`: `<4-digit id>-<12-digit secret>`. */
  code: string;
  id: string;
  /** One `ALETHIO_BOOTSTRAP_CODES` entry: `<id>:<salt>:<pbkdf2>:<kind>`. workerd never sees the secret. */
  entry: string;
}

/** A bootstrap code of `kind` whose id is not in `taken`; hashed like src/pairing.ts hashes minted codes. */
export function mintCode(kind: "node" | "device", taken: string[] = []): MintedCode {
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
