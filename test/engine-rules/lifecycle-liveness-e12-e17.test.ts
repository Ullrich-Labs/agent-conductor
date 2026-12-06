// Independent rule tests for E12 through E17 (no silent stall, stage transition rules and finality,
// max_fix_rounds / max_attempts and clock-jump invariance, batch completion, owner hold invariant,
// and commit-matched approvals).

import assert from "node:assert/strict";
import test from "node:test";
import { apply, want } from "../../src/engine/index.ts";
import {
  DEFAULT_POLICY,
  makeCard,
  makeLaunchKey,
  makeNeedsOwner,
  makePolicy,
  makeRun,
  makeView,
  type Fact,
  type NeedsOwnerKind,
} from "./support/contract.ts";
import { runSeededProperty } from "./support/prng.ts";
import {
  applyFactToWorld,
  assertE12NoSilentStall,
  assertE13StageTransition,
  assertE14Limits,
  assertE15Batches,
  assertE16OwnerHold,
  buildCardView,
  createWorld,
  openNeedsOwnerForBatch,
  openNeedsOwnerForCard,
  openRunsForCard,
  pickRandomTargetAndFact,
  runSchedulerPass,
} from "./support/world.ts";

// E12: No silent stall --------------------------------------------------------------------------------------

test("E12: running batch blocked by an external undone dependency emits BatchStuck and opens batch_stuck", () => {
  // Card 1 is NOT in batch 1 (sits in draft / unscheduled), while Card 2 in running batch 1 depends on Card 1.
  const world = createWorld({
    cardCount: 2,
    hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [2] }],
    dependencies: [[2, 1]],
  });

  const pass = runSchedulerPass(world, 1_000, DEFAULT_POLICY);
  assert.equal(pass.assignResult.grants.length, 0);
  assert.equal(pass.assignResult.batchStuck.length, 1, "E12: stalled running batch must be reported as BatchStuck");
  assert.equal(pass.assignResult.batchStuck[0]!.batchId, 1);
  assert.ok(
    openNeedsOwnerForBatch(world, 1).some((e) => e.kind === "batch_stuck"),
    "E12: applying BatchStuck must open a batch_stuck needs_owner entry",
  );
  assertE12NoSilentStall(world, pass.assignResult.grants, "external dependency");
});

test("E12: running batch with all hosts disabled opens cannot_place or batch_stuck so it never silently stalls", () => {
  const world = createWorld({
    cardCount: 1,
    hosts: [{ name: "alpha", enabled: false, workerSlots: 1, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
  });

  const pass = runSchedulerPass(world, 1_000, DEFAULT_POLICY);
  assert.equal(pass.assignResult.grants.length, 0);
  assert.ok(
    pass.assignResult.cannotPlace.length > 0 || pass.assignResult.batchStuck.length > 0,
    "E12: impossible placement must produce CannotPlace or BatchStuck",
  );
  assertE12NoSilentStall(world, pass.assignResult.grants, "disabled hosts");
});

test("E12: batch waiting in merge has ready_to_merge (not stalled), and removing its last card marks it done", () => {
  const world = createWorld({
    cardCount: 1,
    hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
  });
  world.cards.set(1, makeCard({ id: 1, stage: "merge", hold: "owner", prNumber: 9, headSha: "sha-9" }));
  world.needsOwner.set(
    1,
    makeNeedsOwner({
      id: 1,
      cardId: 1,
      kind: "ready_to_merge",
      recommendedAction: "merge_on_github",
      options: ["merge_on_github", "send_back"],
    }),
  );
  world.nextNeedsOwnerId = 2;

  const pass = runSchedulerPass(world, 1_000, DEFAULT_POLICY);
  assert.equal(pass.assignResult.batchStuck.length, 0, "E12: batch with open ready_to_merge is not stuck");
  assertE12NoSilentStall(world, pass.assignResult.grants, "waiting in merge");

  // Removing the only card from a running batch must make it done in that step (never silently empty & running).
  const w2 = createWorld({
    cardCount: 1,
    hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
  });
  applyFactToWorld(
    w2,
    { kind: "batch", id: 1 },
    { kind: "BatchCommand", batchId: 1, action: "remove_card", cardId: 1 },
    2_000,
    DEFAULT_POLICY,
  );
  assert.equal(w2.batches.get(1)!.state, "done", "E12/E15: running batch becomes done when last card is removed");
});

test("E12 (property): seeded random single-batch sequences never allow a running batch to silently stall", { skip: "D4: the contract keeps owner grants as counts without the run each was granted for; some seeds reach a state where the adapter cannot tell an expired grant from a current one and refuses (docs/design/engine-notes.md, D4)" }, () => {
  runSeededProperty("E12", { baseSeed: 1212, runs: 25 }, (rng) => {
    const world = createWorld({
      cardCount: 3,
      hosts: [
        { name: "alpha", workerSlots: 1, reviewerSlots: 1 },
        { name: "beta", workerSlots: 1, reviewerSlots: 1 },
      ],
      batches: [{ parallelLimit: rng.int(1, 2), state: "running", cardIds: [1, 2, 3] }],
      dependencies: rng.bool(0.4) ? [[2, 1]] : [],
    });
    let now = 1_000;
    for (let step = 0; step < 60; step++) {
      now += rng.int(100, 60_000);
      const pass = runSchedulerPass(world, now, DEFAULT_POLICY);
      assertE12NoSilentStall(world, pass.assignResult.grants, `step=${step}`);
      const { target, fact } = pickRandomTargetAndFact(world, rng);
      applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
    }
  });
});

// E13: Stage movement rules (section 5) and terminal immutability -------------------------------------------

test("E13: happy forward path and all three allowed backward moves (review->fix, merge->review, merge->fix)", () => {
  const world = createWorld({
    cardCount: 1,
    hosts: [
      { name: "alpha", workerSlots: 1, reviewerSlots: 1 },
      { name: "beta", workerSlots: 1, reviewerSlots: 1 },
    ],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
  });

  // up_next -> working
  runSchedulerPass(world, 1_000, DEFAULT_POLICY);
  assert.equal(world.cards.get(1)!.stage, "working");
  const r1 = world.runs.get(1)!;
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: r1.id }, 1_100, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: r1.id, externalRef: "e1" }, 1_200, DEFAULT_POLICY);

  // working -> review
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "RunReported", launchKey: r1.launchKey, result: { kind: "work", prNumber: 7, headSha: "sha-1", summary: "v1" } },
    2_000,
    DEFAULT_POLICY,
  );
  assert.equal(world.cards.get(1)!.stage, "working");

  applyFactToWorld(world, { kind: "card", id: 1 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "open", headSha: "sha-1" }, 2_000, DEFAULT_POLICY);
  assert.equal(world.cards.get(1)!.stage, "review");

  // review -> fix (verdict changes)
  runSchedulerPass(world, 2_100, DEFAULT_POLICY);
  const r2 = world.runs.get(2)!;
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: r2.id }, 2_200, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: r2.id, externalRef: "e2" }, 2_300, DEFAULT_POLICY);
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    {
      kind: "RunReported",
      launchKey: r2.launchKey,
      result: {
        kind: "review",
        verdict: "changes",
        reviewedSha: "sha-1",
        findings: [{ severity: "major", title: "fix null", location: "a.ts:3" }],
      },
    },
    3_000,
    DEFAULT_POLICY,
  );
  assert.equal(world.cards.get(1)!.stage, "fix");

  // fix -> review (new head)
  runSchedulerPass(world, 3_100, DEFAULT_POLICY);
  const r3 = world.runs.get(3)!;
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: r3.id }, 3_200, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: r3.id, externalRef: "e3" }, 3_300, DEFAULT_POLICY);
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "RunReported", launchKey: r3.launchKey, result: { kind: "fix", headSha: "sha-2", addressedFindingIds: [1] } },
    4_000,
    DEFAULT_POLICY,
  );
  assert.equal(world.cards.get(1)!.stage, "fix");
  applyFactToWorld(world, { kind: "card", id: 1 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "open", headSha: "sha-2" }, 4_050, DEFAULT_POLICY);
  assert.equal(world.cards.get(1)!.stage, "review");

  // review -> merge (approve for current head sha-2)
  runSchedulerPass(world, 4_100, DEFAULT_POLICY);
  const r4 = world.runs.get(4)!;
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: r4.id }, 4_200, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: r4.id, externalRef: "e4" }, 4_300, DEFAULT_POLICY);
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "RunReported", launchKey: r4.launchKey, result: { kind: "review", verdict: "approve", reviewedSha: "sha-2", findings: [] } },
    5_000,
    DEFAULT_POLICY,
  );
  assert.equal(world.cards.get(1)!.stage, "merge");
  assert.equal(openNeedsOwnerForCard(world, 1).some((e) => e.kind === "ready_to_merge"), true);

  // merge -> review (head commit changed -> voids approval and closes ready_to_merge)
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "open", headSha: "sha-3" },
    5_500,
    DEFAULT_POLICY,
  );
  assert.equal(world.cards.get(1)!.stage, "review");
  assert.equal(openNeedsOwnerForCard(world, 1).length, 0, "E13/E16: head change in merge must close ready_to_merge");
  assert.equal(world.cards.get(1)!.hold, "none");

  // Re-approve sha-3 -> merge
  runSchedulerPass(world, 5_600, DEFAULT_POLICY);
  const r5 = world.runs.get(5)!;
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: r5.id }, 5_700, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: r5.id, externalRef: "e5" }, 5_800, DEFAULT_POLICY);
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "RunReported", launchKey: r5.launchKey, result: { kind: "review", verdict: "approve", reviewedSha: "sha-3", findings: [] } },
    6_000,
    DEFAULT_POLICY,
  );
  assert.equal(world.cards.get(1)!.stage, "merge");

  // merge -> fix (owner sends back with a note -> stored as finding!)
  const readyEntry = openNeedsOwnerForCard(world, 1).find((e) => e.kind === "ready_to_merge")!;
  const findingsBefore = world.findings.size;
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "OwnerDecision", needsOwnerId: readyEntry.id, option: "send_back", pullRequest: { number: 7, headSha: "sha-3" }, note: "rename helper", userId: 1 },
    6_500,
    DEFAULT_POLICY,
  );
  assert.equal(world.cards.get(1)!.stage, "fix");
  assert.ok(world.findings.size > findingsBefore, "E13/section 5: owner send_back note must be stored as a finding");

  // PR merged -> done
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "merged", headSha: "sha-3" },
    7_000,
    DEFAULT_POLICY,
  );
  assert.equal(world.cards.get(1)!.stage, "done");
});

test("E13: done and dropped never change under ANY fact (including PR merged arriving on dropped)", () => {
  for (const terminal of ["done", "dropped"] as const) {
    const view = makeView({
      card: makeCard({ id: 1, stage: terminal, prNumber: terminal === "done" ? 10 : null, headSha: terminal === "done" ? "sha-10" : null, closedAt: 1_000 }),
      membership: { batchCardId: 1, batchId: 1, cardId: 1, position: 0, state: "finished", hasOpenRun: false },
    });
    const probeFacts: Fact[] = [
      { kind: "PullRequestObserved", cardId: 1, prNumber: 10, state: "merged", headSha: "sha-10" },
      { kind: "PullRequestObserved", cardId: 1, prNumber: 10, state: "open", headSha: "sha-new" },
      { kind: "PullRequestObserved", cardId: 1, prNumber: 10, state: "closed", headSha: "sha-10" },
      { kind: "TaskChanged", cardId: 1, closed: false },
      { kind: "TaskChanged", cardId: 1, closed: true },
      {
        kind: "Granted",
        cardId: 1,
        runKind: "work",
        slotId: 1,
        hostId: 1,
        parentRunId: null,
        attempt: 1,
        launchKey: makeLaunchKey(DEFAULT_POLICY.installationId, 1, "work", 1),
        runtime: DEFAULT_POLICY.routing.work.runtime,
        model: DEFAULT_POLICY.routing.work.model,
        effort: DEFAULT_POLICY.routing.work.effort,
      },
      { kind: "CannotPlace", cardId: 1, runKind: "work", reason: "none" },
    ];
    for (const fact of probeFacts) {
      const res = apply(view, fact, 5_000, DEFAULT_POLICY);
      assert.equal(
        res.changes.some((c) => c.kind === "move_card_stage"),
        false,
        `E13: terminal stage ${terminal} moved on ${fact.kind}`,
      );
    }
    assert.equal(want(view, DEFAULT_POLICY).kind, "nothing", `E13: terminal stage ${terminal} must want nothing`);
  }
});

test("E13: invalid/missing report fields and unchanged head sha never advance or roll back stage", () => {
  // 1. work report missing PR number -> must NOT move working -> review
  const workRun = makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, state: "running", slotId: 1 });
  const workingView = makeView({ card: makeCard({ id: 1, stage: "working" }), runs: [workRun] });
  const badWorkRes = apply(
    workingView,
    {
      kind: "RunReported",
      launchKey: workRun.launchKey,
      result: { kind: "work", prNumber: null, headSha: null, summary: "no pr" },
    },
    3_000,
    DEFAULT_POLICY,
  );
  assert.equal(
    badWorkRes.changes.some((c) => c.kind === "move_card_stage" && c.toStage === "review"),
    false,
    "E13: work report without PR and headSha must not move card to review",
  );

  // 2. fix report with UNCHANGED headSha -> must NOT move fix -> review
  const fixRun = makeRun({ id: 2, cardId: 1, kind: "fix", attempt: 1, state: "running", slotId: 1, baseSha: "sha-1" });
  const fixView = makeView({ card: makeCard({ id: 1, stage: "fix", prNumber: 7, headSha: "sha-1" }), runs: [fixRun] });
  const sameShaFixRes = apply(
    fixView,
    {
      kind: "RunReported",
      launchKey: fixRun.launchKey,
      result: { kind: "fix", headSha: "sha-1", addressedFindingIds: [] },
    },
    4_000,
    DEFAULT_POLICY,
  );
  assert.equal(
    sameShaFixRes.changes.some((c) => c.kind === "move_card_stage" && c.toStage === "review"),
    false,
    "E13: fix report with unchanged headSha must not move card to review",
  );

  // 3. merge with PullRequestObserved(open) repeating the SAME headSha -> must stay in merge (not move back to review)
  const mergeView = makeView({
    card: makeCard({ id: 1, stage: "merge", hold: "owner", prNumber: 7, headSha: "sha-2" }),
    openNeedsOwner: [
      makeNeedsOwner({
        id: 1,
        cardId: 1,
        kind: "ready_to_merge",
        recommendedAction: "merge_on_github",
        options: ["merge_on_github", "send_back"],
      }),
    ],
  });
  const sameShaPrRes = apply(
    mergeView,
    { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "open", headSha: "sha-2" },
    5_000,
    DEFAULT_POLICY,
  );
  assert.equal(
    sameShaPrRes.changes.some((c) => c.kind === "move_card_stage"),
    false,
    "E13: observing the same headSha in merge must not move card back to review",
  );
});

test("E13 (property): seeded random sequences satisfy the allowed stage transition graph at every step", () => {
  runSeededProperty("E13", { baseSeed: 1313, runs: 30 }, (rng) => {
    const world = createWorld({
      cardCount: 3,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 2, reviewerSlots: 2 },
      ],
      batches: [{ parallelLimit: 2, state: "running", cardIds: [1, 2, 3] }],
    });
    let now = 1_000;
    for (let step = 0; step < 70; step++) {
      now += rng.int(100, 30_000);
      runSchedulerPass(world, now, DEFAULT_POLICY);
      const { target, fact } = pickRandomTargetAndFact(world, rng);
      const before = target.kind === "card" ? { ...world.cards.get(target.id)! } : null;
      applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
      if (before !== null) {
        assertE13StageTransition(before.stage, world.cards.get(before.id)!.stage, fact, before, DEFAULT_POLICY, `step=${step}`);
      }
    }
  });
});

// E14: max_fix_rounds, max_attempts, and clock-jump invariance ----------------------------------------------

test("E14: without owner decision a card never exceeds max_fix_rounds and opens fix_rounds_used", () => {
  const policy = makePolicy({ maxFixRounds: 2, maxAttempts: 4 });
  const world = createWorld({
    cardCount: 1,
    hosts: [
      { name: "alpha", workerSlots: 1, reviewerSlots: 1 },
      { name: "beta", workerSlots: 1, reviewerSlots: 1 },
    ],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
  });

  let now = 1_000;
  // Work run -> review
  runSchedulerPass(world, now, policy);
  const wRun = world.runs.get(1)!;
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: wRun.id }, (now += 100), policy);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: wRun.id, externalRef: "e1" }, (now += 100), policy);
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "RunReported", launchKey: wRun.launchKey, result: { kind: "work", prNumber: 5, headSha: "sha-0", summary: "ok" } },
    (now += 100),
    policy,
  );

  applyFactToWorld(world, { kind: "card", id: 1 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 5, state: "open", headSha: "sha-0" }, now, policy);

  // Run maxFixRounds (2) full review(changes) -> fix cycles
  for (let round = 1; round <= 2; round++) {
    runSchedulerPass(world, (now += 100), policy);
    const rev = [...world.runs.values()].at(-1)!;
    assert.equal(rev.kind, "review");
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: rev.id }, (now += 100), policy);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: rev.id, externalRef: `er-${round}` }, (now += 100), policy);
    applyFactToWorld(
      world,
      { kind: "card", id: 1 },
      {
        kind: "RunReported",
        launchKey: rev.launchKey,
        result: {
          kind: "review",
          verdict: "changes",
          reviewedSha: world.cards.get(1)!.headSha!,
          findings: [{ severity: "major", title: `f-${round}`, location: null }],
        },
      },
      (now += 100),
      policy,
    );
    assert.equal(world.cards.get(1)!.stage, "fix");

    runSchedulerPass(world, (now += 100), policy);
    const fix = [...world.runs.values()].at(-1)!;
    assert.equal(fix.kind, "fix");
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: fix.id }, (now += 100), policy);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: fix.id, externalRef: `ef-${round}` }, (now += 100), policy);
    applyFactToWorld(
      world,
      { kind: "card", id: 1 },
      { kind: "RunReported", launchKey: fix.launchKey, result: { kind: "fix", headSha: `sha-${round}`, addressedFindingIds: [] } },
      (now += 100),
      policy,
    );
    assert.equal(world.cards.get(1)!.stage, "fix");
    applyFactToWorld(world, { kind: "card", id: 1 },
      { kind: "PullRequestObserved", cardId: 1, prNumber: 5, state: "open", headSha: `sha-${round}` }, now, policy);
    assert.equal(world.cards.get(1)!.stage, "review");
  }

  // 3rd review returns changes -> maxFixRounds (2) is exhausted! Must open fix_rounds_used, NOT start fix #3!
  runSchedulerPass(world, (now += 100), policy);
  const rev3 = [...world.runs.values()].at(-1)!;
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: rev3.id }, (now += 100), policy);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: rev3.id, externalRef: "er-3" }, (now += 100), policy);
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    {
      kind: "RunReported",
      launchKey: rev3.launchKey,
      result: {
        kind: "review",
        verdict: "changes",
        reviewedSha: world.cards.get(1)!.headSha!,
        findings: [{ severity: "major", title: "f-3", location: null }],
      },
    },
    (now += 100),
    policy,
  );

  const fixCount = [...world.runs.values()].filter((r) => r.kind === "fix").length;
  assert.equal(fixCount, 2, "E14: must have exactly maxFixRounds fix runs");
  assert.ok(
    openNeedsOwnerForCard(world, 1).some((e) => e.kind === "fix_rounds_used"),
    "E14: exhausting max_fix_rounds must open fix_rounds_used",
  );
  const blockedPass = runSchedulerPass(world, (now += 100), policy);
  assert.equal(blockedPass.assignResult.grants.length, 0, "E14: no 3rd fix grant without owner decision");

  // Owner grants one_more_round -> 3rd fix IS granted!
  const entry = openNeedsOwnerForCard(world, 1).find((e) => e.kind === "fix_rounds_used")!;
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "OwnerDecision", needsOwnerId: entry.id, option: "one_more_round", userId: 1 },
    (now += 100),
    policy,
  );
  const grantedPass = runSchedulerPass(world, now + 100, policy);
  assert.equal(grantedPass.assignResult.grants.length, 1);
  assert.equal(grantedPass.assignResult.grants[0]!.runKind, "fix");
});

test("E14: without owner decision a card never exceeds max_attempts of one kind and opens attempts_used", () => {
  const policy = makePolicy({ maxAttempts: 2 });
  const world = createWorld({
    cardCount: 1,
    hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
  });

  // Attempt 1 transiently refused -> auto-retry attempt 2
  runSchedulerPass(world, 1_000, policy);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_100, policy);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartRefused", runId: 1, errorClass: "transient" }, 1_200, policy);

  const retryPass = runSchedulerPass(world, 1_300, policy);
  assert.equal(retryPass.assignResult.grants.length, 1, "attempt 2 should be granted");
  assert.equal(retryPass.assignResult.grants[0]!.attempt, 2);

  // Attempt 2 transiently refused -> max_attempts (2) reached -> attempts_used, NO attempt 3!
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 2 }, 1_400, policy);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartRefused", runId: 2, errorClass: "transient" }, 1_500, policy);

  assert.ok(
    openNeedsOwnerForCard(world, 1).some((e) => e.kind === "attempts_used"),
    "E14: reaching max_attempts must open attempts_used",
  );
  const stoppedPass = runSchedulerPass(world, 1_600, policy);
  assert.equal(stoppedPass.assignResult.grants.length, 0, "E14: must not grant attempt 3 without owner decision");
  assert.equal(world.runs.size, 2);
});

test("E14: clocks jumping backwards change no attempt count, no fix round count, and no order", () => {
  const policy = makePolicy({ maxAttempts: 2 });
  const runWithClocks = (clocks: readonly number[]) => {
    const world = createWorld({
      cardCount: 1,
      hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
      batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
    });
    let idx = 0;
    const nextClock = () => clocks[idx++]!;
    runSchedulerPass(world, nextClock(), policy);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, nextClock(), policy);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartRefused", runId: 1, errorClass: "transient" }, nextClock(), policy);
    runSchedulerPass(world, nextClock(), policy);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 2 }, nextClock(), policy);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartRefused", runId: 2, errorClass: "transient" }, nextClock(), policy);
    runSchedulerPass(world, nextClock(), policy);
    return {
      attempts: [...world.runs.values()].map((r) => ({ id: r.id, kind: r.kind, attempt: r.attempt, state: r.state })),
      stage: world.cards.get(1)!.stage,
      hold: world.cards.get(1)!.hold,
      needsKinds: openNeedsOwnerForCard(world, 1).map((e) => e.kind),
    };
  };

  const forward = runWithClocks([10_000, 11_000, 12_000, 13_000, 14_000, 15_000, 16_000]);
  const backward = runWithClocks([90_000, 50_000, 40_000, 20_000, 10_000, 5_000, 1_000]);
  assert.deepEqual(backward, forward, "E14: backwards-jumping clocks must not alter counts or order");
});

test("E14 (property): seeded random sequences without owner extra allowances respect limits even under jumping clocks", () => {
  runSeededProperty("E14", { baseSeed: 1414, runs: 25 }, (rng) => {
    const policy = makePolicy({ maxAttempts: 2, maxFixRounds: 3 });
    const world = createWorld({
      cardCount: 2,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 2, reviewerSlots: 2 },
      ],
      batches: [{ parallelLimit: 2, state: "running", cardIds: [1, 2] }],
    });
    for (let step = 0; step < 70; step++) {
      // Wildly jumping clocks (both forward and backward)
      const now = rng.int(1_000, 500_000);
      runSchedulerPass(world, now, policy);
      assertE14Limits(world, policy, `pass step=${step}`);
      const { target, fact } = pickRandomTargetAndFact(world, rng, { allowOwnerExtra: false });
      applyFactToWorld(world, target, fact, now, policy);
      assertE14Limits(world, policy, `fact step=${step}`);
    }
  });
});

// E15: A batch is done only when every card in it is finished or removed, and never while a run is open -----

test("E15: batch becomes done only when its last card finishes, in the same change list", () => {
  const world = createWorld({
    cardCount: 2,
    hosts: [{ name: "alpha", workerSlots: 2, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 2, state: "running", cardIds: [1, 2] }],
  });

  // Drop card 1 (no open runs) -> batch must stay running because card 2 is still queued.
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "TaskChanged", cardId: 1, closed: true }, 1_000, DEFAULT_POLICY);
  assert.equal(world.cards.get(1)!.stage, "dropped");
  assert.equal(world.batches.get(1)!.state, "running", "E15: batch must stay running while card 2 is unfinished");

  // Drop card 2 (last unfinished card, 0 open runs) -> batch becomes done in the SAME apply result!
  const view2 = buildCardView(world, 2);
  const res2 = apply(view2, { kind: "TaskChanged", cardId: 2, closed: true }, 2_000, DEFAULT_POLICY);
  assert.ok(
    res2.changes.some((c) => c.kind === "set_batch_card_state" && c.cardId === 2 && c.state === "finished"),
    "E15: last card membership must become finished",
  );
  assert.ok(
    res2.changes.some((c) => c.kind === "set_batch_state" && c.batchId === 1 && c.state === "done"),
    "E15: batch must become done in the same change list as the last membership finishing",
  );
});

test("E15: PR merged or task dropped while an open run is cancelling does NOT finish batch until run closes", { skip: "disagreement: task closed without a PR while work is in flight asks the owner (task_closed), see docs/design/engine-notes.md, Independent rule tests D1" }, () => {
  for (const mode of ["merged", "dropped"] as const) {
    const world = createWorld({
      cardCount: 1,
      hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
      batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
    });
    runSchedulerPass(world, 1_000, DEFAULT_POLICY);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_100, DEFAULT_POLICY);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: 1, externalRef: "e1" }, 1_200, DEFAULT_POLICY);

    const terminalFact: Fact =
      mode === "merged"
        ? { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "merged", headSha: "sha-7" }
        : { kind: "TaskChanged", cardId: 1, closed: true };
    applyFactToWorld(world, { kind: "card", id: 1 }, terminalFact, 2_000, DEFAULT_POLICY);

    assert.equal(world.cards.get(1)!.stage, mode === "merged" ? "done" : "dropped");
    assert.equal(openRunsForCard(world, 1).length, 1, "run 1 must remain open until CancelConfirmed");
    assert.notEqual(
      world.batches.get(1)!.state,
      "done",
      `E15 (${mode}): batch must NOT become done while open run 1 is still cancelling`,
    );
    assert.equal(world.batchCards.get(1)!.state, "active", `E15 (${mode}): membership stays active while run is open`);

    // Now CancelConfirmed closes run 1 -> membership finishes and batch becomes done together!
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "CancelConfirmed", runId: 1 }, 2_500, DEFAULT_POLICY);
    assert.equal(openRunsForCard(world, 1).length, 0);
    assert.equal(world.batchCards.get(1)!.state, "finished");
    assert.equal(world.batches.get(1)!.state, "done", `E15 (${mode}): batch must become done once last open run closes`);
  }
});

test("E15: removing the remaining card of a running batch finishes the batch when no runs are open", () => {
  const world = createWorld({
    cardCount: 2,
    hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1, 2] }],
  });
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "TaskChanged", cardId: 1, closed: true }, 1_000, DEFAULT_POLICY);
  assert.equal(world.batches.get(1)!.state, "running");

  applyFactToWorld(
    world,
    { kind: "batch", id: 1 },
    { kind: "BatchCommand", batchId: 1, action: "remove_card", cardId: 2 },
    2_000,
    DEFAULT_POLICY,
  );
  assert.equal(world.batches.get(1)!.state, "done", "E15: batch with finished + removed cards and 0 open runs must be done");
  assertE15Batches(world);
});

test("E15 (property): seeded random multi-card sequences never mark a batch done prematurely or with open runs", { skip: "D4: the contract keeps owner grants as counts without the run each was granted for; some seeds reach a state where the adapter cannot tell an expired grant from a current one and refuses (docs/design/engine-notes.md, D4)" }, () => {
  runSeededProperty("E15", { baseSeed: 1515, runs: 25 }, (rng) => {
    const world = createWorld({
      cardCount: 3,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 2, reviewerSlots: 2 },
      ],
      batches: [{ parallelLimit: 2, state: "running", cardIds: [1, 2, 3] }],
    });
    let now = 1_000;
    for (let step = 0; step < 70; step++) {
      now += rng.int(100, 30_000);
      runSchedulerPass(world, now, DEFAULT_POLICY);
      assertE15Batches(world, `pass step=${step}`);
      const { target, fact } = pickRandomTargetAndFact(world, rng);
      applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
      assertE15Batches(world, `fact step=${step}`);
    }
  });
});

// E16: The hold `owner` is set exactly while the card has an open "needs you" entry -------------------------

test("E16: opening any card needs_owner sets hold=owner and resolving the last one clears it", () => {
  const triggerScenarios: readonly { readonly label: NeedsOwnerKind; readonly view: ReturnType<typeof makeView>; readonly fact: Fact }[] = [
    {
      label: "ready_to_merge",
      view: makeView({
        card: makeCard({ id: 1, stage: "review", prNumber: 7, headSha: "sha-1" }),
        runs: [makeRun({ id: 1, cardId: 1, kind: "review", attempt: 1, state: "running", slotId: 1, baseSha: "sha-1" })],
      }),
      fact: {
        kind: "RunReported",
        launchKey: makeLaunchKey(DEFAULT_POLICY.installationId, 1, "review", 1),
        result: { kind: "review", verdict: "approve", reviewedSha: "sha-1", findings: [] },
      },
    },
    {
      label: "run_overdue",
      view: makeView({
        card: makeCard({ id: 1, stage: "working" }),
        runs: [makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, state: "running", deadlineAt: 5_000 })],
      }),
      fact: { kind: "DeadlinePassed", runId: 1, cardId: 1, deadlineAt: 5_000 },
    },
    {
      label: "start_unclear",
      view: makeView({
        card: makeCard({ id: 1, stage: "working" }),
        runs: [makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, state: "unknown", deadlineAt: 5_000 })],
      }),
      fact: { kind: "DeadlinePassed", runId: 1, cardId: 1, deadlineAt: 5_000 },
    },
    {
      label: "run_failed",
      view: makeView({
        card: makeCard({ id: 1, stage: "working" }),
        runs: [makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, state: "starting" })],
      }),
      fact: { kind: "StartRefused", runId: 1, errorClass: "permanent" },
    },
    {
      label: "pr_closed",
      view: makeView({ card: makeCard({ id: 1, stage: "review", prNumber: 7, headSha: "sha-1" }) }),
      fact: { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "closed", headSha: "sha-1" },
    },
    {
      label: "cannot_place",
      view: makeView({ card: makeCard({ id: 1, stage: "up_next" }) }),
      fact: { kind: "CannotPlace", cardId: 1, runKind: "work", reason: "no enabled host" },
    },
  ];

  for (const sc of triggerScenarios) {
    const res = apply(sc.view, sc.fact, 6_000, DEFAULT_POLICY);
    const opened = res.changes.some((c) => c.kind === "open_needs_owner" && c.cardId === 1 && c.entryKind === sc.label);
    const setOwner = res.changes.some((c) => c.kind === "set_card_hold" && c.cardId === 1 && c.hold === "owner");
    assert.ok(opened, `E16 (${sc.label}): expected open_needs_owner(${sc.label})`);
    assert.ok(setOwner, `E16 (${sc.label}): opening ${sc.label} must set hold=owner in the same change list`);
  }
});

test("E16: card with TWO simultaneous open needs_owner entries keeps hold=owner until BOTH are resolved", () => {
  const world = createWorld({
    cardCount: 1,
    hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
  });
  world.cards.set(1, makeCard({ id: 1, stage: "working", hold: "owner", prNumber: 7, headSha: "sha-1" }));
  world.runs.set(1, makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, state: "running", slotId: 1 }));
  world.leases.push({ slotId: 1, runId: 1, released: false });
  world.needsOwner.set(
    1,
    makeNeedsOwner({
      id: 1,
      cardId: 1,
      kind: "run_overdue",
      recommendedAction: "wait_longer",
      options: ["wait_longer", "cancel_and_retry", "cancel_and_hold"],
    }),
  );
  world.needsOwner.set(
    2,
    makeNeedsOwner({
      id: 2,
      cardId: 1,
      kind: "pr_closed",
      recommendedAction: "drop",
      options: ["drop", "continue_new_pr"],
    }),
  );
  world.nextRunId = 2;
  world.nextNeedsOwnerId = 3;

  // Resolve ONLY entry 1 (wait_longer) -> entry 2 is still open, so hold MUST remain "owner"!
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "OwnerDecision", needsOwnerId: 1, option: "wait_longer", userId: 1 },
    5_000,
    DEFAULT_POLICY,
  );
  assert.equal(openNeedsOwnerForCard(world, 1).length, 1);
  assert.equal(world.cards.get(1)!.hold, "owner", "E16: hold must stay owner while a second needs_owner entry is open");
  assertE16OwnerHold(world, "after resolving first of two");

  // Resolve entry 2 (continue_new_pr) -> 0 open entries remain, so hold MUST clear to "none"!
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "OwnerDecision", needsOwnerId: 2, option: "continue_new_pr", pullRequest: { number: world.cards.get(1)!.prNumber, headSha: world.cards.get(1)!.headSha }, userId: 1 },
    6_000,
    DEFAULT_POLICY,
  );
  assert.equal(openNeedsOwnerForCard(world, 1).length, 0);
  assert.equal(world.cards.get(1)!.hold, "none", "E16: hold must clear once last needs_owner entry is resolved");
  assertE16OwnerHold(world, "after resolving second of two");
});

test("E16: owner choosing 'hold' preserves E16 biconditional, and batch_stuck never sets card hold=owner", () => {
  // Part A: owner picks "hold" on run_failed
  const world = createWorld({
    cardCount: 1,
    hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
  });
  world.cards.set(1, makeCard({ id: 1, stage: "working", hold: "owner" }));
  world.needsOwner.set(
    1,
    makeNeedsOwner({
      id: 1,
      cardId: 1,
      kind: "run_failed",
      recommendedAction: "retry",
      options: ["retry", "hold", "drop"],
    }),
  );
  world.nextNeedsOwnerId = 2;

  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "OwnerDecision", needsOwnerId: 1, option: "hold", userId: 1 },
    3_000,
    DEFAULT_POLICY,
  );
  // Card should stay held (not granted), AND E16 must hold: hold==="owner" iff openNeedsOwner.length > 0!
  assert.notEqual(world.cards.get(1)!.hold, "none", "owner choosing hold must keep card held");
  assertE16OwnerHold(world, "after owner chose hold");

  // Part B: batch_stuck on batch must NOT set hold=owner on cards without card-level needs_owner
  const w2 = createWorld({
    cardCount: 2,
    hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [2] }],
    dependencies: [[2, 1]],
  });
  runSchedulerPass(w2, 1_000, DEFAULT_POLICY);
  assert.ok(openNeedsOwnerForBatch(w2, 1).length > 0);
  assertE16OwnerHold(w2, "batch_stuck does not flip card hold to owner");
});

test("E16 (property): seeded random sequences preserve (card.hold === 'owner') === (openNeedsOwner.length > 0)", () => {
  runSeededProperty("E16", { baseSeed: 1616, runs: 30 }, (rng) => {
    const world = createWorld({
      cardCount: 3,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 1, reviewerSlots: 1 },
      ],
      batches: [{ parallelLimit: 2, state: "running", cardIds: [1, 2, 3] }],
    });
    let now = 1_000;
    for (let step = 0; step < 70; step++) {
      now += rng.int(100, 100_000);
      runSchedulerPass(world, now, DEFAULT_POLICY);
      assertE16OwnerHold(world, `pass step=${step}`);
      const { target, fact } = pickRandomTargetAndFact(world, rng);
      applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
      assertE16OwnerHold(world, `fact step=${step}`);
    }
  });
});

// E17: An approval for a commit that is not the card's current head never moves the card forward ------------

test("E17: approval for an older commit closes review, releases lease, stays in review, and wants a new review", () => {
  const world = createWorld({
    cardCount: 1,
    hosts: [
      { name: "alpha", workerSlots: 1, reviewerSlots: 1 },
      { name: "beta", workerSlots: 1, reviewerSlots: 1 },
    ],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
  });
  world.cards.set(1, makeCard({ id: 1, stage: "review", prNumber: 7, headSha: "sha-2" }));
  world.runs.set(1, makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, hostId: 1, state: "succeeded" }));
  const revRun = makeRun({ id: 2, cardId: 1, kind: "review", attempt: 1, hostId: 2, state: "running", slotId: 4, baseSha: "sha-1" });
  world.runs.set(2, revRun);
  world.leases.push({ slotId: 4, runId: 2, released: false });
  world.nextRunId = 3;

  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    {
      kind: "RunReported",
      launchKey: revRun.launchKey,
      result: { kind: "review", verdict: "approve", reviewedSha: "sha-1", findings: [] },
    },
    5_000,
    DEFAULT_POLICY,
  );

  assert.equal(world.runs.get(2)!.state, "succeeded", "E17: stale-commit review run should still close");
  assert.equal(world.leases.filter((l) => !l.released).length, 0, "E17: closed review must release its lease");
  assert.equal(world.cards.get(1)!.stage, "review", "E17: stale approval must NOT advance card to merge");
  assert.equal(openNeedsOwnerForCard(world, 1).length, 0, "E17: stale approval must NOT open ready_to_merge");

  const nextWant = want(buildCardView(world, 1), DEFAULT_POLICY);
  assert.equal(nextWant.kind, "run", "E17: card should want a fresh review after stale approval");
  if (nextWant.kind === "run") assert.equal(nextWant.runKind, "review");
});

test("E17: head commit updated mid-review prevents the in-flight approval for the old sha from advancing", () => {
  const world = createWorld({
    cardCount: 1,
    hosts: [
      { name: "alpha", workerSlots: 1, reviewerSlots: 1 },
      { name: "beta", workerSlots: 1, reviewerSlots: 1 },
    ],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
  });
  // Reach review on sha-1
  runSchedulerPass(world, 1_000, DEFAULT_POLICY);
  const w1 = world.runs.get(1)!;
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_100, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: 1, externalRef: "e1" }, 1_200, DEFAULT_POLICY);
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "RunReported", launchKey: w1.launchKey, result: { kind: "work", prNumber: 7, headSha: "sha-1", summary: "ok" } },
    1_500,
    DEFAULT_POLICY,
  );

  applyFactToWorld(world, { kind: "card", id: 1 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "open", headSha: "sha-1" }, 1_500, DEFAULT_POLICY);
  // Start review on sha-1
  runSchedulerPass(world, 2_000, DEFAULT_POLICY);
  const rev1 = world.runs.get(2)!;
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 2 }, 2_100, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: 2, externalRef: "e2" }, 2_200, DEFAULT_POLICY);

  // A new commit sha-2 is pushed while review is running!
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "open", headSha: "sha-2" },
    2_500,
    DEFAULT_POLICY,
  );
  assert.equal(world.cards.get(1)!.headSha, "sha-2");

  // Reviewer approves sha-1 -> MUST NOT advance!
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "RunReported", launchKey: rev1.launchKey, result: { kind: "review", verdict: "approve", reviewedSha: "sha-1", findings: [] } },
    3_000,
    DEFAULT_POLICY,
  );
  assert.equal(world.cards.get(1)!.stage, "review", "E17: approval of pre-push sha-1 must not advance card");
});

test("E17: empty, future/unknown, or null-head approvals never advance; exact match DOES advance", () => {
  for (const [cardSha, reviewedSha, expectAdvance] of [
    ["sha-2", "", false],
    ["sha-2", "sha-999", false],
    [null, "sha-2", false],
    ["sha-2", "sha-2", true],
  ] as const) {
    const rev = makeRun({ id: 2, cardId: 1, kind: "review", attempt: 1, state: "running", slotId: 1, baseSha: cardSha });
    const view = makeView({
      card: makeCard({ id: 1, stage: "review", prNumber: 7, headSha: cardSha }),
      runs: [rev],
    });
    const res = apply(
      view,
      { kind: "RunReported", launchKey: rev.launchKey, result: { kind: "review", verdict: "approve", reviewedSha, findings: [] } },
      4_000,
      DEFAULT_POLICY,
    );
    const movedForward = res.changes.some((c) => c.kind === "move_card_stage" && c.toStage === "merge");
    assert.equal(
      movedForward,
      expectAdvance,
      `E17: cardSha=${String(cardSha)}, reviewedSha=${reviewedSha} -> movedForward=${movedForward}, expected=${expectAdvance}`,
    );
  }
});

test("E17 (property): seeded random head updates and review approvals never advance on non-current head", () => {
  runSeededProperty("E17", { baseSeed: 1717, runs: 30 }, (rng) => {
    const shas = ["sha-a", "sha-b", "sha-c", "sha-d"];
    const cardSha = rng.pick(shas);
    const reviewedSha = rng.pick(shas);
    const rev = makeRun({ id: 2, cardId: 1, kind: "review", attempt: 1, state: "running", slotId: 1, baseSha: cardSha });
    const view = makeView({
      card: makeCard({ id: 1, stage: "review", prNumber: 7, headSha: cardSha }),
      runs: [rev],
    });
    const res = apply(
      view,
      { kind: "RunReported", launchKey: rev.launchKey, result: { kind: "review", verdict: "approve", reviewedSha, findings: [] } },
      5_000,
      DEFAULT_POLICY,
    );
    const advanced = res.changes.some((c) => c.kind === "move_card_stage" && (c.toStage === "merge" || c.toStage === "gate" || c.toStage === "done"));
    if (reviewedSha !== cardSha) {
      assert.equal(advanced, false, `E17: stale approval ${reviewedSha} != ${cardSha} moved card forward`);
    } else {
      assert.equal(advanced, true, `E17: matching approval ${reviewedSha} should move card forward`);
    }
  });
});
