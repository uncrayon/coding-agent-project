// RFC 8785 lives in the protocol package so Rust, TypeScript and the e2e hash the same bytes.
// This module adds the synchronous SHA-256 a commit needs inside its transaction.
import { createHash } from "node:crypto";
import { entryHashInput, GENESIS_SHA, jcs } from "@alethio/protocol";
import type { ReplEntry } from "@alethio/protocol";

export { GENESIS_SHA, jcs };

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The sha an entry stores: `sha256(prev + "\n" + JCS(body))`. */
export const entrySha = (prev: string, e: Omit<ReplEntry, "sha">): string => sha256(entryHashInput(prev, e));
