// `pnpm test -- --test-name-pattern=x` hands node a literal `--`, which would end its options.
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";

const app = join(import.meta.dirname, "..");
execFileSync(process.execPath, [join(app, "build.mjs")], { stdio: "inherit" });
const args = process.argv.slice(2).filter((a) => a !== "--");
const r = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...args, "test/*.test.ts"], { cwd: app, stdio: "inherit" });
process.exitCode = r.status ?? 1;
