// Engine rule E19: every combination of card stage, hold, run state, and fact type returns a well-formed result
// without throwing. Covers all 8 stages x 3 holds x 8 run states (none + 7 RunStates) x 19 fact types (3,648
// combinations) plus batch/null-card views and invalid payloads.

import assert from "node:assert/strict";
import test from "node:test";
import {
  apply,
  defaultPolicy,
  launchKey,
  NEED_OPTIONS,
  want,
  type CardHold,
  type CardStage,
  type Fact,
  type FactType,
  type RunInfo,
  type RunState,
  type View,
} from "../src/engine/index.ts";
import { sha } from "./support/engine-world.ts";

const POLICY = defaultPolicy("e19");
const T0 = 1_000_000;
const SHA1 = sha(1);

const STAGES: readonly CardStage[] = ["up_next", "working", "review", "fix", "gate", "merge", "done", "dropped"];
const HOLDS: readonly CardHold[] = ["none", "owner", "blocked"];
const RUN_STATES: readonly (RunState | null)[] = [null, "reserved", "starting", "running", "unknown", "succeeded", "failed", "cancelled"];

function sampleFacts(runId: number, key: string, needId: number): { type: FactType; fact: Fact }[] {
  return [
    { type: "StartSending", fact: { type: "StartSending", run_id: runId } },
    { type: "StartConfirmed", fact: { type: "StartConfirmed", run_id: runId, external_ref: "agent-1" } },
    { type: "StartRefused", fact: { type: "StartRefused", run_id: runId, error_class: "transient" } },
    { type: "StartUnclear", fact: { type: "StartUnclear", run_id: runId } },
    { type: "LookupFound", fact: { type: "LookupFound", run_id: runId, external_ref: "agent-1", status: "active" } },
    { type: "LookupNotFound", fact: { type: "LookupNotFound", run_id: runId } },
    { type: "RunReported", fact: { type: "RunReported", card_id: 1, launch_key: key, result: { pr_number: 10, head_sha: SHA1, summary: "done" } } },
    { type: "RunObserved", fact: { type: "RunObserved", run_id: runId, observation_id: "obs-1", status: "idle" } },
    { type: "CancelConfirmed", fact: { type: "CancelConfirmed", run_id: runId } },
    { type: "DeadlinePassed", fact: { type: "DeadlinePassed", run_id: runId, deadline_at: T0 } },
    { type: "PullRequestObserved", fact: { type: "PullRequestObserved", card_id: 1, number: 10, state: "open", head_sha: SHA1 } },
    { type: "TaskChanged", fact: { type: "TaskChanged", card_id: 1, closed: true } },
    { type: "TaskIssueAccessChanged", fact: {
      type: "TaskIssueAccessChanged", card_id: 1, status: "needs_owner", reason: "forbidden", observations: 3, first_seen_at: T0,
    } },
    { type: "OwnerDecision", fact: { type: "OwnerDecision", need_id: needId, option: "drop", note: "note", user_id: 1 } },
    { type: "BatchCommand", fact: { type: "BatchCommand", batch_id: 1, command: "pause" } },
    { type: "HostChanged", fact: { type: "HostChanged", host_id: 1, enabled: true } },
    {
      type: "Granted",
      fact: {
        type: "Granted",
        card_id: 1,
        batch_id: 1,
        kind: "work",
        attempt: 1,
        launch_key: key,
        parent_run_id: null,
        host_id: 1,
        slot_id: 1,
        agent_ref: null,
        runtime: "default",
        model: "default",
        effort: "default",
      },
    },
    { type: "CannotPlace", fact: { type: "CannotPlace", card_id: 1, kind: "work", reason: "no_slot_of_role" } },
    { type: "BatchStuck", fact: { type: "BatchStuck", batch_id: 1, cards: [{ card_id: 1, reason: "held" }] } },
  ];
}

function buildView(stage: CardStage, hold: CardHold, runState: RunState | null): { view: View; runId: number; key: string; needId: number } {
  const runId = 10;
  const needId = 50;
  const launch = launchKey(POLICY.installation_id, 1, "work", 1);
  const runs: RunInfo[] =
    runState === null
      ? []
      : [
          {
            id: runId,
            card_id: 1,
            kind: "work",
            attempt: 1,
            parent_run_id: null,
            host_id: 1,
            slot_id: ["reserved", "starting", "running", "unknown"].includes(runState) ? 1 : null,
            launch_key: launch,
            external_ref: runState === "running" ? "agent-1" : null,
            state: runState,
            base_sha: null,
            head_sha: null,
            deadline_at: ["reserved", "starting", "running", "unknown"].includes(runState) ? T0 : null,
            cancel_requested_at: null,
            nudges: 0,
            last_observation_id: null,
            result: null,
            error_class: null,
          },
        ];
  const memberState = stage === "up_next" ? "queued" : stage === "done" || stage === "dropped" ? "finished" : "active";
  const membership = memberState === "finished" ? null : { id: 100, batch_id: 1, card_id: 1, position: 0, state: memberState as "queued" | "active" };
  const openRuns = runs
    .filter((r) => ["reserved", "starting", "running", "unknown"].includes(r.state))
    .map((r) => {
      const { launch_key } = r;
      return { id: r.id, card_id: r.card_id, kind: r.kind, state: r.state, launch_key, deadline_at: r.deadline_at, cancel_requested_at: r.cancel_requested_at };
    });
  const needs =
    hold === "owner"
      ? [{ id: needId, card_id: 1, batch_id: null, kind: "run_failed" as const, options: [...NEED_OPTIONS.run_failed], resolved_at: null, resolution: null }]
      : [];
  const view: View = {
    card: {
      id: 1,
      project_id: 1,
      stage,
      hold,
      hold_reason: hold === "none" ? null : "reason",
      pr_number: stage === "review" || stage === "fix" || stage === "merge" ? 10 : null,
      head_sha: stage === "review" || stage === "fix" || stage === "merge" ? SHA1 : null,
      order_key: 0,
      waiting_on: "slot",
    },
    runs,
    findings: [],
    needs,
    dependencies: [],
    membership,
    batch: {
      id: 1,
      project_id: 1,
      state: "running",
      parallel_limit: 2,
      members: [{ id: 100, batch_id: 1, card_id: 1, position: 0, state: memberState }],
      open_runs: openRuns,
      needs: [],
    },
  };
  return { view, runId, key: launch, needId };
}

test("E19: every combination of stage x hold x run state x fact type returns a defined result without throwing", () => {
  let combinations = 0;
  for (const stage of STAGES) {
    for (const hold of HOLDS) {
      for (const runState of RUN_STATES) {
        const { view, runId, key, needId } = buildView(stage, hold, runState);
        const w = want(view, POLICY);
        assert.ok(w !== null && typeof w.need === "string");
        const facts = sampleFacts(runId, key, needId);
        assert.equal(facts.length, 19, "expected all 19 fact types");
        for (const { fact } of facts) {
          const res = apply(view, fact, T0, POLICY);
          assert.ok(Array.isArray(res.changes));
          assert.equal(res.reason === "applied", res.changes.length > 0, `inconsistent reason ${res.reason} with ${res.changes.length} changes`);
          combinations++;
        }
      }
    }
  }
  assert.equal(combinations, 8 * 3 * 8 * 19);
});

test("E19: null-card views and malformed fact payloads return defined no-change results without throwing", () => {
  const emptyView: View = { card: null, runs: [], findings: [], needs: [], dependencies: [], membership: null, batch: null };
  assert.equal(want(emptyView, POLICY).need, "nothing");
  for (const { fact } of sampleFacts(1, "k", 1)) {
    const res = apply(emptyView, fact, T0, POLICY);
    assert.equal(res.changes.length, 0);
    assert.notEqual(res.reason, "applied");
  }
  // Unknown / malformed payloads
  const { view, key: launch } = buildView("working", "none", "running");
  const badFacts: unknown[] = [
    null,
    { type: "UnknownFact" },
    { type: "StartConfirmed", run_id: 10, external_ref: "" },
    { type: "StartRefused", run_id: 10, error_class: "weird" },
    { type: "RunReported", card_id: 1, launch_key: launch, result: { pr_number: -1, head_sha: "not-a-sha", summary: 123 } },
    { type: "PullRequestObserved", card_id: 1, number: 0, state: "open", head_sha: "bad" },
    { type: "BatchCommand", batch_id: 1, command: "explode" },
  ];
  for (const bad of badFacts) {
    const res = apply(view, bad as Fact, T0, POLICY);
    assert.equal(res.changes.length, 0);
    assert.equal(res.reason, "invalid");
  }
});
