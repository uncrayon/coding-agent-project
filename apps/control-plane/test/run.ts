// `pnpm test -- --test-name-pattern=x` hands node a literal `--`, which would end its options.
// Files run in parallel (node's default, one fewer than the CPUs): every stack takes a free port (onFreePort).
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";

const app = join(import.meta.dirname, "..");
execFileSync(process.execPath, [join(app, "../web/build.mjs")], { cwd: join(app, "../web"), stdio: "inherit" });
execFileSync(process.execPath, [join(app, "build.mjs")], { stdio: "inherit" });
const args = process.argv.slice(2).filter((a) => a !== "--");
const r = spawnSync(process.execPath, ["--test", ...args, "test/*.test.ts"], { cwd: app, stdio: "inherit" });
process.exitCode = r.status ?? 1;
