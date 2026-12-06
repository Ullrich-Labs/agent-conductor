// Engine acceptance check 4: the walk of engine.md section 9, batch limit 1 (two cards, two servers). The walk
// itself and its state quotient are described in test/support/engine-walk.ts; limit 2 is in
// test/engine-walk-limit2.test.ts and the other walks in test/engine-walk-more.test.ts, so the files run in parallel.

import assert from "node:assert/strict";
import test from "node:test";
import { walk } from "./support/engine-walk.ts";

test("walk: batch limit 1 (two cards, two servers)", () => {
  const started = performance.now();
  const { states, transitions, probes, stages } = walk({ limit: 1, probeOrthogonal: true });
  console.log(`walk limit 1: ${states} states, ${transitions} transitions, ${probes} probes, ${Math.round(performance.now() - started)} ms`);
  for (const s of ["up_next/none", "working/none", "review/none", "fix/none", "merge/owner", "done/none", "dropped/none"]) {
    assert.ok(stages.has(s), `limit 1 walk never reached ${s}`);
  }
});
