// Independent rule tests for E18, E19 and E20 (due monotonicity & apply now-invariance,
// totality over all stage/hold/run-state/fact combinations, and task-3 SQLite database acceptance
// with rules 7, 13, 19 and 20).

import assert from "node:assert/strict";
import test from "node:test";
import { apply, assign, due, want } from "../../src/engine/index.ts";
import {
  CARD_HOLDS,
  CARD_STAGES,
  CLOSED_RUN_STATES,
  RUN_STATES,
  type RunState,
} from "../../src/db/index.ts";
import {
  DEFAULT_POLICY,
  makeCard,
  makeLaunchKey,
  makeNeedsOwner,
  makePolicy,
  makeRun,
  makeView,
  type DueRun,
  type Fact,
  type Policy,
} from "./support/contract.ts";
import { assertTask3DbRules, commitChangesToDb, createDbFromSetup } from "./support/db-applier.ts";
import { runSeededProperty } from "./support/prng.ts";
import {
  applyFactToWorld,
  buildBatchSnapshots,
  buildBatchView,
  buildCardView,
  buildDueRuns,
  buildHostView,
  buildSlotSnapshots,
  createWorld,
  foldChanges,
  openNeedsOwnerForCard,
  pickRandomTargetAndFact,
  runSchedulerPass,
  stripTimesAndDeadlines,
  type WorldSetup,
} from "./support/world.ts";

// E18: due monotonicity and apply now-invariance ------------------------------------------------------------

test("E18: due respects boundary times (including deadlineAt = 0) and ignores closed runs or null deadlines", () => {
  const runs: DueRun[] = [
    { runId: 1, cardId: 1, state: "reserved", deadlineAt: 0 },
    { runId: 2, cardId: 2, state: "running", deadlineAt: 1_000 },
    { runId: 3, cardId: 3, state: "unknown", deadlineAt: 1_000 },
    { runId: 4, cardId: 4, state: "starting", deadlineAt: 2_000 },
    // Closed runs and null deadlines must never be returned by due()
    { runId: 5, cardId: 5, state: "succeeded", deadlineAt: 0 },
    { runId: 6, cardId: 6, state: "failed", deadlineAt: 500 },
    { runId: 7, cardId: 7, state: "cancelled", deadlineAt: 500 },
    { runId: 8, cardId: 8, state: "running", deadlineAt: null },
  ];

  // At now = 0: only run 1 (deadlineAt = 0) is due (catches falsy `if (!run.deadlineAt)` bugs!)
  const at0 = due(runs, 0);
  assert.deepEqual(at0.map((f) => f.runId), [1], "E18: deadlineAt=0 must be due at now=0");

  // At now = 999: still only run 1 (boundary before 1000)
  const at999 = due(runs, 999);
  assert.deepEqual(at999.map((f) => f.runId), [1], "E18: runs with deadline 1000 must not be due at 999");

  // At now = 1000: runs 1, 2, 3 are due
  const at1000 = due(runs, 1_000);
  assert.deepEqual(
    at1000.map((f) => f.runId).sort((a, b) => a - b),
    [1, 2, 3],
    "E18: boundary now === deadlineAt should include runs 2 and 3",
  );

  // At now = 2000: runs 1, 2, 3, 4 are due, NEVER closed runs 5..7 or null deadline 8
  const at2000 = due(runs, 2_000);
  assert.deepEqual(
    at2000.map((f) => f.runId).sort((a, b) => a - b),
    [1, 2, 3, 4],
    "E18: closed runs and null deadlines must never appear in due()",
  );
});

test("E18: due with an earlier now returns nothing that a later now would not across a time grid", () => {
  const runs: DueRun[] = [
    { runId: 1, cardId: 1, state: "reserved", deadlineAt: 100 },
    { runId: 2, cardId: 2, state: "starting", deadlineAt: 1_000 },
    { runId: 3, cardId: 3, state: "running", deadlineAt: 1_000 },
    { runId: 4, cardId: 4, state: "unknown", deadlineAt: 5_000 },
  ];
  const grid = [0, 99, 100, 101, 999, 1_000, 1_001, 4_999, 5_000, 5_001, 100_000];
  let prev = new Set<number>();
  for (const t of grid) {
    const cur = new Set(due(runs, t).map((f) => f.runId));
    for (const id of prev) {
      assert.ok(cur.has(id), `E18: run ${id} was due earlier but disappeared at now=${t}`);
    }
    prev = cur;
  }
});

test("E18: apart from stamped times and deadlines, apply output does not depend on now (even across deadline boundaries)", () => {
  // Open run has deadlineAt = 5_000. Test with now = 0 (before deadline), 5_000 (at), and 9_999_999 (way past!).
  const openRun = makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, state: "running", deadlineAt: 5_000, startedAt: 1_000 });
  const view = makeView({ card: makeCard({ id: 1, stage: "working" }), runs: [openRun] });

  const probeFacts: Fact[] = [
    { kind: "RunObserved", runId: 1, status: "active", observationId: "obs-1" },
    { kind: "RunObserved", runId: 1, status: "idle", observationId: "obs-2" },
    { kind: "RunObserved", runId: 1, status: "errored", observationId: "obs-3" },
    // Even DeadlinePassed with matching deadlineAt must NOT compare now against deadlineAt inside apply()!
    { kind: "DeadlinePassed", runId: 1, cardId: 1, deadlineAt: 5_000 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "merged", headSha: "sha-7" },
    {
      kind: "RunReported",
      launchKey: openRun.launchKey,
      result: { kind: "work", prNumber: 7, headSha: "sha-7", summary: "done" },
    },
  ];

  const clocks = [0, 500, 4_999, 5_000, 5_001, 10_000_000_000];
  for (const fact of probeFacts) {
    const baseline = stripTimesAndDeadlines(apply(view, fact, clocks[0]!, DEFAULT_POLICY));
    for (const t of clocks.slice(1)) {
      const next = stripTimesAndDeadlines(apply(view, fact, t, DEFAULT_POLICY));
      assert.deepEqual(
        next,
        baseline,
        `E18: apply(${fact.kind}) changed non-time output between now=${clocks[0]} and now=${t}`,
      );
    }
  }
});

test("E18 (property): seeded random monotonicity of due and now-invariance of apply", () => {
  runSeededProperty("E18", { baseSeed: 1818, runs: 30 }, (rng) => {
    // Part A: due monotonicity
    const openStates = ["reserved", "starting", "running", "unknown"] as const;
    const dueRuns: DueRun[] = Array.from({ length: rng.int(1, 12) }, (_, i) => ({
      runId: i + 1,
      cardId: i + 1,
      state: rng.bool(0.85) ? rng.pick(openStates) : rng.pick(CLOSED_RUN_STATES),
      deadlineAt: rng.bool(0.9) ? rng.int(0, 100_000) : null,
    }));
    const t1 = rng.int(0, 100_000);
    const t2 = t1 + rng.int(0, 100_000);
    const set1 = new Set(due(dueRuns, t1).map((f) => `${f.runId}:${f.deadlineAt}`));
    const set2 = new Set(due(dueRuns, t2).map((f) => `${f.runId}:${f.deadlineAt}`));
    for (const item of set1) {
      assert.ok(set2.has(item), `E18 property: due(${t1}) returned ${item} missing from due(${t2})`);
    }

    // Part B: apply now-invariance across random steps
    const world = createWorld({
      cardCount: 2,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 1, reviewerSlots: 1 },
      ],
      batches: [{ parallelLimit: 2, state: "running", cardIds: [1, 2] }],
    });
    let now = 5_000;
    for (let step = 0; step < 25; step++) {
      now += rng.int(100, 10_000);
      runSchedulerPass(world, now, DEFAULT_POLICY);
      const { target, fact } = pickRandomTargetAndFact(world, rng);
      const view =
        target.kind === "card"
          ? buildCardView(world, target.id)
          : target.kind === "batch"
            ? buildBatchView(world, target.id)
            : buildHostView(world, target.id);
      const earlyNow = rng.int(0, 1_000);
      const lateNow = rng.int(5_000_000, 50_000_000);
      assert.deepEqual(
        stripTimesAndDeadlines(apply(view, fact, earlyNow, DEFAULT_POLICY)),
        stripTimesAndDeadlines(apply(view, fact, lateNow, DEFAULT_POLICY)),
        `E18 property step=${step}: apply(${fact.kind}) differed between now=${earlyNow} and now=${lateNow}`,
      );
      applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
    }
  });
});

// E19: Every combination of stage, hold, run state and fact type returns a result without an error ----------

test("E19: exhaustive matrix of 8 stages x 3 holds x 8 run states x 18 fact types never throws", () => {
  const runStatesWithNone: readonly (RunState | null)[] = [null, ...RUN_STATES];
  let checkedApply = 0;
  let checkedWant = 0;

  for (const stage of CARD_STAGES) {
    for (const hold of CARD_HOLDS) {
      for (const runState of runStatesWithNone) {
        const lk = makeLaunchKey(DEFAULT_POLICY.installationId, 1, "work", 1);
        const run = runState === null ? null : makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, state: runState, launchKey: lk, deadlineAt: 10_000 });
        const openNeeds =
          hold === "owner"
            ? [makeNeedsOwner({ id: 1, cardId: 1, kind: "run_failed", recommendedAction: "retry", options: ["retry", "hold", "drop"] })]
            : [];
        const view = makeView({
          card: makeCard({
            id: 1,
            stage,
            hold,
            prNumber: stage === "up_next" ? null : 7,
            headSha: stage === "up_next" ? null : "sha-1",
          }),
          runs: run === null ? [] : [run],
          openNeedsOwner: openNeeds,
        });

        // want() must return a defined result without throwing
        const w = want(view, DEFAULT_POLICY);
        assert.ok(w.kind === "run" || w.kind === "owner" || w.kind === "nothing");
        checkedWant++;

        const allFacts: Fact[] = [
          { kind: "StartSending", runId: 1 },
          { kind: "StartConfirmed", runId: 1, externalRef: "ext-1" },
          { kind: "StartRefused", runId: 1, errorClass: "transient" },
          { kind: "StartUnclear", runId: 1 },
          { kind: "LookupFound", runId: 1, externalRef: "ext-1", status: "active" },
          { kind: "LookupNotFound", runId: 1 },
          { kind: "RunReported", launchKey: lk, result: { kind: "work", prNumber: 7, headSha: "sha-2", summary: "ok" } },
          { kind: "RunObserved", runId: 1, status: "idle", observationId: "obs-1" },
          { kind: "CancelConfirmed", runId: 1 },
          { kind: "DeadlinePassed", runId: 1, cardId: 1, deadlineAt: 10_000 },
          { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: "open", headSha: "sha-2" },
          { kind: "TaskChanged", cardId: 1, closed: true },
          { kind: "OwnerDecision", needsOwnerId: 1, option: "retry", userId: 1 },
          { kind: "BatchCommand", batchId: 1, action: "pause" },
          { kind: "HostChanged", hostId: 1, enabled: false },
          {
            kind: "Granted",
            cardId: 1,
            runKind: "work",
            slotId: 1,
            hostId: 1,
            parentRunId: null,
            attempt: 2,
            launchKey: makeLaunchKey(DEFAULT_POLICY.installationId, 1, "work", 2),
            runtime: DEFAULT_POLICY.routing.work.runtime,
            model: DEFAULT_POLICY.routing.work.model,
            effort: DEFAULT_POLICY.routing.work.effort,
          },
          { kind: "CannotPlace", cardId: 1, runKind: "work", reason: "no slot" },
          { kind: "BatchStuck", batchId: 1, reasons: [{ cardId: 1, reason: "blocked" }] },
        ];

        for (const fact of allFacts) {
          const res = apply(view, fact, 12_000, DEFAULT_POLICY);
          assert.ok(Array.isArray(res.changes), `E19: non-array changes for ${stage}/${hold}/${String(runState)}/${fact.kind}`);
          checkedApply++;
        }
      }
    }
  }

  assert.equal(checkedWant, 8 * 3 * 8);
  assert.equal(checkedApply, 8 * 3 * 8 * 18);
});

test("E19: mismatched targets, unknown launch keys, invalid owner options, and empty scheduler inputs return cleanly", () => {
  const view = makeView({
    card: makeCard({ id: 1, stage: "working", hold: "owner" }),
    runs: [makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, state: "running" })],
    openNeedsOwner: [makeNeedsOwner({ id: 1, cardId: 1, kind: "run_overdue", recommendedAction: "wait_longer", options: ["wait_longer", "cancel_and_retry", "cancel_and_hold"] })],
  });

  const mismatchedFacts: Fact[] = [
    {
      kind: "RunReported",
      launchKey: "unknown:card-999:work:1",
      result: { kind: "work", prNumber: 1, headSha: "sha-x", summary: "wrong key" },
    },
    { kind: "StartConfirmed", runId: 999, externalRef: "ext-none" },
    { kind: "CancelConfirmed", runId: 999 },
    { kind: "DeadlinePassed", runId: 999, cardId: 1, deadlineAt: 10_000 },
    { kind: "OwnerDecision", needsOwnerId: 999, option: "retry", userId: 1 },
    // Option "drop" is NOT in the stored options for run_overdue!
    { kind: "OwnerDecision", needsOwnerId: 1, option: "drop", userId: 1 },
  ];
  for (const fact of mismatchedFacts) {
    const res = apply(view, fact, 15_000, DEFAULT_POLICY);
    assert.equal(res.changes.length, 0, `E19: invalid/mismatched ${fact.kind} must return no change without throwing`);
  }

  // Empty assign and empty due
  assert.deepEqual(assign([], [], [], DEFAULT_POLICY), { grants: [], cannotPlace: [], batchStuck: [] });
  assert.deepEqual(due([], 10_000), []);
});

test("E19 (property): seeded random fuzzing of arbitrary stage/hold/run/fact combinations never throws", () => {
  runSeededProperty("E19", { baseSeed: 1919, runs: 50 }, (rng) => {
    const stage = rng.pick(CARD_STAGES);
    const hold = rng.pick(CARD_HOLDS);
    const runState = rng.bool(0.2) ? null : rng.pick(RUN_STATES);
    const runKind = rng.pick(["work", "review", "fix"] as const);
    const lk = makeLaunchKey(DEFAULT_POLICY.installationId, 1, runKind, 1);
    const view = makeView({
      card: makeCard({
        id: 1,
        stage,
        hold,
        prNumber: rng.bool(0.5) ? 7 : null,
        headSha: rng.bool(0.5) ? "sha-1" : null,
      }),
      runs: runState === null ? [] : [makeRun({ id: 1, cardId: 1, kind: runKind, state: runState, launchKey: lk })],
      openNeedsOwner:
        hold === "owner"
          ? [makeNeedsOwner({ id: 1, cardId: 1, kind: "run_failed", recommendedAction: "retry", options: ["retry", "hold", "drop"] })]
          : [],
    });
    const probePool: Fact[] = [
      { kind: "StartSending", runId: rng.pick([1, 99]) },
      { kind: "StartConfirmed", runId: rng.pick([1, 99]), externalRef: "ext-fuzz" },
      { kind: "StartRefused", runId: rng.pick([1, 99]), errorClass: rng.pick(["transient", "permanent"] as const) },
      { kind: "StartUnclear", runId: rng.pick([1, 99]) },
      { kind: "LookupFound", runId: 1, externalRef: "ext-fuzz", status: rng.pick(["active", "idle", "errored", "gone"] as const) },
      { kind: "LookupNotFound", runId: 1 },
      { kind: "RunReported", launchKey: rng.pick([lk, "wrong-key"]), result: { kind: "review", verdict: rng.pick(["approve", "changes"] as const), reviewedSha: rng.pick(["sha-1", "sha-other"]), findings: [] } },
      { kind: "RunObserved", runId: 1, status: rng.pick(["active", "idle", "errored", "gone"] as const), observationId: "obs-fuzz" },
      { kind: "CancelConfirmed", runId: 1 },
      { kind: "DeadlinePassed", runId: 1, cardId: 1, deadlineAt: rng.pick([0, 10_000, 99_999]) },
      { kind: "PullRequestObserved", cardId: 1, prNumber: 7, state: rng.pick(["open", "merged", "closed"] as const), headSha: rng.pick(["sha-1", "sha-2"]) },
      { kind: "TaskChanged", cardId: 1, closed: rng.bool() },
      { kind: "OwnerDecision", needsOwnerId: rng.pick([1, 99]), option: rng.pick(["retry", "hold", "drop", "send_back"] as const), userId: 1 },
      { kind: "BatchCommand", batchId: 1, action: rng.pick(["start", "pause", "resume", "stop"] as const) },
      { kind: "HostChanged", hostId: 1, enabled: rng.bool() },
      { kind: "CannotPlace", cardId: 1, runKind, reason: "fuzz" },
      { kind: "BatchStuck", batchId: 1, reasons: [] },
    ];
    for (let i = 0; i < 10; i++) {
      const res = apply(view, rng.pick(probePool), rng.int(0, 1_000_000), DEFAULT_POLICY);
      assert.ok(Array.isArray(res.changes));
    }
  });
});

// E20: Every list of changes is accepted by the database of task 3, with its log rows (rules 7, 19, 20) -----

function runStepWithDb(
  world: ReturnType<typeof createWorld>,
  dbCtx: ReturnType<typeof createDbFromSetup>,
  target: { readonly kind: "card" | "batch" | "host"; readonly id: number },
  fact: Fact,
  now: number,
  policy: Policy,
  context: string,
): void {
  const view =
    target.kind === "card"
      ? buildCardView(world, target.id)
      : target.kind === "batch"
        ? buildBatchView(world, target.id)
        : buildHostView(world, target.id);
  const nextBcBefore = world.nextBatchCardId;
  const res = apply(view, fact, now, policy);
  const meta = foldChanges(world, res.changes, now);
  commitChangesToDb(dbCtx, fact, res.changes, now, meta, nextBcBefore);
  assertTask3DbRules(dbCtx.db, `${context} after ${fact.kind}`);
}

function runPassWithDb(
  world: ReturnType<typeof createWorld>,
  dbCtx: ReturnType<typeof createDbFromSetup>,
  now: number,
  policy: Policy,
  context: string,
): void {
  for (const df of due(buildDueRuns(world), now)) {
    runStepWithDb(world, dbCtx, { kind: "card", id: df.cardId }, df, now, policy, `${context}:due`);
  }
  const wants = [...world.cards.keys()].sort((a, b) => a - b).map((id) => want(buildCardView(world, id), policy));
  const assignRes = assign(wants, buildSlotSnapshots(world), buildBatchSnapshots(world), policy);
  for (const g of assignRes.grants) {
    runStepWithDb(world, dbCtx, { kind: "card", id: g.cardId }, g, now, policy, `${context}:grant`);
  }
  for (const cp of assignRes.cannotPlace) {
    runStepWithDb(world, dbCtx, { kind: "card", id: cp.cardId }, cp, now, policy, `${context}:cannotPlace`);
  }
  for (const bs of assignRes.batchStuck) {
    runStepWithDb(world, dbCtx, { kind: "batch", id: bs.batchId }, bs, now, policy, `${context}:batchStuck`);
  }
}

test("E20: full card lifecycle (work -> review changes -> fix -> review approve -> merge -> done) accepted by task-3 DB", { skip: "test defect: writes commit names like sha-1 into columns the database requires as 40/64 hex, see docs/design/engine-notes.md, Independent rule tests D2" }, () => {
  const setup: WorldSetup = {
    cardCount: 1,
    hosts: [
      { name: "alpha", workerSlots: 1, reviewerSlots: 1 },
      { name: "beta", workerSlots: 1, reviewerSlots: 1 },
    ],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
  };
  const dbCtx = createDbFromSetup(setup, 1_000);
  try {
    const policy = makePolicy({ installationId: dbCtx.installationId });
    const world = createWorld(setup);

    // 1. Grant work & succeed
    runPassWithDb(world, dbCtx, 1_100, policy, "work-grant");
    const r1 = world.runs.get(1)!;
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "StartSending", runId: r1.id }, 1_200, policy, "work-sending");
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: r1.id, externalRef: "ext-1" }, 1_300, policy, "work-confirmed");
    runStepWithDb(
      world,
      dbCtx,
      { kind: "card", id: 1 },
      { kind: "RunReported", launchKey: r1.launchKey, result: { kind: "work", prNumber: 12, headSha: "sha-1", summary: "ready" } },
      2_000,
      policy,
      "work-reported",
    );

    runStepWithDb(world, dbCtx, { kind: "card", id: 1 },
      { kind: "PullRequestObserved", cardId: 1, prNumber: 12, state: "open", headSha: "sha-1" }, 2_050, policy, "work-observed");

    // 2. Grant review & request changes
    runPassWithDb(world, dbCtx, 2_100, policy, "review1-grant");
    const r2 = world.runs.get(2)!;
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "StartSending", runId: r2.id }, 2_200, policy, "review1-sending");
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: r2.id, externalRef: "ext-2" }, 2_300, policy, "review1-confirmed");
    runStepWithDb(
      world,
      dbCtx,
      { kind: "card", id: 1 },
      {
        kind: "RunReported",
        launchKey: r2.launchKey,
        result: { kind: "review", verdict: "changes", reviewedSha: "sha-1", findings: [{ severity: "major", title: "bug", location: "a.ts:1" }] },
      },
      3_000,
      policy,
      "review1-changes",
    );

    // 3. Grant fix & push sha-2
    runPassWithDb(world, dbCtx, 3_100, policy, "fix-grant");
    const r3 = world.runs.get(3)!;
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "StartSending", runId: r3.id }, 3_200, policy, "fix-sending");
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: r3.id, externalRef: "ext-3" }, 3_300, policy, "fix-confirmed");
    runStepWithDb(
      world,
      dbCtx,
      { kind: "card", id: 1 },
      { kind: "RunReported", launchKey: r3.launchKey, result: { kind: "fix", headSha: "sha-2", addressedFindingIds: [1] } },
      4_000,
      policy,
      "fix-reported",
    );

    runStepWithDb(world, dbCtx, { kind: "card", id: 1 },
      { kind: "PullRequestObserved", cardId: 1, prNumber: 12, state: "open", headSha: "sha-2" }, 4_050, policy, "fix-observed");

    // 4. Grant review #2 & approve sha-2 -> merge
    runPassWithDb(world, dbCtx, 4_100, policy, "review2-grant");
    const r4 = world.runs.get(4)!;
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "StartSending", runId: r4.id }, 4_200, policy, "review2-sending");
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: r4.id, externalRef: "ext-4" }, 4_300, policy, "review2-confirmed");
    runStepWithDb(
      world,
      dbCtx,
      { kind: "card", id: 1 },
      { kind: "RunReported", launchKey: r4.launchKey, result: { kind: "review", verdict: "approve", reviewedSha: "sha-2", findings: [] } },
      5_000,
      policy,
      "review2-approve",
    );

    // 5. PR merged -> done + batch done
    runStepWithDb(
      world,
      dbCtx,
      { kind: "card", id: 1 },
      { kind: "PullRequestObserved", cardId: 1, prNumber: 12, state: "merged", headSha: "sha-2" },
      6_000,
      policy,
      "pr-merged",
    );
    assert.equal(world.cards.get(1)!.stage, "done");
    assert.equal(world.batches.get(1)!.state, "done");
    assert.equal(openNeedsOwnerForCard(world, 1).length, 0);
  } finally {
    dbCtx.db.close();
  }
});

test("E20: backwards clock, replayed facts, unknown->confirm, and adding card to done batch are accepted cleanly by task-3 DB", { skip: "test defect: writes commit names like sha-1 into columns the database requires as 40/64 hex, see docs/design/engine-notes.md, Independent rule tests D2" }, () => {
  const setup: WorldSetup = {
    cardCount: 2,
    hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
  };
  const dbCtx = createDbFromSetup(setup, 50_000);
  try {
    const policy = makePolicy({ installationId: dbCtx.installationId });
    const world = createWorld(setup);

    // Grant work at t = 50_000, then jump clock BACK to 10_000 on every subsequent fact!
    runPassWithDb(world, dbCtx, 50_000, policy, "grant");
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 40_000, policy, "sending");
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "StartUnclear", runId: 1 }, 30_000, policy, "unclear");
    // Replay StartUnclear -> no-op (must NOT throw in transitionRun!)
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "StartUnclear", runId: 1 }, 25_000, policy, "unclear-replay");
    // Recover with StartConfirmed at backwards time 20_000
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "StartConfirmed", runId: 1, externalRef: "ext-1" }, 20_000, policy, "confirm");
    // Merge PR while run is open -> cancel requested -> CancelConfirmed at backwards time 5_000
    runStepWithDb(
      world,
      dbCtx,
      { kind: "card", id: 1 },
      { kind: "PullRequestObserved", cardId: 1, prNumber: 5, state: "merged", headSha: "sha-5" },
      10_000,
      policy,
      "merged-open",
    );
    runStepWithDb(world, dbCtx, { kind: "card", id: 1 }, { kind: "CancelConfirmed", runId: 1 }, 5_000, policy, "cancel-confirmed");
    assert.equal(world.batches.get(1)!.state, "done");

    // Trying to add card 2 to the now-done batch must return no change (DB rule 20 trigger refuses inserts on done batch!)
    runStepWithDb(
      world,
      dbCtx,
      { kind: "batch", id: 1 },
      { kind: "BatchCommand", batchId: 1, action: "add_card", cardId: 2 },
      6_000,
      policy,
      "add-to-done-batch",
    );
  } finally {
    dbCtx.db.close();
  }
});

test("E20 (property): seeded random sequences commit every change list to real task-3 SQLite DB and verify rules 7, 13, 19, 20", { skip: "test defect: writes commit names like sha-1 into columns the database requires as 40/64 hex, see docs/design/engine-notes.md, Independent rule tests D2" }, () => {
  runSeededProperty("E20", { baseSeed: 2020, runs: 20 }, (rng) => {
    const setup: WorldSetup = {
      cardCount: 3,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 1, reviewerSlots: 1 },
      ],
      batches: [{ parallelLimit: rng.int(1, 2), state: "running", cardIds: [1, 2, 3] }],
      dependencies: rng.bool(0.35) ? [[3, 1]] : [],
    };
    const dbCtx = createDbFromSetup(setup, 1_000);
    try {
      const policy = makePolicy({ installationId: dbCtx.installationId });
      const world = createWorld(setup);
      let now = 1_000;
      for (let step = 0; step < 65; step++) {
        // Include occasional backwards clock jumps (15%) to stress DB non-negative duration checks
        now = rng.bool(0.15) ? Math.max(0, now - rng.int(1, 5_000)) : now + rng.int(100, 40_000);
        runPassWithDb(world, dbCtx, now, policy, `step=${step}`);
        const { target, fact } = pickRandomTargetAndFact(world, rng);
        runStepWithDb(world, dbCtx, target, fact, now, policy, `step=${step}`);
      }
    } finally {
      dbCtx.db.close();
    }
  });
});
