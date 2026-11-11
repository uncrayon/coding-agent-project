// The hermetic scenarios (docs/M5.2-PLAN.md §6). Each is `{ title, run(ctx) }`; E1b adds L, P, R, A and X.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const text = (root, rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : "");
const stubbed = (root, rel) => text(root, rel) === "" || text(root, rel).includes("U0-S stub");

/** Which units' code is in the tree, read from the sources: a U0-S stub still says so in its header. */
export function detectUnits(root) {
  return {
    "U0-A": existsSync(join(root, "apps/node/data/chatgpt-plan.json")),
    L1a: !stubbed(root, "apps/node/src/logins/mod.rs") && text(root, "apps/node/src/local_http.rs").includes("/admin/logins"),
    B1b: !stubbed(root, "apps/node/src/logins/chatgpt.rs"),
    B2b: !text(root, "apps/node/src/gateway/plan.rs").includes("unimplemented!"),
    S1a: !stubbed(root, "apps/node/src/process/sandbox.rs"),
    W1: /login_unavailable/.test(text(root, "apps/control-plane/src/index.ts") + text(root, "apps/control-plane/src/user-do.ts")),
    W2: existsSync(join(root, "apps/web/src/login-strings.ts")),
  };
}

export const SCENARIOS = {};
