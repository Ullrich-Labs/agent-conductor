// Independent rule tests for E1 through E7 (runs, leases, holds/batches, dependencies,
// reviewer host isolation, batch parallel limits, and fix priority).

import assert from "node:assert/strict";
import test from "node:test";
import { apply, assign, want } from "../support/engine-contract.ts";
import {
  BATCH_STATES,
  CARD_STAGES,
  OPEN_RUN_STATES,
  type BatchState,
  type CardStage,
} from "../../src/db/index.ts";
import {
  DEFAULT_POLICY,
  makeBatch,
  makeCard,
  makeLaunchKey,
  makeNeedsOwner,
  makePolicy,
  makeRun,
  makeRunWant,
  makeSlot,
  makeView,
  type Fact,
  type GrantedFact,
  type RunWant,
  type SlotSnapshot,
} from "./support/contract.ts";
import { runSeededProperty } from "./support/prng.ts";
import {
  applyFactToWorld,
  assertE1World,
  assertE2World,
  assertE3Grants,
  assertE4Grants,
  assertE5Grants,
  assertE6World,
  assertE7Priority,
  createWorld,
  openRunsForCard,
  pickRandomTargetAndFact,
  runSchedulerPass,
} from "./support/world.ts";

// E1: A card never has two open runs, and never gets two grants in one pass ---------------------------------

test("E1: card with open run in any open state never wants or accepts a second run", () => {
  for (const openState of OPEN_RUN_STATES) {
    const run = makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, state: openState, slotId: 1 });
    const view = makeView({
      card: makeCard({ id: 1, stage: "working" }),
      runs: [run],
      membership: { batchCardId: 1, batchId: 1, cardId: 1, position: 0, state: "active", hasOpenRun: true },
    });

    const w = want(view, DEFAULT_POLICY);
    assert.notEqual(w.kind, "run", `E1: want() requested a run while run state is ${openState}`);

    const secondGrant: GrantedFact = {
      kind: "Granted",
      cardId: 1,
      runKind: "work",
      slotId: 2,
      hostId: 1,
      parentRunId: null,
      attempt: 2,
      launchKey: makeLaunchKey(DEFAULT_POLICY.installationId, 1, "work", 2),
      runtime: DEFAULT_POLICY.routing.work.runtime,
      model: DEFAULT_POLICY.routing.work.model,
      effort: DEFAULT_POLICY.routing.work.effort,
    };
    const res = apply(view, secondGrant, 5_000, DEFAULT_POLICY);
    assert.equal(
      res.changes.some((c) => c.kind === "reserve_run"),
      false,
      `E1: apply(Granted) reserved a second run while existing run is ${openState}`,
    );
  }
});

test("E1: duplicate or competing wants for the same card get at most one grant in one assign pass", () => {
  const w1 = makeRunWant({ cardId: 1, runKind: "work", batchId: 1, position: 0 });
  const w2 = makeRunWant({ cardId: 1, runKind: "fix", batchId: 1, position: 0 });
  const slots = [
    makeSlot({ slotId: 1, hostId: 1, hostName: "alpha", role: "worker", slotNo: 1 }),
    makeSlot({ slotId: 2, hostId: 1, hostName: "alpha", role: "worker", slotNo: 2 }),
  ];
  const batches = [makeBatch({ id: 1, state: "running", parallelLimit: 4, unfinishedCardCount: 1 })];

  const out = assign([w1, w2], slots, batches, DEFAULT_POLICY);
  const forCard1 = out.grants.filter((g) => g.cardId === 1);
  assert.ok(forCard1.length <= 1, `E1: card 1 got ${forCard1.length} grants in one pass`);
});

test("E1: sequential double Granted facts produce only one open run", () => {
  const world = createWorld({
    cardCount: 1,
    hosts: [{ name: "alpha", workerSlots: 2, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 2, state: "running", cardIds: [1] }],
  });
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
  const g2: GrantedFact = {
    ...g1,
    slotId: 2,
    attempt: 2,
    launchKey: makeLaunchKey(DEFAULT_POLICY.installationId, 1, "work", 2),
  };

  applyFactToWorld(world, { kind: "card", id: 1 }, g1, 1_000, DEFAULT_POLICY);
  const second = applyFactToWorld(world, { kind: "card", id: 1 }, g2, 1_100, DEFAULT_POLICY);
  assert.equal(second.changes.length, 0, "E1: second Granted on card with open run must change nothing");
  assert.equal(openRunsForCard(world, 1).length, 1);
  assertE1World(world);
});

test("E1 (property): seeded random sequences never produce two open runs or two grants for a card", () => {
  runSeededProperty("E1", { baseSeed: 101, runs: 25 }, (rng) => {
    const world = createWorld({
      cardCount: 3,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 2, reviewerSlots: 2 },
      ],
      batches: [{ parallelLimit: 3, state: "running", cardIds: [1, 2, 3] }],
    });
    let now = 1_000;
    for (let step = 0; step < 60; step++) {
      now += rng.int(1, 50_000);
      const pass = runSchedulerPass(world, now, DEFAULT_POLICY);
      assertE1World(world, pass.assignResult.grants, `step=${step}`);
      const { target, fact } = pickRandomTargetAndFact(world, rng);
      applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
      assertE1World(world, [], `post-fact step=${step}`);
    }
  });
});

// E2: Open leases never exceed slots; open work/review/fix holds 1 lease; closed holds 0 --------------------

test("E2: assign never exceeds active slot capacity and ignores retired or leased slots", () => {
  const wants = [
    makeRunWant({ cardId: 1, runKind: "work", position: 0 }),
    makeRunWant({ cardId: 2, runKind: "work", position: 1 }),
    makeRunWant({ cardId: 3, runKind: "work", position: 2 }),
    makeRunWant({ cardId: 4, runKind: "review", position: 3, excludedHostId: 2 }),
    makeRunWant({ cardId: 5, runKind: "review", position: 4, excludedHostId: 2 }),
  ];
  const slots: SlotSnapshot[] = [
    makeSlot({ slotId: 1, hostId: 1, hostName: "alpha", role: "worker", slotNo: 1, leasedByRunId: null }),
    makeSlot({ slotId: 2, hostId: 1, hostName: "alpha", role: "worker", slotNo: 2, retiredAt: 500 }),
    makeSlot({ slotId: 3, hostId: 1, hostName: "alpha", role: "worker", slotNo: 3, leasedByRunId: 99 }),
    makeSlot({ slotId: 4, hostId: 1, hostName: "alpha", role: "reviewer", slotNo: 1, leasedByRunId: null }),
  ];
  const batches = [makeBatch({ id: 1, state: "running", parallelLimit: 5, unfinishedCardCount: 5 })];

  const out = assign(wants, slots, batches, DEFAULT_POLICY);
  const workerGrants = out.grants.filter((g) => g.runKind === "work" || g.runKind === "fix");
  const reviewGrants = out.grants.filter((g) => g.runKind === "review");
  assert.equal(workerGrants.length, 1, "E2: only 1 unretired free worker slot exists");
  assert.equal(workerGrants[0]!.slotId, 1, "E2: must pick the only active free worker slot");
  assert.equal(reviewGrants.length, 1, "E2: only 1 free reviewer slot exists");
  assert.equal(reviewGrants[0]!.slotId, 4);
  for (const g of out.grants) {
    assert.notEqual(g.slotId, 2, "E2: retired slot must never be granted");
    assert.notEqual(g.slotId, 3, "E2: already-leased slot must never be granted");
  }
});

test("E2: open work/review/fix holds 1 lease across open states and releases it on every closing fact", () => {
  const closingScenarios: readonly { readonly label: string; readonly setup: Fact[]; readonly close: Fact }[] = [
    {
      label: "StartRefused(transient)",
      setup: [{ kind: "StartSending", runId: 1 }],
      close: { kind: "StartRefused", runId: 1, errorClass: "transient" },
    },
    {
      label: "LookupNotFound",
      setup: [
        { kind: "StartSending", runId: 1 },
        { kind: "StartUnclear", runId: 1 },
      ],
      close: { kind: "LookupNotFound", runId: 1 },
    },
    {
      label: "RunReported(work)",
      setup: [
        { kind: "StartSending", runId: 1 },
        { kind: "StartConfirmed", runId: 1, externalRef: "ext-1" },
      ],
      close: {
        kind: "RunReported",
        launchKey: makeLaunchKey(DEFAULT_POLICY.installationId, 1, "work", 1),
        result: { kind: "work", prNumber: 11, headSha: "sha-1", summary: "done" },
      },
    },
    {
      label: "RunObserved(errored)",
      setup: [
        { kind: "StartSending", runId: 1 },
        { kind: "StartConfirmed", runId: 1, externalRef: "ext-1" },
      ],
      close: { kind: "RunObserved", runId: 1, status: "errored", observationId: "obs-err" },
    },
    {
      label: "CancelConfirmed",
      setup: [
        { kind: "StartSending", runId: 1 },
        { kind: "StartConfirmed", runId: 1, externalRef: "ext-1" },
        { kind: "PullRequestObserved", cardId: 1, prNumber: 11, state: "merged", headSha: "sha-1" },
      ],
      close: { kind: "CancelConfirmed", runId: 1 },
    },
  ];

  for (const scenario of closingScenarios) {
    const world = createWorld({
      cardCount: 1,
      hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
      batches: [{ parallelLimit: 1, state: "running", cardIds: [1] }],
    });
    runSchedulerPass(world, 1_000, DEFAULT_POLICY);
    assertE2World(world, `${scenario.label}:reserved`);

    let t = 2_000;
    for (const fact of scenario.setup) {
      applyFactToWorld(world, { kind: "card", id: 1 }, fact, t, DEFAULT_POLICY);
      t += 1_000;
      assertE2World(world, `${scenario.label}:during:${fact.kind}`);
    }
    applyFactToWorld(world, { kind: "card", id: 1 }, scenario.close, t, DEFAULT_POLICY);
    assertE2World(world, `${scenario.label}:closed`);
    const closedRun = world.runs.get(1)!;
    assert.ok(
      closedRun.state === "succeeded" || closedRun.state === "failed" || closedRun.state === "cancelled",
      `E2 (${scenario.label}): expected closed run, got ${closedRun.state}`,
    );
    assert.equal(world.leases.filter((l) => !l.released).length, 0, `E2 (${scenario.label}): lease must be released`);
  }
});

test("E2: StartUnclear and DeadlinePassed on unknown keep the slot lease held", () => {
  const world = createWorld({
    cardCount: 2,
    hosts: [{ name: "alpha", workerSlots: 1, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 2, state: "running", cardIds: [1, 2] }],
  });
  runSchedulerPass(world, 1_000, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 2_000, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartUnclear", runId: 1 }, 3_000, DEFAULT_POLICY);
  assertE2World(world, "after StartUnclear");

  // Expire the unknown deadline and run another pass; slot 1 must remain leased and unavailable to card 2.
  const deadline = world.runs.get(1)!.deadlineAt!;
  const pass = runSchedulerPass(world, deadline + 1_000, DEFAULT_POLICY);
  assert.equal(pass.assignResult.grants.length, 0, "E2: card 2 must not steal slot held by unknown run");
  assertE2World(world, "after unknown deadline");
});

test("E2 (property): seeded random multi-card sequences never violate lease capacity or open/closed lease counts", () => {
  runSeededProperty("E2", { baseSeed: 202, runs: 25 }, (rng) => {
    const world = createWorld({
      cardCount: 4,
      hosts: [
        { name: "alpha", workerSlots: 1, reviewerSlots: 1 },
        { name: "beta", workerSlots: 2, reviewerSlots: 1 },
      ],
      batches: [{ parallelLimit: 4, state: "running", cardIds: [1, 2, 3, 4] }],
    });
    let now = 1_000;
    for (let step = 0; step < 70; step++) {
      now += rng.int(100, 120_000);
      runSchedulerPass(world, now, DEFAULT_POLICY);
      assertE2World(world, `step=${step}`);
      const { target, fact } = pickRandomTargetAndFact(world, rng);
      applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
      assertE2World(world, `post-fact step=${step}`);
    }
  });
});

// E3: A held card is never granted. A card in a batch that is not running is never granted ------------------

test("E3: cards with hold owner or blocked are never granted", () => {
  const slots = [makeSlot({ slotId: 1, hostId: 1, role: "worker" })];
  const batches = [makeBatch({ id: 1, state: "running", parallelLimit: 2, unfinishedCardCount: 2 })];

  for (const hold of ["owner", "blocked"] as const) {
    const view = makeView({
      card: makeCard({ id: 1, stage: "up_next", hold, holdReason: "waiting" }),
      openNeedsOwner: hold === "owner" ? [makeNeedsOwner({ id: 1, cardId: 1 })] : [],
    });
    const w = want(view, DEFAULT_POLICY);
    assert.notEqual(w.kind, "run", `E3: want() returned run for card with hold=${hold}`);

    // Even if assign is handed a RunWant directly with cardHold set, it must refuse to grant.
    const syntheticWant = makeRunWant({ cardId: 1, cardHold: hold, batchId: 1, batchState: "running" });
    const out = assign([syntheticWant], slots, batches, DEFAULT_POLICY);
    assert.equal(out.grants.length, 0, `E3: assign() granted card with hold=${hold}`);

    // Defense in depth: apply(Granted) on a held card must not reserve a run.
    const g: GrantedFact = {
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
    const res = apply(view, g, 2_000, DEFAULT_POLICY);
    assert.equal(
      res.changes.some((c) => c.kind === "reserve_run"),
      false,
      `E3: apply(Granted) reserved run for card with hold=${hold}`,
    );
  }
});

test("E3: cards in draft, paused, done, stopped batches or without active/queued membership are never granted", () => {
  const slots = [makeSlot({ slotId: 1, hostId: 1, role: "worker" })];
  const nonRunning: readonly BatchState[] = BATCH_STATES.filter((s) => s !== "running");

  for (const batchState of nonRunning) {
    const view = makeView({
      card: makeCard({ id: 1, stage: "up_next" }),
      batch: {
        id: 1,
        projectId: 1,
        state: batchState,
        parallelLimit: 2,
        members: [{ batchCardId: 1, batchId: 1, cardId: 1, position: 0, state: "queued", hasOpenRun: false }],
        openNeedsOwner: [],
      },
    });
    assert.notEqual(want(view, DEFAULT_POLICY).kind, "run", `E3: want() asked for run in ${batchState} batch`);

    const syntheticWant = makeRunWant({ cardId: 1, batchId: 1, batchState });
    const out = assign([syntheticWant], slots, [makeBatch({ id: 1, state: batchState, parallelLimit: 2 })], DEFAULT_POLICY);
    assert.equal(out.grants.length, 0, `E3: assign() granted card in ${batchState} batch`);
  }

  // Card not in any batch at all
  const orphanView = makeView({ card: makeCard({ id: 1, stage: "up_next" }), membership: null, batch: null });
  assert.notEqual(want(orphanView, DEFAULT_POLICY).kind, "run", "E3: card outside any batch must not want a run");
  const orphanOut = assign([makeRunWant({ cardId: 1, batchId: null, batchState: null })], slots, [], DEFAULT_POLICY);
  assert.equal(orphanOut.grants.length, 0, "E3: assign() must not grant card without a batch");
});

test("E3: pausing a batch lets an open run complete, then grants nothing until resumed", () => {
  const world = createWorld({
    cardCount: 2,
    hosts: [
      { name: "alpha", workerSlots: 2, reviewerSlots: 1 },
      { name: "beta", workerSlots: 1, reviewerSlots: 1 },
    ],
    batches: [{ parallelLimit: 2, state: "running", cardIds: [1, 2] }],
  });

  // Start card 1, pause before card 2 or review starts
  runSchedulerPass(world, 1_000, DEFAULT_POLICY);
  applyFactToWorld(world, { kind: "batch", id: 1 }, { kind: "BatchCommand", batchId: 1, action: "pause" }, 1_500, DEFAULT_POLICY);
  assert.equal(world.batches.get(1)!.state, "paused");

  // Finish card 1's work run -> moves to review, but batch is paused so review must NOT be granted.
  const run1 = world.runs.get(1)!;
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 2_000, DEFAULT_POLICY);
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "StartConfirmed", runId: 1, externalRef: "ext-1" },
    2_100,
    DEFAULT_POLICY,
  );
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    {
      kind: "RunReported",
      launchKey: run1.launchKey,
      result: { kind: "work", prNumber: 10, headSha: "sha-1", summary: "ok" },
    },
    3_000,
    DEFAULT_POLICY,
  );
  assert.equal(world.cards.get(1)!.stage, "working");

  applyFactToWorld(world, { kind: "card", id: 1 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 10, state: "open", headSha: "sha-1" }, 3_000, DEFAULT_POLICY);
  assert.equal(world.cards.get(1)!.stage, "review");
  const pausedPass = runSchedulerPass(world, 4_000, DEFAULT_POLICY);
  assert.equal(pausedPass.assignResult.grants.length, 0, "E3: paused batch must grant neither review nor work");

  // Resume batch -> grants resume cleanly.
  applyFactToWorld(world, { kind: "batch", id: 1 }, { kind: "BatchCommand", batchId: 1, action: "resume" }, 5_000, DEFAULT_POLICY);
  const resumedPass = runSchedulerPass(world, 5_100, DEFAULT_POLICY);
  assert.ok(resumedPass.assignResult.grants.length >= 1, "E3: resumed batch should grant waiting cards");
  assertE3Grants(world, resumedPass.assignResult.grants);
});

test("E3 (property): seeded random sequences toggling holds and batch pause/resume never grant held or non-running cards", () => {
  runSeededProperty("E3", { baseSeed: 303, runs: 25 }, (rng) => {
    const world = createWorld({
      cardCount: 4,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 2, reviewerSlots: 2 },
      ],
      batches: [
        { parallelLimit: 2, state: "running", cardIds: [1, 2] },
        { parallelLimit: 2, state: rng.pick(["draft", "paused", "running"] as const), cardIds: [3, 4] },
      ],
    });
    let now = 1_000;
    for (let step = 0; step < 60; step++) {
      now += rng.int(100, 60_000);
      const pass = runSchedulerPass(world, now, DEFAULT_POLICY);
      assertE3Grants(world, pass.assignResult.grants, `step=${step}`);
      const { target, fact } = pickRandomTargetAndFact(world, rng, { allowBatchCommands: true });
      applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
    }
  });
});

// E4: A card is never granted work while a card it depends on is not done -------------------------------------

test("E4: card is never granted work while its dependency is in any non-done stage", () => {
  const nonDoneStages: readonly CardStage[] = CARD_STAGES.filter((s) => s !== "done");
  const slots = [makeSlot({ slotId: 1, hostId: 1, role: "worker" })];
  const batches = [makeBatch({ id: 1, state: "running", parallelLimit: 2, unfinishedCardCount: 2 })];

  for (const depStage of nonDoneStages) {
    const view = makeView({
      card: makeCard({ id: 2, stage: "up_next" }),
      dependencies: [{ dependsOnCardId: 1, stage: depStage }],
      membership: { batchCardId: 2, batchId: 1, cardId: 2, position: 1, state: "queued", hasOpenRun: false },
    });
    const w = want(view, DEFAULT_POLICY);
    assert.notEqual(w.kind, "run", `E4: want() requested work while dependency is in ${depStage}`);

    // Direct assign with dependenciesDone=false must also refuse work grant.
    const synthetic = makeRunWant({ cardId: 2, runKind: "work", dependenciesDone: false });
    const out = assign([synthetic], slots, batches, DEFAULT_POLICY);
    assert.equal(out.grants.length, 0, `E4: assign() granted work with dependenciesDone=false (dep=${depStage})`);
  }

  // Once dependency is done, work IS wanted and granted.
  const doneView = makeView({
    card: makeCard({ id: 2, stage: "up_next" }),
    dependencies: [{ dependsOnCardId: 1, stage: "done" }],
    membership: { batchCardId: 2, batchId: 1, cardId: 2, position: 1, state: "queued", hasOpenRun: false },
  });
  const readyWant = want(doneView, DEFAULT_POLICY);
  assert.equal(readyWant.kind, "run");
  if (readyWant.kind === "run") assert.equal(readyWant.runKind, "work");
});

test("E4: multi-dependency card waits until every dependency is done", () => {
  const world = createWorld({
    cardCount: 3,
    hosts: [{ name: "alpha", workerSlots: 3, reviewerSlots: 1 }],
    batches: [{ parallelLimit: 3, state: "running", cardIds: [1, 2, 3] }],
    dependencies: [
      [3, 1],
      [3, 2],
    ],
  });

  // Only 1 and 2 may start initially.
  const pass1 = runSchedulerPass(world, 1_000, DEFAULT_POLICY);
  assert.deepEqual(
    pass1.assignResult.grants.map((g) => g.cardId).sort((a, b) => a - b),
    [1, 2],
    "E4: card 3 must not start while 1 and 2 are not done",
  );

  // Move card 1 to done (PR merged + cancel confirmed); card 2 is still working -> card 3 still blocked.
  applyFactToWorld(
    world,
    { kind: "card", id: 1 },
    { kind: "PullRequestObserved", cardId: 1, prNumber: 1, state: "merged", headSha: "sha-1" },
    2_000,
    DEFAULT_POLICY,
  );
  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "CancelConfirmed", runId: 1 }, 2_100, DEFAULT_POLICY);
  assert.equal(world.cards.get(1)!.stage, "done");

  const pass2 = runSchedulerPass(world, 2_500, DEFAULT_POLICY);
  assert.equal(
    pass2.assignResult.grants.some((g) => g.cardId === 3),
    false,
    "E4: card 3 must stay blocked while dependency 2 is not done",
  );

  // Now move card 2 to done -> card 3 becomes grantable.
  applyFactToWorld(
    world,
    { kind: "card", id: 2 },
    { kind: "PullRequestObserved", cardId: 2, prNumber: 2, state: "merged", headSha: "sha-2" },
    3_000,
    DEFAULT_POLICY,
  );
  applyFactToWorld(world, { kind: "card", id: 2 }, { kind: "CancelConfirmed", runId: 2 }, 3_100, DEFAULT_POLICY);

  const pass3 = runSchedulerPass(world, 3_500, DEFAULT_POLICY);
  assert.deepEqual(
    pass3.assignResult.grants.map((g) => g.cardId),
    [3],
    "E4: card 3 should be granted once all dependencies are done",
  );
});

test("E4: dropped dependency and cyclic dependency via TaskChanged block work and open blocked needs_owner", () => {
  // Dropped dependency: card 2 depends on card 1 (dropped)
  const droppedView = makeView({
    card: makeCard({ id: 2, stage: "up_next" }),
    dependencies: [{ dependsOnCardId: 1, stage: "dropped" }],
  });
  const resDropped = apply(
    droppedView,
    { kind: "TaskChanged", cardId: 2, closed: false, dependencies: [1] },
    2_000,
    DEFAULT_POLICY,
  );
  assert.equal(want(droppedView, DEFAULT_POLICY).kind === "run", false, "E4: dropped dependency must block work");
  assert.ok(
    resDropped.changes.some((c) => c.kind === "open_needs_owner" && c.entryKind === "blocked") ||
      droppedView.card!.hold !== "none",
    "E4/section 5: dropped dependency should open a blocked needs_owner entry",
  );

  // Cycle: card 1 depends on 2, and TaskChanged tries to make card 2 depend on 1
  const cycleGraph = new Map<number, readonly number[]>([
    [1, [2]],
    [2, []],
  ]);
  const cycleView = makeView({
    card: makeCard({ id: 2, stage: "up_next" }),
    dependencies: [],
    dependencyGraph: cycleGraph,
  });
  const resCycle = apply(
    cycleView,
    { kind: "TaskChanged", cardId: 2, closed: false, dependencies: [1] },
    2_500,
    DEFAULT_POLICY,
  );
  assert.equal(
    resCycle.changes.some((c) => c.kind === "set_card_dependencies" && (c.add ?? []).includes(1)),
    false,
    "E4/DB-rule-12: cyclic dependency must be refused",
  );
  assert.ok(
    resCycle.changes.some((c) => c.kind === "open_needs_owner" && c.entryKind === "blocked"),
    "E4/section 5: cyclic dependency should open blocked needs_owner entry",
  );
});

test("E4: working retry is also blocked from work grant when an undone dependency exists", () => {
  const view = makeView({
    card: makeCard({ id: 2, stage: "working" }),
    runs: [makeRun({ id: 1, cardId: 2, kind: "work", attempt: 1, state: "failed", errorClass: "transient" })],
    dependencies: [{ dependsOnCardId: 1, stage: "review" }],
    membership: { batchCardId: 2, batchId: 1, cardId: 2, position: 1, state: "active", hasOpenRun: false },
  });
  const w = want(view, DEFAULT_POLICY);
  assert.notEqual(w.kind, "run", "E4: working retry must not grant work while a dependency is not done");
});

test("E4 (property): seeded random DAG sequences never grant work before all dependencies are done", () => {
  runSeededProperty("E4", { baseSeed: 404, runs: 25 }, (rng) => {
    const deps: Array<[number, number]> = [];
    // Strict topological edges i -> j where j < i (guaranteed acyclic)
    for (let card = 2; card <= 4; card++) {
      for (let dep = 1; dep < card; dep++) {
        if (rng.bool(0.5)) deps.push([card, dep]);
      }
    }
    const world = createWorld({
      cardCount: 4,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 2, reviewerSlots: 2 },
      ],
      batches: [{ parallelLimit: 4, state: "running", cardIds: [1, 2, 3, 4] }],
      dependencies: deps,
    });
    let now = 1_000;
    for (let step = 0; step < 70; step++) {
      now += rng.int(100, 30_000);
      const pass = runSchedulerPass(world, now, DEFAULT_POLICY);
      assertE4Grants(world, pass.assignResult.grants, `step=${step}`);
      const { target, fact } = pickRandomTargetAndFact(world, rng);
      applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
    }
  });
});

// E5: A review never runs on the server of the card's latest work or fix run --------------------------------

test("E5: review avoids the latest work server even when that server has more free reviewer slots", () => {
  const view = makeView({
    card: makeCard({ id: 1, stage: "review", prNumber: 7, headSha: "sha-1" }),
    runs: [makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, hostId: 1, state: "succeeded" })],
    membership: { batchCardId: 1, batchId: 1, cardId: 1, position: 0, state: "active", hasOpenRun: false },
  });
  const w = want(view, DEFAULT_POLICY);
  assert.equal(w.kind, "run");
  if (w.kind === "run") {
    assert.equal(w.runKind, "review");
    assert.equal(w.excludedHostId, 1, "E5: want() should exclude host 1");
  }

  // Give host 1 THREE free reviewer slots and host 2 only ONE, tempting the most-free-slots tie-breaker.
  const slots: SlotSnapshot[] = [
    makeSlot({ slotId: 1, hostId: 1, hostName: "alpha", role: "reviewer", slotNo: 1 }),
    makeSlot({ slotId: 2, hostId: 1, hostName: "alpha", role: "reviewer", slotNo: 2 }),
    makeSlot({ slotId: 3, hostId: 1, hostName: "alpha", role: "reviewer", slotNo: 3 }),
    makeSlot({ slotId: 4, hostId: 2, hostName: "beta", role: "reviewer", slotNo: 1 }),
  ];
  const batches = [makeBatch({ id: 1, state: "running", parallelLimit: 2, unfinishedCardCount: 1 })];
  const out = assign([w], slots, batches, DEFAULT_POLICY);
  assert.equal(out.grants.length, 1);
  assert.equal(out.grants[0]!.hostId, 2, "E5: review must run on beta (host 2), not alpha (host 1)");
});

test("E5: review returns CannotPlace when the only enabled reviewer server is the latest work/fix host", () => {
  const w = makeRunWant({ cardId: 1, runKind: "review", excludedHostId: 1 });
  const slots: SlotSnapshot[] = [
    makeSlot({ slotId: 1, hostId: 1, hostName: "alpha", role: "reviewer", hostEnabled: true }),
    makeSlot({ slotId: 2, hostId: 2, hostName: "beta", role: "reviewer", hostEnabled: false }),
    makeSlot({ slotId: 3, hostId: 2, hostName: "beta", role: "worker", hostEnabled: true }),
  ];
  const batches = [makeBatch({ id: 1, state: "running", parallelLimit: 2, unfinishedCardCount: 1 })];

  const out = assign([w], slots, batches, DEFAULT_POLICY);
  assert.equal(out.grants.length, 0, "E5: must never grant review on excluded host");
  assert.equal(out.cannotPlace.length, 1, "E5: impossible review placement must be reported as CannotPlace");
  assert.equal(out.cannotPlace[0]!.cardId, 1);
});

test("E5: after fix succeeds on a different host (even with backwards clock), review excludes the fix host", () => {
  // Work ran on host 1 at timestamp 50_000; fix ran later (id=3) on host 2 at timestamp 10_000 (clock jumped back!).
  const view = makeView({
    card: makeCard({ id: 1, stage: "review", prNumber: 7, headSha: "sha-2" }),
    runs: [
      makeRun({ id: 1, cardId: 1, kind: "work", attempt: 1, hostId: 1, state: "succeeded", startedAt: 50_000, endedAt: 55_000 }),
      makeRun({ id: 2, cardId: 1, kind: "review", attempt: 1, hostId: 2, state: "succeeded", startedAt: 60_000, endedAt: 61_000 }),
      makeRun({ id: 3, cardId: 1, kind: "fix", attempt: 1, hostId: 2, state: "succeeded", startedAt: 10_000, endedAt: 11_000 }),
    ],
    membership: { batchCardId: 1, batchId: 1, cardId: 1, position: 0, state: "active", hasOpenRun: false },
  });
  const w = want(view, DEFAULT_POLICY);
  assert.equal(w.kind, "run");

  // Only host 1 and host 2 exist; host 2 has more free reviewer slots, yet host 2 MUST be excluded now (host 1 allowed).
  const slots: SlotSnapshot[] = [
    makeSlot({ slotId: 1, hostId: 1, hostName: "alpha", role: "reviewer", slotNo: 1 }),
    makeSlot({ slotId: 2, hostId: 2, hostName: "beta", role: "reviewer", slotNo: 1 }),
    makeSlot({ slotId: 3, hostId: 2, hostName: "beta", role: "reviewer", slotNo: 2 }),
  ];
  const batches = [makeBatch({ id: 1, state: "running", parallelLimit: 2, unfinishedCardCount: 1 })];
  const out = assign([w], slots, batches, DEFAULT_POLICY);
  assert.equal(out.grants.length, 1);
  assert.equal(out.grants[0]!.hostId, 1, "E5: latest work/fix by run id is fix on host 2, so review must use host 1");
});

test("E5 (property): seeded random work/review/fix rounds with clock jumps never run review on latest work/fix host", () => {
  let reviews = 0;
  runSeededProperty("E5", { baseSeed: 505, runs: 25 }, (rng) => {
    const policy = makePolicy({ maxFixRounds: 5, maxAttempts: 5 });
    const world = createWorld({
      cardCount: 2,
      hosts: [
        { name: "alpha", workerSlots: 2, reviewerSlots: 2 },
        { name: "beta", workerSlots: 2, reviewerSlots: 2 },
        { name: "gamma", workerSlots: 1, reviewerSlots: 1 },
      ],
      batches: [{ parallelLimit: 2, state: "running", cardIds: [1, 2] }],
    });
    for (let step = 0; step < 80; step++) {
      // Deliberately jump clocks forward and backward to test sequence-based ordering
      const now = rng.int(1_000, 1_000_000);
      const pass = runSchedulerPass(world, now, policy);
      const grants = pass.assignResult.grants.filter((grant) => grant.runKind === "review");
      assertE5Grants(world, grants, policy, `step=${step}`);
      reviews += grants.length;
      const { target, fact } = pickRandomTargetAndFact(world, rng, { allowHostToggle: true });
      applyFactToWorld(world, target, fact, now, policy);
      if (target.kind !== "card" || fact.kind !== "RunReported" || fact.result.kind === "review") continue;
      const card = world.cards.get(target.id)!;
      // Publish the commit just reported by a work or fix run. Random PR events can
      // still advance or close the PR once the engine has accepted that publication.
      if (!card.publication || world.runs.get(card.publication.runId)?.launchKey !== fact.launchKey) continue;
      const prNumber = fact.result.kind === "work" ? fact.result.prNumber : card.prNumber;
      if (prNumber === null) continue;
      applyFactToWorld(world, target, {
        kind: "PullRequestObserved", cardId: card.id, prNumber, state: "open", headSha: fact.result.headSha,
      }, now, policy);
    }
  });
  assert.ok(reviews > 0, "E5 must check at least one review placement");
});

// E6: The open runs of a batch never exceed its parallel_limit ----------------------------------------------

test("E6: assign enforces parallel_limit of 1 and 2 and isolates separate batches", () => {
  const wants = [
    makeRunWant({ cardId: 1, batchId: 1, position: 0 }),
    makeRunWant({ cardId: 2, batchId: 1, position: 1 }),
    makeRunWant({ cardId: 3, batchId: 1, position: 2 }),
    makeRunWant({ cardId: 4, batchId: 2, position: 0 }),
    makeRunWant({ cardId: 5, batchId: 2, position: 1 }),
  ];
  const slots = [1, 2, 3, 4, 5].map((n) => makeSlot({ slotId: n, hostId: 1, hostName: "alpha", role: "worker", slotNo: n }));
  const batches = [
    makeBatch({ id: 1, state: "running", parallelLimit: 1, openRunCount: 0, unfinishedCardCount: 3 }),
    makeBatch({ id: 2, state: "running", parallelLimit: 2, openRunCount: 0, unfinishedCardCount: 2 }),
  ];

  const out = assign(wants, slots, batches, DEFAULT_POLICY);
  const b1 = out.grants.filter((g) => g.cardId <= 3);
  const b2 = out.grants.filter((g) => g.cardId >= 4);
  assert.equal(b1.length, 1, "E6: batch 1 with parallel_limit=1 must get at most 1 grant");
  assert.equal(b2.length, 2, "E6: batch 2 with parallel_limit=2 should still get 2 grants");
});

test("E6: reserved, starting, running, unknown, and cancelling open runs all count toward parallel_limit", () => {
  for (const state of OPEN_RUN_STATES) {
    const world = createWorld({
      cardCount: 2,
      hosts: [{ name: "alpha", workerSlots: 2, reviewerSlots: 2 }],
      batches: [{ parallelLimit: 1, state: "running", cardIds: [1, 2] }],
    });
    // Put card 1 into an open run in `state`
    runSchedulerPass(world, 1_000, DEFAULT_POLICY);
    if (state === "starting") {
      applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_100, DEFAULT_POLICY);
    } else if (state === "running") {
      applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_100, DEFAULT_POLICY);
      applyFactToWorld(
        world,
        { kind: "card", id: 1 },
        { kind: "StartConfirmed", runId: 1, externalRef: "ext-1" },
        1_200,
        DEFAULT_POLICY,
      );
    } else if (state === "unknown") {
      applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartSending", runId: 1 }, 1_100, DEFAULT_POLICY);
      applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "StartUnclear", runId: 1 }, 1_200, DEFAULT_POLICY);
    }
    assert.equal(world.runs.get(1)!.state, state);

    const pass = runSchedulerPass(world, 1_500, DEFAULT_POLICY);
    assert.equal(
      pass.assignResult.grants.length,
      0,
      `E6: card 2 must not be granted while card 1 has open run in state=${state} (parallel_limit=1)`,
    );
    assertE6World(world, `state=${state}`);
  }

  // Cancelling run on a merged card STILL counts until CancelConfirmed closes it!
  const world = createWorld({
    cardCount: 2,
    hosts: [{ name: "alpha", workerSlots: 2, reviewerSlots: 2 }],
    batches: [{ parallelLimit: 1, state: "running", cardIds: [1, 2] }],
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
    { kind: "PullRequestObserved", cardId: 1, prNumber: 5, state: "merged", headSha: "sha-5" },
    1_300,
    DEFAULT_POLICY,
  );
  assert.equal(world.cards.get(1)!.stage, "done");
  assert.equal(openRunsForCard(world, 1).length, 1, "run 1 is still open awaiting CancelConfirmed");

  const passBeforeCancel = runSchedulerPass(world, 1_400, DEFAULT_POLICY);
  assert.equal(passBeforeCancel.assignResult.grants.length, 0, "E6: cancelling run still occupies parallel_limit=1");

  applyFactToWorld(world, { kind: "card", id: 1 }, { kind: "CancelConfirmed", runId: 1 }, 1_500, DEFAULT_POLICY);
  const passAfterCancel = runSchedulerPass(world, 1_600, DEFAULT_POLICY);
  assert.deepEqual(passAfterCancel.assignResult.grants.map((g) => g.cardId), [2]);
});

test("E6: batch already above a lowered parallel_limit receives zero new grants", () => {
  const wants = [makeRunWant({ cardId: 3, batchId: 1, position: 2 })];
  const slots = [makeSlot({ slotId: 1, hostId: 1, role: "worker" })];
  const batches = [makeBatch({ id: 1, state: "running", parallelLimit: 1, openRunCount: 2, unfinishedCardCount: 3 })];
  const out = assign(wants, slots, batches, DEFAULT_POLICY);
  assert.equal(out.grants.length, 0, "E6: must not grant when openRunCount >= parallelLimit");
});

test("E6 (property): seeded random multi-batch sequences never exceed parallel_limit", () => {
  runSeededProperty("E6", { baseSeed: 606, runs: 25 }, (rng) => {
    const lim1 = rng.int(1, 2);
    const lim2 = rng.int(1, 3);
    const world = createWorld({
      cardCount: 5,
      hosts: [
        { name: "alpha", workerSlots: 3, reviewerSlots: 3 },
        { name: "beta", workerSlots: 3, reviewerSlots: 3 },
      ],
      batches: [
        { parallelLimit: lim1, state: "running", cardIds: [1, 2, 3] },
        { parallelLimit: lim2, state: "running", cardIds: [4, 5] },
      ],
    });
    let now = 1_000;
    for (let step = 0; step < 70; step++) {
      now += rng.int(100, 60_000);
      runSchedulerPass(world, now, DEFAULT_POLICY);
      assertE6World(world, `step=${step}`);
      const { target, fact } = pickRandomTargetAndFact(world, rng);
      applyFactToWorld(world, target, fact, now, DEFAULT_POLICY);
      assertE6World(world, `post-fact step=${step}`);
    }
  });
});

// E7: Fix priority over work for worker slots and over review/work for the last place under batch limit -----

test("E7: grantable fix beats work for a worker slot regardless of position, order_key, id, or batch", () => {
  // Same batch: work has better position/orderKey/id, fix is last.
  const sameBatchWants: RunWant[] = [
    makeRunWant({ cardId: 1, runKind: "work", batchId: 1, position: 0, orderKey: 1 }),
    makeRunWant({ cardId: 9, runKind: "fix", batchId: 1, position: 9, orderKey: 999 }),
  ];
  const oneWorker = [makeSlot({ slotId: 1, hostId: 1, role: "worker" })];
  const outSame = assign(
    sameBatchWants,
    oneWorker,
    [makeBatch({ id: 1, state: "running", parallelLimit: 2, unfinishedCardCount: 2 })],
    DEFAULT_POLICY,
  );
  assert.equal(outSame.grants.length, 1);
  assert.equal(outSame.grants[0]!.cardId, 9, "E7: fix must beat work for the single worker slot");
  assert.equal(outSame.grants[0]!.runKind, "fix");

  // Cross-batch: batch 1 wants work, batch 2 wants fix; only 1 worker slot exists.
  const crossBatchWants: RunWant[] = [
    makeRunWant({ cardId: 1, runKind: "work", batchId: 1, position: 0, orderKey: 1 }),
    makeRunWant({ cardId: 2, runKind: "fix", batchId: 2, position: 10, orderKey: 500 }),
  ];
  const outCross = assign(
    crossBatchWants,
    oneWorker,
    [
      makeBatch({ id: 1, state: "running", parallelLimit: 2, unfinishedCardCount: 1 }),
      makeBatch({ id: 2, state: "running", parallelLimit: 2, unfinishedCardCount: 1 }),
    ],
    DEFAULT_POLICY,
  );
  assert.equal(outCross.grants.length, 1);
  assert.equal(outCross.grants[0]!.cardId, 2, "E7: cross-batch grantable fix must beat work for a worker slot");
});

test("E7: grantable fix wins the last place under a batch parallel_limit over both review and work", () => {
  const slots: SlotSnapshot[] = [
    makeSlot({ slotId: 1, hostId: 1, hostName: "alpha", role: "worker" }),
    makeSlot({ slotId: 2, hostId: 2, hostName: "beta", role: "reviewer" }),
  ];

  // Case A: parallel_limit = 1, 0 open runs -> 1 place left.
  const wantsA: RunWant[] = [
    makeRunWant({ cardId: 1, runKind: "review", batchId: 1, position: 0, excludedHostId: 1 }),
    makeRunWant({ cardId: 2, runKind: "work", batchId: 1, position: 1 }),
    makeRunWant({ cardId: 3, runKind: "fix", batchId: 1, position: 2 }),
  ];
  const outA = assign(
    wantsA,
    slots,
    [makeBatch({ id: 1, state: "running", parallelLimit: 1, openRunCount: 0, unfinishedCardCount: 3 })],
    DEFAULT_POLICY,
  );
  assert.equal(outA.grants.length, 1);
  assert.equal(outA.grants[0]!.cardId, 3, "E7: fix must take the single batch place ahead of review and work");

  // Case B: parallel_limit = 2, 1 open run -> 1 place left.
  const outB = assign(
    wantsA,
    slots,
    [makeBatch({ id: 1, state: "running", parallelLimit: 2, openRunCount: 1, unfinishedCardCount: 3 })],
    DEFAULT_POLICY,
  );
  assert.equal(outB.grants.length, 1);
  assert.equal(outB.grants[0]!.cardId, 3, "E7: fix must take the last remaining place under parallel_limit=2");

  // Case C: parallel_limit = 2, 0 open runs -> 2 places left -> fix AND review win (work waits).
  const outC = assign(
    wantsA,
    [...slots, makeSlot({ slotId: 3, hostId: 2, hostName: "beta", role: "worker" })],
    [makeBatch({ id: 1, state: "running", parallelLimit: 2, openRunCount: 0, unfinishedCardCount: 3 })],
    DEFAULT_POLICY,
  );
  assert.deepEqual(
    outC.grants.map((g) => g.runKind).sort(),
    ["fix", "review"],
    "E7: with 2 places available, fix and review beat work",
  );
});

test("E7: work or review may take a slot or batch place when competing fix is NOT grantable", () => {
  // Subcase 1: fix is pinned to host 1 whose worker slot is busy; host 2 has a free worker slot -> work can use host 2.
  const slots: SlotSnapshot[] = [
    makeSlot({ slotId: 1, hostId: 1, hostName: "alpha", role: "worker", leasedByRunId: 50 }),
    makeSlot({ slotId: 2, hostId: 2, hostName: "beta", role: "worker", leasedByRunId: null }),
    makeSlot({ slotId: 3, hostId: 2, hostName: "beta", role: "reviewer", leasedByRunId: null }),
  ];
  const wantsPinned: RunWant[] = [
    makeRunWant({ cardId: 1, runKind: "fix", batchId: 1, preferredHostId: 1, agentAlive: true }),
    makeRunWant({ cardId: 2, runKind: "work", batchId: 1, position: 1 }),
  ];
  const outPinned = assign(
    wantsPinned,
    slots,
    [makeBatch({ id: 1, state: "running", parallelLimit: 3, openRunCount: 1, unfinishedCardCount: 2 })],
    DEFAULT_POLICY,
  );
  assert.equal(outPinned.grants.length, 1);
  assert.equal(outPinned.grants[0]!.cardId, 2, "E7: work may use host 2 when fix is pinned to busy host 1");
  assert.equal(outPinned.grants[0]!.hostId, 2);

  // Subcase 2: no free worker slot at all, only a free reviewer slot -> review can take the last batch place.
  const onlyReviewerFree: SlotSnapshot[] = [
    makeSlot({ slotId: 1, hostId: 1, hostName: "alpha", role: "worker", leasedByRunId: 50 }),
    makeSlot({ slotId: 3, hostId: 2, hostName: "beta", role: "reviewer", leasedByRunId: null }),
  ];
  const wantsRev: RunWant[] = [
    makeRunWant({ cardId: 1, runKind: "fix", batchId: 1, position: 0 }),
    makeRunWant({ cardId: 2, runKind: "review", batchId: 1, position: 1, excludedHostId: 1 }),
  ];
  const outRev = assign(
    wantsRev,
    onlyReviewerFree,
    [makeBatch({ id: 1, state: "running", parallelLimit: 2, openRunCount: 1, unfinishedCardCount: 2 })],
    DEFAULT_POLICY,
  );
  assert.equal(outRev.grants.length, 1);
  assert.equal(outRev.grants[0]!.cardId, 2, "E7: review may take batch place when fix has no free worker slot");
});

test("E7: tie-breaking prefers position, order_key, card id, and server with most free slots then name", () => {
  // Server tie-breaking: beta has 2 free slots, alpha has 1 -> beta wins; then gamma vs alpha both 1 -> alpha wins by name.
  const slots: SlotSnapshot[] = [
    makeSlot({ slotId: 1, hostId: 1, hostName: "gamma", role: "worker", slotNo: 1 }),
    makeSlot({ slotId: 2, hostId: 2, hostName: "beta", role: "worker", slotNo: 1 }),
    makeSlot({ slotId: 3, hostId: 2, hostName: "beta", role: "worker", slotNo: 2 }),
    makeSlot({ slotId: 4, hostId: 3, hostName: "alpha", role: "worker", slotNo: 1 }),
  ];
  // Card tie-breaking: card 20 (pos 1, order 5) vs card 10 (pos 1, order 5) -> card 10 wins; card 30 (pos 0, order 99) wins first!
  const wants: RunWant[] = [
    makeRunWant({ cardId: 20, runKind: "work", batchId: 1, position: 1, orderKey: 5 }),
    makeRunWant({ cardId: 10, runKind: "work", batchId: 1, position: 1, orderKey: 5 }),
    makeRunWant({ cardId: 30, runKind: "work", batchId: 1, position: 0, orderKey: 99 }),
  ];
  const out = assign(
    wants,
    slots,
    [makeBatch({ id: 1, state: "running", parallelLimit: 2, openRunCount: 0, unfinishedCardCount: 3 })],
    DEFAULT_POLICY,
  );
  assert.equal(out.grants.length, 2);
  assert.equal(out.grants[0]!.cardId, 30, "lower position must win first");
  assert.equal(out.grants[0]!.hostId, 2, "host with most free slots (beta, 2) must be picked first");
  assert.equal(out.grants[1]!.cardId, 10, "lower card id breaks position+order_key tie");
  assert.equal(out.grants[1]!.hostId, 3, "when free counts tie at 1 (alpha, beta, gamma), alpha wins by name");
});

test("E7 (property): seeded random assign passes satisfy both clauses of E7", () => {
  runSeededProperty("E7", { baseSeed: 707, runs: 60 }, (rng) => {
    const batchCount = rng.int(1, 2);
    const batches = Array.from({ length: batchCount }, (_, i) => {
      const limit = rng.int(1, 3);
      const open = rng.int(0, limit);
      return makeBatch({
        id: i + 1,
        state: rng.bool(0.85) ? "running" : "paused",
        parallelLimit: limit,
        openRunCount: open,
        unfinishedCardCount: 4,
      });
    });

    const hostNames = ["alpha", "beta", "gamma"];
    const slots: SlotSnapshot[] = [];
    let slotId = 1;
    for (let h = 0; h < 3; h++) {
      const enabled = rng.bool(0.85);
      for (const role of ["worker", "reviewer"] as const) {
        const count = rng.int(0, 2);
        for (let s = 1; s <= count; s++) {
          slots.push(
            makeSlot({
              slotId: slotId++,
              hostId: h + 1,
              hostName: hostNames[h]!,
              hostEnabled: enabled,
              role,
              slotNo: s,
              retiredAt: rng.bool(0.1) ? 500 : null,
              leasedByRunId: rng.bool(0.25) ? 900 + slotId : null,
            }),
          );
        }
      }
    }

    const wantCount = rng.int(2, 8);
    const wants: RunWant[] = [];
    for (let i = 0; i < wantCount; i++) {
      const runKind = rng.pick(["fix", "review", "work"] as const);
      const batch = rng.pick(batches);
      const pinned = runKind === "fix" && rng.bool(0.35);
      wants.push(
        makeRunWant({
          cardId: i + 1,
          runKind,
          batchId: batch.id,
          batchState: batch.state,
          cardHold: rng.bool(0.15) ? "owner" : "none",
          position: rng.int(0, 5),
          orderKey: rng.int(0, 50),
          excludedHostId: runKind === "review" ? rng.int(1, 3) : null,
          preferredHostId: pinned ? rng.int(1, 3) : null,
          agentAlive: pinned,
        }),
      );
    }

    const result = assign(rng.shuffle(wants), rng.shuffle(slots), rng.shuffle(batches), DEFAULT_POLICY);
    assertE7Priority(wants, slots, batches, result);
  });
});
