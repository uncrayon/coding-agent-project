// Keys derived from `ALETHIO_SEAL_KEY`, the one secret every deployment of the user shares
// (docs/M4-PLAN.md §1.9, §1.11): source secrets sealed at rest, and signed login tickets and
// cookies that any deployment can check without storing them.
import { jcs } from "@alethio/protocol";

const enc = new TextEncoder();
const dec = new TextDecoder();

export const PURPOSE = {
  source: "alethio source secret v1",
  link: "alethio login link v1",
  cookie: "alethio cookie v1",
} as const;
type Purpose = keyof typeof PURPOSE;

export function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function unb64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    return Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

async function derive(sealKey: string, purpose: Purpose, use: "aes" | "hmac"): Promise<Key> {
  const ikm = await crypto.subtle.importKey("raw", enc.encode(sealKey), "HKDF", false, ["deriveKey"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(PURPOSE[purpose]) };
  return use === "aes"
    ? crypto.subtle.deriveKey(params, ikm, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
    : crypto.subtle.deriveKey(params, ikm, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]);
}

/** AES-256-GCM with a fresh 96-bit nonce; the result is `nonce || ciphertext`. */
export async function seal(sealKey: string, plain: string): Promise<Uint8Array> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await derive(sealKey, "source", "aes"), enc.encode(plain)));
  const out = new Uint8Array(12 + ct.length);
  out.set(nonce);
  out.set(ct, 12);
  return out;
}

export async function unseal(sealKey: string, sealed: Uint8Array): Promise<string | null> {
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.slice(0, 12) }, await derive(sealKey, "source", "aes"), sealed.slice(12));
    return dec.decode(plain);
  } catch {
    return null;
  }
}

/** `base64url(JCS(claims)).base64url(HMAC)`, the HMAC over the JCS bytes under the purpose's key. */
export async function sign(sealKey: string, purpose: "link" | "cookie", claims: object): Promise<string> {
  const body = enc.encode(jcs(claims));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await derive(sealKey, purpose, "hmac"), body));
  return `${b64url(body)}.${b64url(mac)}`;
}

/** The claims of a token whose HMAC checks (constant time, by `subtle.verify`), else null. */
export async function verifySigned<T>(sealKey: string, purpose: "link" | "cookie", token: string): Promise<T | null> {
  const [body, mac, extra] = token.split(".");
  if (extra !== undefined || !body || !mac) return null;
  const b = unb64url(body);
  const m = unb64url(mac);
  if (!b || !m) return null;
  if (!(await crypto.subtle.verify("HMAC", await derive(sealKey, purpose, "hmac"), m, b))) return null;
  try {
    return JSON.parse(dec.decode(b)) as T;
  } catch {
    return null;
  }
}

/** HMAC-SHA256 of `body` under `secret`, compared with GitHub's `sha256=<hex>` header in constant time. */
export async function githubSignatureOk(secret: string, body: Uint8Array, header: string | null): Promise<boolean> {
  const m = header?.match(/^sha256=([0-9a-f]{64})$/);
  if (!m) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const sig = Uint8Array.from(m[1]!.match(/../g)!, (h) => parseInt(h, 16));
  return crypto.subtle.verify("HMAC", key, sig, body);
}
