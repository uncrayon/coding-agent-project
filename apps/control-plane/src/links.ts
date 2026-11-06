// Login links (docs/M4-PLAN.md §1.11): a signed, single-use, two-minute ticket that opens one
// deployment of the user's set, exchanged at `POST /api/login` for a stateless signed cookie. Any
// deployment mints and checks them with `ALETHIO_SEAL_KEY`; only the nonce row is written, and it
// is deployment-local, so a replica serves both.
import type { ApiError } from "@alethio/protocol";
import { hex, sign, verifySigned } from "./seal.ts";

export const TICKET_TTL_S = 120;
export const COOKIE_TTL_S = 30 * 24 * 3600;

/** What a ticket and a cookie carry; `exp` in Unix seconds. */
export interface Claims {
  v: 1;
  device: string;
  cp: string;
  exp: number;
  nonce: string;
}

const now = () => Math.floor(Date.now() / 1000);

export function claims(device: string, cp: string, ttl: number): Claims {
  return { v: 1, device, cp, exp: now() + ttl, nonce: hex(crypto.getRandomValues(new Uint8Array(16))) };
}

export const mint = (sealKey: string, kind: "link" | "cookie", c: Claims) => sign(sealKey, kind, c);

/**
 * The claims of a ticket or cookie for this deployment, or the 401 reason. The device check and
 * the nonce are the caller's: they read and write the UserDO.
 */
export async function check(sealKey: string, kind: "link" | "cookie", token: string, self: string): Promise<Claims | Extract<ApiError, { error: "unauthorized" | "expired" | "wrong_deployment" }>> {
  const c = await verifySigned<Claims>(sealKey, kind, token);
  if (!c || c.v !== 1 || typeof c.device !== "string" || typeof c.cp !== "string" || !Number.isSafeInteger(c.exp) || typeof c.nonce !== "string") return { error: "unauthorized" };
  if (c.exp <= now()) return { error: "expired" };
  if (c.cp !== self) return { error: "wrong_deployment" };
  return c;
}
