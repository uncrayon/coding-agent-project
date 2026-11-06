import assert from "node:assert/strict";
import { test } from "node:test";
import { Sim } from "../src/repl/sim.ts";

// Its own file so it runs beside repl-sim.test.ts instead of after it.
const FENCE_SEEDS = Number(process.env.REPL_SIM_FENCE_SEEDS ?? 500);

test("repl-sim: fence: a user-wide hand-off never leaves an object writable on two deployments", async () => {
  for (let seed = 1; seed <= FENCE_SEEDS; seed++) {
    const r = await new Sim({ seed, steps: 80, objects: 4, fence: true }).runFence();
    assert.deepEqual(r.violations, [], `seed ${seed}`);
  }
  console.log(`OK sim fence: ${FENCE_SEEDS} seeds, a user set of 4 objects, no instant with an object writable on two deployments or a cross-object call applied twice`);
});
