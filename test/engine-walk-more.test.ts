// Engine acceptance check 4, continued: the walk with a dependency, the walk of pull request follow-ups, and the
// walks with server outages and batch controls (see test/support/engine-walk.ts).

import assert from "node:assert/strict";
import test from "node:test";
import { walk } from "./support/engine-walk.ts";

test("walk: batch limit 2 with dependency (card 2 depends on card 1)", () => {
  const started = performance.now();
  const { states, transitions, probes, stages } = walk({ limit: 2, dependency: true, probeOrthogonal: false });
  console.log(`walk limit 2 with dependency: ${states} states, ${transitions} transitions, ${probes} probes, ${Math.round(performance.now() - started)} ms`);
  for (const s of ["up_next/none", "up_next/owner", "working/none", "review/none", "fix/none", "merge/owner", "done/none", "dropped/none"]) {
    assert.ok(stages.has(s), `dependency walk never reached ${s}`);
  }
});

test("walk: pull request closed, reopened and replaced are walked on (one card in the batch)", () => {
  const started = performance.now();
  const { states, transitions, followUps: follow } = walk({ limit: 1, prFollowUps: true, singleCard: true, probeOrthogonal: true });
  console.log(`walk pull request follow-ups: ${states} states, ${transitions} transitions, ${Math.round(performance.now() - started)} ms`);
  // The states after a closed pull request are visited: reopened (it then merges with states already seen, since a
  // resolved entry is not rule-visible), replaced and carried on to the end, and dropped.
  for (const f of ["pr_closed:pr_reopened:review", "pr_closed:pr_reopened:merge", "pr_closed:continue_new_pr:merge", "pr_closed:continue_new_pr:done", "pr_closed:drop:dropped"]) {
    assert.ok(follow.has(f), `pull request walk never reached ${f} (seen: ${[...follow].sort().join(", ")})`);
  }
});

test("walk: two cards with server outage/recovery and batch controls (limit 1 and 2)", () => {
  const started = performance.now();
  const r1 = walk({ limit: 1, hostOutage: true, startDraft: true, maxNudges: 0 });
  const r2 = walk({ limit: 2, hostOutage: true, startDraft: true, maxNudges: 0 });
  const r3 = walk({ limit: 1, hostOutage: true, batchControl: true, maxNudges: 0 });
  const totalStates = r1.states + r2.states + r3.states;
  const totalTransitions = r1.transitions + r2.transitions + r3.transitions;
  console.log(`walk outage+batch: ${totalStates} states (${r1.states}/${r2.states}/${r3.states}), ${totalTransitions} transitions, ${Math.round(performance.now() - started)} ms`);
  assert.ok(r1.stages.has("up_next/blocked"), "outage walk (limit 1) never reached up_next/blocked");
  assert.ok(r2.stages.has("up_next/blocked"), "outage walk (limit 2) never reached up_next/blocked");
  assert.ok(r1.stages.has("review/owner"), "outage walk never hit reviewer CannotPlace (review/owner)");
});
