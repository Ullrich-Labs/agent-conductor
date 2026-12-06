// Engine acceptance check 4: the walk of engine.md section 9, batch limit 2 (two cards, two servers). See
// test/engine-walk.test.ts; a file of its own so it runs in parallel with the others.

import assert from "node:assert/strict";
import test from "node:test";
import { walk } from "./support/engine-walk.ts";

test("walk: batch limit 2 (two cards, two servers)", () => {
  const started = performance.now();
  const { states, transitions, probes, stages } = walk({ limit: 2, probeOrthogonal: false });
  console.log(`walk limit 2: ${states} states, ${transitions} transitions, ${probes} probes, ${Math.round(performance.now() - started)} ms`);
  for (const s of ["working/none", "review/none", "fix/none", "merge/owner", "done/none", "dropped/none"]) {
    assert.ok(stages.has(s), `limit 2 walk never reached ${s}`);
  }
});
