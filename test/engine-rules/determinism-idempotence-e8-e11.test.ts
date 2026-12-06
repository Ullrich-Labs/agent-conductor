// Independent rule tests for E8 through E11 (determinism under shuffling, idempotence & closed-run
// immunity, merged/closed & StartConfirmed-after-StartUnclear convergence, and unknown-run deadline safety).

import assert from "node:assert/strict";
import test from "node:test";
import { apply, assign, due, want } from "../support/engine-contract.ts";
import { CLOSED_RUN_STATES } from "../../src/db/index.ts";
import {
  DEFAULT_POLICY,
  makeBatch,
  makeCard,
  makeLaunchKey,
  makeNeedsOwner,
  makeRun,
  makeRunWant,
  makeSlot,
  makeView,
  type DueRun,
  type Fact,
  type GrantedFact,
  type SlotSnapshot,
} from "./support/contract.ts";
import { createRng, runSeededProperty } from "./support/prng.ts";
import {
  applyFactToWorld,
  buildBatchSnapshots,
  buildCardView,
  buildDueRuns,
  buildSlotSnapshots,
  cloneWorld,
  createWorld,
  openRunsForCard,
  pickRandomTargetAndFact,
  runSchedulerPass,
  shuffleCardView,
} from "./support/world.ts";

// E8: The same input gives the same output, also when the input lists are shuffled --------------------------

test("E8: assign returns identical output regardless of wants, slots, and batches ordering (including ties)", () => {
  const wants = [
    makeRunWant({ cardId: 1, runKind: "work", batchId: 1, position: 1, orderKey: 10 }),
    makeRunWant({ cardId: 2, runKind: "work", batchId: 1, position: 1, orderKey: 10 }),
    makeRunWant({ cardId: 3, runKind: "fix", batchId: 1, position: 2, orderKey: 20 }),
    makeRunWant({ cardId: 4, runKind: "review", batchId: 2, position: 0, orderKey: 5, excludedHostId: 1 }),
    makeRunWant({ cardId: 5, runKind: "review", batchId: 2, position: 1, orderKey: 5, excludedHostId: 2 }),
  ];
  const slots: SlotSnapshot[] = [
    makeSlot({ slotId: 1, hostId: 1, hostName: "alpha", role: "worker", slotNo: 1 }),
    makeSlot({ slotId: 2, hostId: 2, hostName: "beta", role: "worker", slotNo: 1 }),
    makeSlot({ slotId: 3, hostId: 1, hostName: "alpha", role: "reviewer", slotNo: 1 }),
    makeSlot({ slotId: 4, hostId: 2, hostName: "beta", role: "reviewer", slotNo: 1 }),
  ];
  const batches = [
    makeBatch({ id: 1, state: "running", parallelLimit: 2, unfinishedCardCount: 3 }),
    makeBatch({ id: 2, state: "running", parallelLimit: 2, unfinishedCardCount: 2 }),
  ];

  const baseline = assign(wants, slots, batches, DEFAULT_POLICY);
  const reversed = assign([...wants].reverse(), [...slots].reverse(), [...batches].reverse(), DEFAULT_POLICY);
  assert.deepEqual(reversed, baseline, "E8: reversing assign inputs must produce identical output");

  const rng = createRng(8080);
  for (let i = 0; i < 20; i++) {
    const shuffled = assign(rng.shuffle(wants), rng.shuffle(slots), rng.shuffle(batches), DEFAULT_POLICY);
    assert.deepEqual(shuffled, baseline, `E8: shuffle #${i} produced a different assign output`);
  }
});

test("E8: apply and want return identical output when CardView lists are shuffled", () => {
  const view = makeView({
    card: makeCard({ id: 1, stage: "review", prNumber: 9, headSha: "sha-2" }),
    runs: [
      makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, hostId: 1, state: "succeeded" }),
      makeRun({ id: 2, cardId: 1, kind: "review", attempt: 1, hostId: 2, state: "succeeded" }),
      makeRun({ id: 3, cardId: 1, kind: "fix", attempt: 1, hostId: 2, state: "succeeded" }),
      makeRun({ id: 4, cardId: 1, kind: "review", attempt: 2, hostId: 1, state: "running", slotId: 3 }),
    ],
    findings: [
      { id: 1, runId: 2, severity: "major", title: "f1", location: "a.ts:1", fixedByRunId: 3 },
      { id: 2, runId: 2, severity: "minor", title: "f2", location: "b.ts:2", fixedByRunId: null },
    ],
    openNeedsOwner: [
      makeNeedsOwner({ id: 1, cardId: 1, kind: "run_overdue", options: ["wait_longer", "cancel_and_retry", "cancel_and_hold"] }),
    ],
    dependencies: [
      { dependsOnCardId: 2, stage: "done" },
      { dependsOnCardId: 3, stage: "done" },
    ],
    membership: { batchCardId: 1, batchId: 1, cardId: 1, position: 0, state: "active", hasOpenRun: true },
    batch: {
      id: 1,
      projectId: 1,
      state: "running",
      parallelLimit: 2,
      members: [
        { batchCardId: 1, batchId: 1, cardId: 1, position: 0, state: "active", hasOpenRun: true },
        { batchCardId: 2, batchId: 1, cardId: 4, position: 1, state: "queued", hasOpenRun: false },
      ],
      openNeedsOwner: [],
    },
  });

  const fact: Fact = {
    kind: "RunReported",
    launchKey: makeLaunchKey(DEFAULT_POLICY.installationId, 1, "review", 2),
    result: { kind: "review", verdict: "approve", reviewedSha: "sha-2", findings: [] },
  };
  const baseApply = apply(view, fact, 5_000, DEFAULT_POLICY);
  const baseWant = want(view, DEFAULT_POLICY);

  const rng = createRng(8081);
  for (let i = 0; i < 15; i++) {
    const sv = shuffleCardView(view, rng);
    assert.deepEqual(apply(sv, fact, 5_000, DEFAULT_POLICY), baseApply, `E8: shuffled apply #${i} differed`);
    assert.deepEqual(want(sv, DEFAULT_POLICY), baseWant, `E8: shuffled want #${i} differed`);
  }
});

test("E8: due is order-independent (including tied deadlines) and none of the four functions mutate inputs", () => {
  const openRuns: DueRun[] = [
    { runId: 5, cardId: 2, state: "running", deadlineAt: 1_000 },
    { runId: 2, cardId: 1, state: "unknown", deadlineAt: 1_000 },
    { runId: 8, cardId: 3, state: "reserved", deadlineAt: 500 },
    { runId: 9, cardId: 4, state: "starting", deadlineAt: 2_000 },
  ];
  const snapshotBefore = structuredClone(openRuns);
  const baseDue = due(openRuns, 1_000);
  assert.deepEqual(openRuns, snapshotBefore, "E8: due() must not mutate its input array");
  assert.equal(baseDue.length, 3, "runs with deadline <= 1000 should be due");

  const rng = createRng(8082);
  for (let i = 0; i < 15; i++) {
    const shuffled = rng.shuffle(openRuns);
    assert.deepEqual(due(shuffled, 1_000), baseDue, `E8: shuffled due #${i} differed`);
  }

  // Immutability check on want, apply, assign
  const view = makeView({ card: makeCard({ id: 1, stage: "up_next" }) });
  const viewSnap = structuredClone(view);
  const w = want(view, DEFAULT_POLICY);
  assert.deepEqual(view, viewSnap, "E8: want() must not mutate view");

  const slots = [makeSlot({ slotId: 1 })];
  const batches = [makeBatch({ id: 1 })];
  const slotsSnap = structuredClone(slots);
  const batchesSnap = structuredClone(batches);
  const assigned = assign([w], slots, batches, DEFAULT_POLICY);
  assert.deepEqual(slots, slotsSnap, "E8: assign() must not mutate slots");
  assert.deepEqual(batches, batchesSnap, "E8: assign() must not mutate batches");

  if (assigned.grants[0] !== undefined) {
    apply(view, assigned.grants[0], 1_000, DEFAULT_POLICY);
    assert.deepEqual(view, viewSnap, "E8: apply() must not mutate view");
  }
});

test("E8 (property): seeded random states and shuffles produce deeply identical outputs for all four functions", () => {
  runSeededProperty("E8", { baseSeed: 808, runs: 25 }, (rng) => {
    const world = createWorld({
      cardCount: 3,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 2, reviewerSlots: 2 },
      ],
      batches: [{ parallelLimit: 2, state: "running", cardIds: [1, 2, 3] }],
    });
    let now = 1_000;
    for (let step = 0; step < 30; step++) {
      now += rng.int(50, 20_000);
      const dueRuns = buildDueRuns(world);
      assert.deepEqual(due(rng.shuffle(dueRuns), now), due(dueRuns, now), `E8 due shuffle step=${step}`);

      const wants = [1, 2, 3].map((id) => {
        const v = buildCardView(world, id);
        const w1 = want(v, DEFAULT_POLICY);
        const w2 = want(shuffleCardView(v, rng), DEFAULT_POLICY);
        assert.deepEqual(w2, w1, `E8 want shuffle step=${step} card=${id}`);
        return w1;
      });
      const slots = buildSlotSnapshots(world);
      const batches = buildBatchSnapshots(world);
      assert.deepEqual(
        assign(rng.shuffle(wants), rng.shuffle(slots), rng.shuffle(batches), DEFAULT_POLICY),
        assign(wants, slots, batches, DEFAULT_POLICY),
        `E8 assign shuffle step=${step}`,
      );

      runSchedulerPass(world, now, DEFAULT_POLICY);
      const { target, fact } = pickRandomTargetAndFact(world, rng);
      if (target.kind === "card") {
        const v = buildCardView(world, target.id);
        const r1 = apply(v, fact, now, DEFAULT_POLICY);
        const r2 = apply(shuffleCardView(v, rng), fact, now, DEFAULT_POLICY);
        assert.deepEqual(r2, r1, `E8 apply shuffle step=${step} fact=${fact.kind}`);
      }
      applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
    }
  });
});

// E9: Applying a fact twice equals applying it once. A fact about a closed run changes nothing --------------

test("E9: applying every Section 3 fact type twice sequentially makes the second call a no-op", () => {
  // Walk a realistic lifecycle, replaying every single fact immediately after applying it.
  const world = createWorld({
    cardCount: 2,
    hosts: [
      { name: "alpha", workerSlots: 1, reviewerSlots: 1 },
      { name: "beta", workerSlots: 1, reviewerSlots: 1 },
    ],
    batches: [{ parallelLimit: 2, state: "running", cardIds: [1, 2] }],
  });

  const applyAndReplay = (
    target: { readonly kind: "card" | "batch" | "host"; readonly id: number },
    fact: Fact,
    t: number,
  ): void => {
    applyFactToWorld(world, target, fact, t, DEFAULT_POLICY);
    const second = applyFactToWorld(world, target, fact, t + 100, DEFAULT_POLICY);
    assert.equal(second.changes.length, 0, `E9: replaying ${fact.kind} produced changes: ${JSON.stringify(second.changes)}`);
  };

  // Granted replay
  const g1: GrantedFact = {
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
  };
  applyAndReplay({ kind: "card", id: 1 }, g1, 1_000);
  // StartSending replay
  applyAndReplay({ kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_500);
  // StartUnclear replay
  applyAndReplay({ kind: "card", id: 1 }, { kind: "StartUnclear", runId: 1 }, 2_000);
  // DeadlinePassed replay (for the unknown deadline)
  const unkDeadline = world.runs.get(1)!.deadlineAt!;
  applyAndReplay({ kind: "card", id: 1 }, { kind: "DeadlinePassed", runId: 1, cardId: 1, deadlineAt: unkDeadline }, unkDeadline + 1);
  // StartConfirmed replay
  applyAndReplay({ kind: "card", id: 1 }, { kind: "StartConfirmed", runId: 1, externalRef: "ext-1" }, unkDeadline + 500);
  // RunObserved(idle) with same observationId MUST NOT double-nudge on replay!
  applyAndReplay(
    { kind: "card", id: 1 },
    { kind: "RunObserved", runId: 1, status: "idle", observationId: "obs-idle-1" },
    unkDeadline + 600,
  );
  assert.equal(world.runs.get(1)!.nudges, 1, "E9: replayed idle observation must not increment nudges twice");
  // RunReported(work) replay
  applyAndReplay(
    { kind: "card", id: 1 },
    {
      kind: "RunReported",
      launchKey: g1.launchKey,
      result: { kind: "work", prNumber: 7, headSha: "sha-1", summary: "done" },
    },
    unkDeadline + 1_000,
  );
  // PullRequestObserved(open) replay
  applyAndReplay(
    { kind: "card", id: 1 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "open", headSha: "sha-2", containsSha: "sha-1" },
    unkDeadline + 1_500,
  );
  // BatchCommand(pause) & resume replay
  applyAndReplay({ kind: "batch", id: 1 }, { kind: "BatchCommand", batchId: 1, action: "pause" }, unkDeadline + 2_000);
  applyAndReplay({ kind: "batch", id: 1 }, { kind: "BatchCommand", batchId: 1, action: "resume" }, unkDeadline + 2_500);
  // HostChanged replay
  applyAndReplay({ kind: "host", id: 2 }, { kind: "HostChanged", hostId: 2, enabled: false }, unkDeadline + 3_000);
  // CannotPlace replay
  applyAndReplay(
    { kind: "card", id: 1 },
    { kind: "CannotPlace", cardId: 1, runKind: "review", reason: "no reviewer host" },
    unkDeadline + 3_500,
  );
  // OwnerDecision replay
  const openEntry = [...world.needsOwner.values()].find((e) => e.cardId === 1 && e.resolvedAt === null);
  assert.ok(openEntry !== undefined, "expected open needs_owner entry after CannotPlace");
  applyAndReplay(
    { kind: "card", id: 1 },
    { kind: "OwnerDecision", needsOwnerId: openEntry.id, option: openEntry.options[0]!, userId: 1 },
    unkDeadline + 4_000,
  );
  // PullRequestObserved(merged) replay
  applyAndReplay(
    { kind: "card", id: 1 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "merged", headSha: "sha-2" },
    unkDeadline + 4_500,
  );
  // TaskChanged(closed) replay on card 2
  applyAndReplay({ kind: "card", id: 2 }, { kind: "TaskChanged", cardId: 2, closed: true }, unkDeadline + 5_000);
});

test("E9: every run-targeted fact about a closed run (succeeded, failed, cancelled) changes nothing", () => {
  for (const closedState of CLOSED_RUN_STATES) {
    const lk = makeLaunchKey(DEFAULT_POLICY.installationId, 1, "work", 1);
    const closedRun = makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, state: closedState, launchKey: lk });
    const view = makeView({
      card: makeCard({ id: 1, stage: "working", prNumber: 5, headSha: "sha-1" }),
      runs: [closedRun],
    });
    const runFacts: Fact[] = [
      { kind: "StartSending", runId: 1 },
      { kind: "StartConfirmed", runId: 1, externalRef: "ext-late" },
      { kind: "StartRefused", runId: 1, errorClass: "transient" },
      { kind: "StartRefused", runId: 1, errorClass: "permanent" },
      { kind: "StartUnclear", runId: 1 },
      { kind: "LookupFound", runId: 1, externalRef: "ext-late", status: "active" },
      { kind: "LookupNotFound", runId: 1 },
      {
        kind: "RunReported",
        launchKey: lk,
        result: { kind: "work", prNumber: 5, headSha: "sha-late", summary: "late" },
      },
      { kind: "RunObserved", runId: 1, status: "active", observationId: "obs-1" },
      { kind: "RunObserved", runId: 1, status: "idle", observationId: "obs-2" },
      { kind: "RunObserved", runId: 1, status: "errored", observationId: "obs-3" },
      { kind: "RunObserved", runId: 1, status: "gone", observationId: "obs-4" },
      { kind: "CancelConfirmed", runId: 1 },
      { kind: "DeadlinePassed", runId: 1, cardId: 1, deadlineAt: 10_000 },
    ];
    for (const fact of runFacts) {
      const res = apply(view, fact, 20_000, DEFAULT_POLICY);
      assert.equal(
        res.changes.length,
        0,
        `E9: ${fact.kind} on ${closedState} run must change nothing, got ${JSON.stringify(res.changes)}`,
      );
    }
  }
});

test("E9: late fact for an earlier closed run changes nothing while a newer run is open on the same card", () => {
  const lk1 = makeLaunchKey(DEFAULT_POLICY.installationId, 1, "work", 1);
  const lk2 = makeLaunchKey(DEFAULT_POLICY.installationId, 1, "work", 2);
  const view = makeView({
    card: makeCard({ id: 1, stage: "working" }),
    runs: [
      makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, state: "failed", launchKey: lk1 }),
      makeRun({ id: 2, cardId: 1, kind: "work", attempt: 2, state: "running", launchKey: lk2, slotId: 1 }),
    ],
  });

  const lateFactsForRun1: Fact[] = [
    { kind: "StartConfirmed", runId: 1, externalRef: "ext-1" },
    { kind: "RunReported", launchKey: lk1, result: { kind: "work", prNumber: 1, headSha: "sha-old", summary: "late" } },
    { kind: "RunObserved", runId: 1, status: "errored", observationId: "obs-late" },
    { kind: "CancelConfirmed", runId: 1 },
    { kind: "DeadlinePassed", runId: 1, cardId: 1, deadlineAt: 10_000 },
  ];
  for (const fact of lateFactsForRun1) {
    const res = apply(view, fact, 15_000, DEFAULT_POLICY);
    assert.equal(res.changes.length, 0, `E9: late ${fact.kind} for closed run 1 must not touch open run 2`);
  }
});

test("E9 (property): seeded random sequences verify replay idempotence and closed-run immunity at every step", () => {
  runSeededProperty("E9", { baseSeed: 909, runs: 25 }, (rng) => {
    const world = createWorld({
      cardCount: 3,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 2, reviewerSlots: 2 },
      ],
      batches: [{ parallelLimit: 2, state: "running", cardIds: [1, 2, 3] }],
    });
    let now = 1_000;
    for (let step = 0; step < 50; step++) {
      now += rng.int(100, 30_000);
      runSchedulerPass(world, now, DEFAULT_POLICY);
      const { target, fact } = pickRandomTargetAndFact(world, rng, { allowLateClosedRunFacts: true });
      const before = cloneWorld(world);
      const first = applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
      void first;
      // Look again on a cancellation is intentionally repeatable while the same entry stays open.
      if (fact.kind === "OwnerDecision" && fact.option === "look_again" &&
          before.needsOwner.get(fact.needsOwnerId)?.kind === "cancel_unclear") continue;
      // Immediate replay with the same AND with a different `now` must change nothing.
      const replaySameNow = applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
      assert.equal(
        replaySameNow.changes.length,
        0,
        `E9 step=${step}: replaying ${JSON.stringify(fact)} at same now produced ${JSON.stringify(replaySameNow.changes)}`,
      );
      const replayLaterNow = applyFactToWorld(world, target, fact, now + 5_000, DEFAULT_POLICY);
      assert.equal(
        replayLaterNow.changes.length,
        0,
        `E9 step=${step}: replaying ${fact.kind} at later now was not a no-op`,
      );
      // If the fact targeted an already-closed run before step, first call itself must have changed nothing.
      if ("runId" in fact) {
        const preRun = before.runs.get(fact.runId);
        if (preRun !== undefined && (preRun.state === "succeeded" || preRun.state === "failed" || preRun.state === "cancelled")) {
          assert.equal(first.changes.length, 0, `E9 step=${step}: ${fact.kind} on closed run ${preRun.id} changed state`);
        }
      }
    }
  });
});

// E10: merged and "task closed" end in done in either order; StartConfirmed after StartUnclear -> running ---

test("E10: PullRequestObserved(merged) and TaskChanged(closed) end in done in either order across stages", () => {
  for (const stage of ["working", "review", "fix", "merge"] as const) {
    // Order A: merged then task closed
    const worldA = createWorld({
      cardCount: 1,
      hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
      batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
    });
    worldA.cards.set(1, makeCard({ id: 1, stage, prNumber: 42, headSha: "sha-42" }));
    if (stage === "merge") {
      worldA.needsOwner.set(
        1,
        makeNeedsOwner({
          id: 1,
          cardId: 1,
          kind: "ready_to_merge",
          recommendedAction: "merge_on_github",
          options: ["merge_on_github", "send_back"],
        }),
      );
      worldA.cards.set(1, makeCard({ id: 1, stage: "merge", hold: "owner", prNumber: 42, headSha: "sha-42" }));
    }

    const worldB = cloneWorld(worldA);

    const mergedFact: Fact = { kind: "PullRequestObserved", cardId: 1, prNumber: 42, state: "merged", headSha: "sha-42" };
    const closedFact: Fact = { kind: "TaskChanged", cardId: 1, closed: true };

    applyFactToWorld(worldA, { kind: "card", id: 1 }, mergedFact, 2_000, DEFAULT_POLICY);
    applyFactToWorld(worldA, { kind: "card", id: 1 }, closedFact, 2_100, DEFAULT_POLICY);
    assert.equal(worldA.cards.get(1)!.stage, "done", `E10 (${stage}): merged->closed must end in done`);

    applyFactToWorld(worldB, { kind: "card", id: 1 }, closedFact, 2_000, DEFAULT_POLICY);
    assert.notEqual(
      worldB.cards.get(1)!.stage,
      "dropped",
      `E10 (${stage}): task closed when card has a PR must not drop the card`,
    );
    applyFactToWorld(worldB, { kind: "card", id: 1 }, mergedFact, 2_100, DEFAULT_POLICY);
    assert.equal(worldB.cards.get(1)!.stage, "done", `E10 (${stage}): closed->merged must end in done`);
  }
});

test("E10: merged and task closed with an open run still end in done in either order and request cancel", () => {
  for (const order of ["merged_first", "closed_first"] as const) {
    const world = createWorld({
      cardCount: 1,
      hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
      batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
    });
    runSchedulerPass(world, 1_000, DEFAULT_POLICY);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_100, DEFAULT_POLICY);
    applyFactToWorld(
      world,
      { kind: "card", id: 1 },
      { kind: "StartConfirmed", runId: 1, externalRef: "ext-1" },
      1_200,
      DEFAULT_POLICY,
    );
    applyFactToWorld(
      world,
      { kind: "card", id: 1 },
      { kind: "PullRequestObserved", cardId: 1, prNumber: 55, state: "open", headSha: "sha-55" },
      1_300,
      DEFAULT_POLICY,
    );

    const fMerged: Fact = { kind: "PullRequestObserved", cardId: 1, prNumber: 55, state: "merged", headSha: "sha-55" };
    const fClosed: Fact = { kind: "TaskChanged", cardId: 1, closed: true };
    const seq = order === "merged_first" ? [fMerged, fClosed] : [fClosed, fMerged];
    applyFactToWorld(world, { kind: "card", id: 1 }, seq[0]!, 2_000, DEFAULT_POLICY);
    applyFactToWorld(world, { kind: "card", id: 1 }, seq[1]!, 2_100, DEFAULT_POLICY);

    assert.equal(world.cards.get(1)!.stage, "done", `E10 (${order}): must end in done`);
    assert.ok(world.runs.get(1)!.cancelRequestedAt !== null, `E10 (${order}): open run should get cancel request`);
  }
});

test("E10: StartConfirmed after StartUnclear (even after unknown deadline) ends in running with no second run", () => {
  for (const expireBeforeConfirm of [false, true]) {
    const world = createWorld({
      cardCount: 1,
      hosts: [{ name: "alpha", workerSlots: 2, reviewerSlots: 1 }],
      batches: [{ parallelLimit: 2, state: "running", cardIds: [1] }],
    });
    runSchedulerPass(world, 1_000, DEFAULT_POLICY);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_500, DEFAULT_POLICY);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartUnclear", runId: 1 }, 2_000, DEFAULT_POLICY);
    assert.equal(world.runs.get(1)!.state, "unknown");

    let t = 2_500;
    if (expireBeforeConfirm) {
      t = world.runs.get(1)!.deadlineAt! + 100;
      runSchedulerPass(world, t, DEFAULT_POLICY);
      assert.equal(world.runs.get(1)!.state, "unknown");
    }

    applyFactToWorld(
      world,
      { kind: "card", id: 1 },
      { kind: "StartConfirmed", runId: 1, externalRef: "ext-recovered" },
      t + 500,
      DEFAULT_POLICY,
    );
    assert.equal(world.runs.size, 1, "E10: no second run may be created");
    assert.equal(world.runs.get(1)!.state, "running", "E10: run must transition from unknown to running");
    assert.equal(world.runs.get(1)!.externalRef, "ext-recovered");
    assert.equal(world.leases.filter((l) => !l.released).length, 1, "E10: single lease preserved");
  }
});

test("E10 (property): seeded random merged/closed orderings and StartUnclear->StartConfirmed sequences converge", () => {
  runSeededProperty("E10", { baseSeed: 1010, runs: 30 }, (rng) => {
    // Part A: merged + task closed in either order
    const world = createWorld({
      cardCount: 1,
      hosts: [{ name: "alpha", workerSlots: 2, reviewerSlots: 2 }],
      batches: [{ parallelLimit: 2, state: "running", cardIds: [1] }],
    });
    const stage = rng.pick(["working", "review", "fix", "merge"] as const);
    world.cards.set(1, makeCard({ id: 1, stage, prNumber: 77, headSha: "sha-77" }));
    if (rng.bool(0.5)) {
      const r = makeRun({ id: 1, cardId: 1, kind: "work", state: "running", slotId: 1 });
      world.runs.set(1, r);
      world.leases.push({ slotId: 1, runId: 1, released: false });
      world.nextRunId = 2;
    }
    const facts: Fact[] = rng.shuffle([
      { kind: "PullRequestObserved", cardId: 1, prNumber: 77, state: "merged", headSha: "sha-77" },
      { kind: "TaskChanged", cardId: 1, closed: true },
    ]);
    let t = 5_000;
    for (const f of facts) {
      applyFactToWorld(world, { kind: "card", id: 1 }, f, t, DEFAULT_POLICY);
      t += rng.int(1, 10_000);
    }
    assert.equal(world.cards.get(1)!.stage, "done", "E10 property: must reach done in either order");

    // Part B: StartUnclear + k timeouts + StartConfirmed
    const w2 = createWorld({
      cardCount: 1,
      hosts: [{ name: "alpha", workerSlots: 2, reviewerSlots: 1 }],
      batches: [{ parallelLimit: 2, state: "running", cardIds: [1] }],
    });
    runSchedulerPass(w2, 1_000, DEFAULT_POLICY);
    applyFactToWorld(w2, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_100, DEFAULT_POLICY);
    applyFactToWorld(w2, { kind: "card", id: 1 }, { kind: "StartUnclear", runId: 1 }, 1_200, DEFAULT_POLICY);
    const timeouts = rng.int(0, 5);
    let now = 2_000;
    for (let i = 0; i < timeouts; i++) {
      const d = w2.runs.get(1)!.deadlineAt!;
      now = d + rng.int(0, 10_000);
      runSchedulerPass(w2, now, DEFAULT_POLICY);
    }
    applyFactToWorld(
      w2,
      { kind: "card", id: 1 },
      { kind: "StartConfirmed", runId: 1, externalRef: "ext-ok" },
      now + 100,
      DEFAULT_POLICY,
    );
    assert.equal(w2.runs.get(1)!.state, "running");
    assert.equal(w2.runs.size, 1);
  });
});

// E11: No sequence of DeadlinePassed facts closes an unknown run or leads to a second run for its card ------

test("E11: repeated DeadlinePassed facts never close an unknown run or permit a second run", () => {
  const world = createWorld({
    cardCount: 1,
    hosts: [{ name: "alpha", workerSlots: 2, reviewerSlots: 2 }],
    batches: [{ parallelLimit: 2, state: "running", cardIds: [1] }],
  });
  runSchedulerPass(world, 1_000, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_500, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartUnclear", runId: 1 }, 2_000, DEFAULT_POLICY);
  assert.equal(world.runs.get(1)!.state, "unknown");

  let now = 2_000;
  for (let i = 0; i < 12; i++) {
    const currentDeadline = world.runs.get(1)!.deadlineAt;
    assert.ok(currentDeadline !== null, `E11: unknown run lost its deadline at iteration ${i}`);
    now = Math.max(now + 1, currentDeadline + 1_000);

    // Fire due() + apply + assign pass
    const pass = runSchedulerPass(world, now, DEFAULT_POLICY);
    assert.equal(world.runs.get(1)!.state, "unknown", `E11: unknown run closed on timeout iteration ${i}`);
    assert.equal(world.runs.size, 1, `E11: second run created on timeout iteration ${i}`);
    assert.equal(pass.assignResult.grants.length, 0, `E11: grant issued while unknown run open at iteration ${i}`);
    assert.equal(world.leases.filter((l) => !l.released).length, 1, "E11: lease must remain held");

    // Also throw a stale DeadlinePassed directly at apply
    applyFactToWorld(
      world,
      { kind: "card", id: 1 },
      { kind: "DeadlinePassed", runId: 1, cardId: 1, deadlineAt: currentDeadline - 500 },
      now + 10,
      DEFAULT_POLICY,
    );
    assert.equal(world.runs.get(1)!.state, "unknown");
    assert.equal(world.runs.size, 1);
  }
});

test("E11: DeadlinePassed on an unknown run with cancel requested still never closes the run", () => {
  const world = createWorld({
    cardCount: 1,
    hosts: [{ name: "alpha", workerSlots: 2, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 2, state: "running", cardIds: [1] }],
  });
  runSchedulerPass(world, 1_000, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_100, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartUnclear", runId: 1 }, 1_200, DEFAULT_POLICY);
  // Stop batch or merge PR so cancel is requested on the unknown run
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 12, state: "merged", headSha: "sha-12" },
    1_500,
    DEFAULT_POLICY,
  );
  for (let i = 0; i < 5; i++) {
    const d = world.runs.get(1)!.deadlineAt!;
    applyFactToWorld(
      world,
      { kind: "card", id: 1 },
      { kind: "DeadlinePassed", runId: 1, cardId: 1, deadlineAt: d },
      d + 1_000 * (i + 1),
      DEFAULT_POLICY,
    );
    assert.equal(world.runs.get(1)!.state, "unknown", `E11: cancelling unknown run closed on DeadlinePassed #${i}`);
    assert.equal(world.runs.size, 1);
    assert.equal(openRunsForCard(world, 1).length, 1);
  }
});

test("E11 (property): seeded random sequences of DeadlinePassed and passes never close unknown or spawn a 2nd run", () => {
  runSeededProperty("E11", { baseSeed: 1111, runs: 30 }, (rng) => {
    const world = createWorld({
      cardCount: 1,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 2, reviewerSlots: 2 },
      ],
      batches: [{ parallelLimit: 2, state: "running", cardIds: [1] }],
    });
    runSchedulerPass(world, 1_000, DEFAULT_POLICY);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_100, DEFAULT_POLICY);
    applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartUnclear", runId: 1 }, 1_200, DEFAULT_POLICY);

    const steps = rng.int(5, 25);
    for (let i = 0; i < steps; i++) {
      const run = world.runs.get(1)!;
      assert.equal(run.state, "unknown", `E11 step=${i}: unknown run was closed`);
      assert.ok(run.deadlineAt !== null, `E11 step=${i}: unknown run has null deadline`);
      const now = rng.bool(0.7) ? run.deadlineAt + rng.int(0, 100_000) : rng.int(0, run.deadlineAt);
      if (rng.bool(0.5)) {
        runSchedulerPass(world, now, DEFAULT_POLICY);
      } else {
        const chosenDeadline = rng.pick([run.deadlineAt, run.deadlineAt - 1, run.deadlineAt + 1, 0]);
        applyFactToWorld(
          world,
          { kind: "card", id: 1 },
          { kind: "DeadlinePassed", runId: 1, cardId: 1, deadlineAt: chosenDeadline },
          now,
          DEFAULT_POLICY,
        );
      }
      assert.equal(world.runs.get(1)!.state, "unknown", `E11 step=${i}: unknown run closed`);
      assert.equal(world.runs.size, 1, `E11 step=${i}: second run created`);
      assert.equal(world.leases.filter((l) => !l.released).length, 1, `E11 step=${i}: lease count changed`);
    }
  });
});
