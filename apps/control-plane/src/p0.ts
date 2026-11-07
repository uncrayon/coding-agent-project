// The P0 outcomes of docs/M4-P0.md as data. A probe rerun that changes one changes it here and in
// apps/node/src/p0.rs; nothing else in the control plane branches on a probe result.
const MIB = 1 << 20;

/** Row 1: capture triggers work on workerd, Cloudflare and Celld, so the log is physical (§1.3). */
export const REPL_MODE: "physical" | "log+tables" = "physical";
/** Row 1: `abs()` of INT64_MIN raises, so the integer encoding compares against explicit bounds. */
export const CAPTURE_INT_BOUNDS = "explicit" as const;
/** Row 2: `inflateSync(…, { info: true })` reports bytes consumed on workerd and Cloudflare (not on Celld). */
export const ZLIB: "node:zlib" | "pako" = "node:zlib";
/** Row 3: Cloudflare serves the uploaded module back byte for byte from this path (multipart, part `worker.js`). */
export const READBACK_PATH = "/workers/scripts/:name/content/v2";
/** Row 4: R2 refused with 10042, so packs live in `pack_chunks` on every target. */
export const BLOBS: "chunks" | "r2" = "chunks";
/** Row 7: Celld runs the bundle, as an async replica only (no `info` from zlib, bindings from `vars` only). */
export const CELLD = { included: true, indexesPacks: false, bindingsFromEnv: false } as const;
/** Row 13: 64 MiB packs indexed on Cloudflare; halved and capped. */
export const PACK_MAX_BYTES = 32 * MIB;
export const OBJECT_MAX_BYTES = 16 * MIB;
/** Row 14: Workers Free, 100 000 DO rows written a day; a third of it per e2e run (full runs measured 26 654 to 29 077). */
export const CF_ROW_BUDGET = 33_000;
/** Row 14: subrequests per invocation on Workers Free; orchestration steps stay under it. */
export const CF_SUBREQUESTS = 50;
/** Row 15: the largest ship batch Cloudflare applied. */
export const SHIP_MAX_ENTRIES = 256;
export const SHIP_MAX_BYTES = 4 * MIB;
