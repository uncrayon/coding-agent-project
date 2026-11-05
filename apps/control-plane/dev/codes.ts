import { createHash, randomInt } from "node:crypto";

/** A one-time pairing code: 10 CSPRNG digits shown as `48291-30571`, and the SHA-256 of the digits. */
export function mintCode(): { code: string; hash: string } {
  const digits = String(randomInt(0, 10_000_000_000)).padStart(10, "0");
  return { code: `${digits.slice(0, 5)}-${digits.slice(5)}`, hash: createHash("sha256").update(digits).digest("hex") };
}
