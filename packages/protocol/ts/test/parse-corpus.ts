// Prints one JSON line per fixture, in the format of the Rust `parse-corpus` bin.
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { parseAs } from "../src/parse.ts";

for (const file of process.argv.slice(2)) {
  const r = parseAs(basename(dirname(file)), readFileSync(file, "utf8"));
  const line = r.ok
    ? { file, ok: true, variant: r.value.variant, value: r.value.value }
    : { file, ok: false, code: r.code, message: r.message };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}
