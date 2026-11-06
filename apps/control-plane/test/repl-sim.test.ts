import assert from "node:assert/strict";
import { test } from "node:test";
import { Sim } from "../src/repl/sim.ts";

const SEEDS = Number(process.env.REPL_SIM_SEEDS ?? 2000);
const FENCE_SEEDS = Number(process.env.REPL_SIM_FENCE_SEEDS ?? 500);

test("repl-sim: seeded simulation keeps M0-4's nine invariants", async () => {
  let handoffs = 0;
  let forces = 0;
  let doubles = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = await new Sim({ seed, steps: 120 }).run();
    assert.deepEqual(r.violations, [], `seed ${seed}`);
    handoffs += r.handoffs;
    forces += r.forces;
    doubles += r.doubleForces;
  }
  assert.ok(handoffs > 0 && forces > 0 && doubles > 0);
  console.log(`OK sim: ${SEEDS} seeds, 9 invariants, 0 violations, ${handoffs} hand-offs, ${forces} forces, ${doubles} double forces`);
});

test("repl-sim: fence: a user-wide hand-off never leaves an object writable on two deployments", async () => {
  for (let seed = 1; seed <= FENCE_SEEDS; seed++) {
    const r = await new Sim({ seed, steps: 80, objects: 4, fence: true }).runFence();
    assert.deepEqual(r.violations, [], `seed ${seed}`);
  }
  console.log(`OK sim fence: ${FENCE_SEEDS} seeds, a user set of 4 objects, no instant with an object writable on two deployments or a cross-object call applied twice`);
});

test("repl-sim: negative: untagged epochs violate EpochUnique", async () => {
  for (let seed = 1; seed <= 2000; seed++) {
    const r = await new Sim({ seed, steps: 120, untagged: true }).run();
    if (r.violations.some((v) => v.startsWith("EpochUnique"))) {
      console.log(`OK sim negative: with untagged epochs seed ${seed} violates EpochUnique`);
      return;
    }
  }
  assert.fail("no seed violated EpochUnique with untagged epochs: the check does not bite");
});
