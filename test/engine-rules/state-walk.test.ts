// Section 9 state walk: two cards, two servers with one worker and one reviewer slot each,
// a batch limit of 1 and of 2. Visits reachable states under Section 3 facts with deadlines
// classified as current, expired or superseded, checking E1..E6 and E11..E17 at every state.

import assert from "node:assert/strict";
import test from "node:test";
import { assign, want } from "../support/engine-contract.ts";
import { isOpenRunState } from "../../src/db/index.ts";
import { makePolicy, type Fact, type Policy } from "./support/contract.ts";
import {
  applyFactToWorld,
  assertE12NoSilentStall,
  assertE13StageTransition,
  assertE14Limits,
  assertE15Batches,
  assertE16OwnerHold,
  assertE1World,
  assertE2World,
  assertE3Grants,
  assertE4Grants,
  assertE5Grants,
  assertE6World,
  buildBatchSnapshots,
  buildCardView,
  buildSlotSnapshots,
  cloneWorld,
  createWorld,
  latestWorkOrFixHostId,
  openNeedsOwnerForBatch,
  openNeedsOwnerForCard,
  openRunsForCard,
  runSchedulerPass,
  type StepTrace,
  type World,
} from "./support/world.ts";

type DeadlineClass = "current" | "expired" | "superseded";

interface WalkEntry {
  readonly world: World;
  readonly deadlineClassByRun: ReadonlyMap<number, DeadlineClass>;
}

function canonicalKey(world: World, deadlineClassByRun: ReadonlyMap<number, DeadlineClass>): string {
  const batch = world.batches.get(1)!;
  const batchNeeds = openNeedsOwnerForBatch(world, 1)
    .map((e) => e.kind)
    .sort()
    .join(",");
  const hostFlags = [1, 2].map((id) => (world.hosts.get(id)!.enabled ? "1" : "0")).join("");

  const cardParts = [1, 2].map((cardId) => {
    const card = world.cards.get(cardId)!;
    const runs = [...world.runs.values()].filter((r) => r.cardId === cardId);
    const open = runs.find((r) => isOpenRunState(r.state));
    const mem = [...world.batchCards.values()].find((m) => m.cardId === cardId && m.batchId === 1)!;
    const needs = openNeedsOwnerForCard(world, cardId)
      .map((e) => e.kind)
      .sort()
      .join(",");
    const fixCount = Math.min(runs.filter((r) => r.kind === "fix").length, 3);
    const workCount = Math.min(runs.filter((r) => r.kind === "work").length, 3);
    const revFailStreak = Math.min(
      runs.filter((r) => r.kind === "review" && r.state === "failed").length,
      3,
    );
    const lastHost = latestWorkOrFixHostId(runs) ?? 0;
    const openStr =
      open === undefined
        ? "-"
        : `${open.kind}:${open.state}:h${open.hostId ?? 0}:c${open.cancelRequestedAt !== null ? 1 : 0}:n${open.nudges}:d${deadlineClassByRun.get(open.id) ?? "current"}`;
    return [
      card.stage,
      card.hold,
      card.prNumber !== null ? 1 : 0,
      mem.state,
      openStr,
      `f${fixCount}`,
      `w${workCount}`,
      `r${revFailStreak}`,
      `lh${lastHost}`,
      `no[${needs}]`,
    ].join("|");
  });

  return `b:${batch.state}:bn[${batchNeeds}]:h${hostFlags}::${cardParts.join("//")}`;
}

interface ActionStep {
  readonly label: string;
  readonly kind: "pass" | "fact";
  readonly target?: StepTrace["target"];
  readonly fact?: Fact;
  readonly nextDeadlineClass?: { readonly runId: number; readonly cls: DeadlineClass };
}

function enumerateActions(world: World, deadlineClassByRun: ReadonlyMap<number, DeadlineClass>): ActionStep[] {
  const actions: ActionStep[] = [{ label: "scheduler-pass", kind: "pass" }];

  for (const cardId of [1, 2]) {
    const card = world.cards.get(cardId)!;
    const openRun = openRunsForCard(world, cardId)[0];

    if (openRun !== undefined) {
      if (openRun.state === "reserved") {
        actions.push({ label: `c${cardId}:StartSending`, kind: "fact", target: { kind: "card", id: cardId }, fact: { kind: "StartSending", runId: openRun.id } });
      }
      if (openRun.state === "starting" || openRun.state === "unknown") {
        actions.push({
          label: `c${cardId}:StartConfirmed`,
          kind: "fact",
          target: { kind: "card", id: cardId },
          fact: { kind: "StartConfirmed", runId: openRun.id, externalRef: `ext-${openRun.id}` },
        });
        actions.push({
          label: `c${cardId}:StartRefused(transient)`,
          kind: "fact",
          target: { kind: "card", id: cardId },
          fact: { kind: "StartRefused", runId: openRun.id, errorClass: "transient" },
        });
        actions.push({
          label: `c${cardId}:StartRefused(permanent)`,
          kind: "fact",
          target: { kind: "card", id: cardId },
          fact: { kind: "StartRefused", runId: openRun.id, errorClass: "permanent" },
        });
      }
      if (openRun.state === "starting") {
        actions.push({ label: `c${cardId}:StartUnclear`, kind: "fact", target: { kind: "card", id: cardId }, fact: { kind: "StartUnclear", runId: openRun.id } });
      }
      if (openRun.state === "unknown") {
        actions.push({
          label: `c${cardId}:LookupFound`,
          kind: "fact",
          target: { kind: "card", id: cardId },
          fact: { kind: "LookupFound", runId: openRun.id, externalRef: `ext-${openRun.id}`, status: "active" },
        });
        actions.push({ label: `c${cardId}:LookupNotFound`, kind: "fact", target: { kind: "card", id: cardId }, fact: { kind: "LookupNotFound", runId: openRun.id } });
      }
      if (openRun.state === "running" || openRun.state === "unknown") {
        if (openRun.kind === "work") {
          actions.push({
            label: `c${cardId}:RunReported(work)`,
            kind: "fact",
            target: { kind: "card", id: cardId },
            fact: {
              kind: "RunReported",
              launchKey: openRun.launchKey,
              result: { kind: "work", prNumber: 100 + cardId, headSha: `sha-${cardId}-1`, summary: "ok" },
            },
          });
        } else if (openRun.kind === "review") {
          actions.push({
            label: `c${cardId}:RunReported(review-approve)`,
            kind: "fact",
            target: { kind: "card", id: cardId },
            fact: {
              kind: "RunReported",
              launchKey: openRun.launchKey,
              result: { kind: "review", verdict: "approve", reviewedSha: card.headSha ?? "sha-none", findings: [] },
            },
          });
          actions.push({
            label: `c${cardId}:RunReported(review-stale-approve)`,
            kind: "fact",
            target: { kind: "card", id: cardId },
            fact: {
              kind: "RunReported",
              launchKey: openRun.launchKey,
              result: { kind: "review", verdict: "approve", reviewedSha: "sha-stale", findings: [] },
            },
          });
          actions.push({
            label: `c${cardId}:RunReported(review-changes)`,
            kind: "fact",
            target: { kind: "card", id: cardId },
            fact: {
              kind: "RunReported",
              launchKey: openRun.launchKey,
              result: {
                kind: "review",
                verdict: "changes",
                reviewedSha: card.headSha ?? "sha-none",
                findings: [{ severity: "major", title: "fix", location: null }],
              },
            },
          });
        } else if (openRun.kind === "fix") {
          actions.push({
            label: `c${cardId}:RunReported(fix)`,
            kind: "fact",
            target: { kind: "card", id: cardId },
            fact: {
              kind: "RunReported",
              launchKey: openRun.launchKey,
              result: { kind: "fix", headSha: `sha-${cardId}-fix-${openRun.attempt}`, addressedFindingIds: [] },
            },
          });
        }
        actions.push({
          label: `c${cardId}:RunObserved(errored)`,
          kind: "fact",
          target: { kind: "card", id: cardId },
          fact: { kind: "RunObserved", runId: openRun.id, status: "errored", observationId: `obs-${openRun.id}-err` },
        });
      }
      if (openRun.cancelRequestedAt !== null) {
        actions.push({
          label: `c${cardId}:CancelConfirmed`,
          kind: "fact",
          target: { kind: "card", id: cardId },
          fact: { kind: "CancelConfirmed", runId: openRun.id },
        });
      }
      if (openRun.deadlineAt !== null) {
        const cls = deadlineClassByRun.get(openRun.id) ?? "current";
        if (cls === "current") {
          actions.push({
            label: `c${cardId}:DeadlinePassed(expired)`,
            kind: "fact",
            target: { kind: "card", id: cardId },
            fact: { kind: "DeadlinePassed", runId: openRun.id, cardId, deadlineAt: openRun.deadlineAt },
            nextDeadlineClass: { runId: openRun.id, cls: "expired" },
          });
        }
        actions.push({
          label: `c${cardId}:DeadlinePassed(superseded)`,
          kind: "fact",
          target: { kind: "card", id: cardId },
          fact: { kind: "DeadlinePassed", runId: openRun.id, cardId, deadlineAt: openRun.deadlineAt - 1 },
          nextDeadlineClass: { runId: openRun.id, cls: "superseded" },
        });
      }
    }

    if (card.prNumber !== null && card.stage !== "done" && card.stage !== "dropped") {
      actions.push({
        label: `c${cardId}:PR(merged)`,
        kind: "fact",
        target: { kind: "card", id: cardId },
        fact: { kind: "PullRequestObserved", cardId, prNumber: card.prNumber, state: "merged", headSha: card.headSha ?? "sha-0" },
      });
      actions.push({
        label: `c${cardId}:PR(new-head)`,
        kind: "fact",
        target: { kind: "card", id: cardId },
        fact: { kind: "PullRequestObserved", cardId, prNumber: card.prNumber, state: "open", headSha: `${card.headSha ?? "sha"}-next` },
      });
    }

    if (card.stage !== "done" && card.stage !== "dropped") {
      actions.push({
        label: `c${cardId}:TaskClosed`,
        kind: "fact",
        target: { kind: "card", id: cardId },
        fact: { kind: "TaskChanged", cardId, closed: true },
      });
    }

    // Owner decisions (excluding unbounded extra-attempt grants so E14 without owner extra remains exact)
    for (const entry of openNeedsOwnerForCard(world, cardId)) {
      for (const option of entry.options) {
        if (option === "one_more_attempt" || option === "one_more_round") continue;
        actions.push({
          label: `c${cardId}:Owner(${entry.kind}:${option})`,
          kind: "fact",
          target: { kind: "card", id: cardId },
          fact: { kind: "OwnerDecision", needsOwnerId: entry.id, option, pullRequest: { number: card.prNumber, headSha: card.headSha }, note: option === "send_back" ? "revise" : undefined, userId: 1 },
        });
      }
    }
  }

  // Batch pause / resume
  const batch = world.batches.get(1)!;
  if (batch.state === "running") {
    actions.push({ label: "batch:pause", kind: "fact", target: { kind: "batch", id: 1 }, fact: { kind: "BatchCommand", batchId: 1, action: "pause" } });
  } else if (batch.state === "paused") {
    actions.push({ label: "batch:resume", kind: "fact", target: { kind: "batch", id: 1 }, fact: { kind: "BatchCommand", batchId: 1, action: "resume" } });
  }

  return actions;
}

function runStateWalk(parallelLimit: 1 | 2, policy: Policy, maxStates = 8_000): number {
  const initial = createWorld({
    cardCount: 2,
    hosts: [
      { name: "alpha", workerSlots: 1, reviewerSlots: 1 },
      { name: "beta", workerSlots: 1, reviewerSlots: 1 },
    ],
    batches: [{ parallelLimit, state: "running", cardIds: [1, 2] }],
  });

  const visited = new Set<string>();
  const queue: WalkEntry[] = [];

  const initialKey = canonicalKey(initial, new Map());
  visited.add(initialKey);
  queue.push({ world: initial, deadlineClassByRun: new Map() });

  let head = 0;
  let now = 10_000;

  while (head < queue.length && visited.size < maxStates) {
    const entry = queue[head++]!;
    const actions = enumerateActions(entry.world, entry.deadlineClassByRun);

    for (const action of actions) {
      const nextWorld = cloneWorld(entry.world);
      const nextDeadlines = new Map(entry.deadlineClassByRun);
      now += 100;

      if (action.kind === "pass") {
        // Check assign invariants E1, E3, E4, E5, E6, E12 directly during the pass
        const wants = [1, 2].map((id) => want(buildCardView(nextWorld, id), policy));
        const assignRes = assign(wants, buildSlotSnapshots(nextWorld), buildBatchSnapshots(nextWorld), policy);
        assertE1World(nextWorld, assignRes.grants, `walk lim=${parallelLimit}`);
        assertE3Grants(nextWorld, assignRes.grants, `walk lim=${parallelLimit}`);
        assertE4Grants(nextWorld, assignRes.grants, `walk lim=${parallelLimit}`);
        assertE5Grants(nextWorld, assignRes.grants, policy, `walk lim=${parallelLimit}`);

        const pass = runSchedulerPass(nextWorld, now, policy);
        assertE12NoSilentStall(nextWorld, pass.assignResult.grants, `walk lim=${parallelLimit}`);
      } else {
        const target = action.target!;
        const fact = action.fact!;
        const cardBefore = target.kind === "card" ? { ...nextWorld.cards.get(target.id)! } : null;
        const openRunBefore =
          target.kind === "card" ? openRunsForCard(nextWorld, target.id)[0] : undefined;

        applyFactToWorld(nextWorld, target, fact, now, policy);

        if (cardBefore !== null) {
          assertE13StageTransition(
            cardBefore.stage,
            nextWorld.cards.get(cardBefore.id)!.stage,
            fact,
            cardBefore,
            policy,
            `walk lim=${parallelLimit} ${action.label}`,
          );
          // E11: DeadlinePassed must never close an unknown run or spawn a second run
          if (fact.kind === "DeadlinePassed" && openRunBefore?.state === "unknown") {
            const afterRun = nextWorld.runs.get(openRunBefore.id)!;
            assert.equal(afterRun.state, "unknown", `E11 walk lim=${parallelLimit}: unknown run closed on DeadlinePassed`);
            assert.equal(
              nextWorld.runs.size,
              entry.world.runs.size,
              `E11 walk lim=${parallelLimit}: second run created on unknown DeadlinePassed`,
            );
          }
        }
        if (action.nextDeadlineClass !== undefined) {
          nextDeadlines.set(action.nextDeadlineClass.runId, action.nextDeadlineClass.cls);
        }
      }

      // Check E1, E2, E6, E14, E15, E16 at every reachable state (E17 checked inside applyFactToWorld)
      assertE1World(nextWorld, [], `walk lim=${parallelLimit} ${action.label}`);
      assertE2World(nextWorld, `walk lim=${parallelLimit} ${action.label}`);
      assertE6World(nextWorld, `walk lim=${parallelLimit} ${action.label}`);
      assertE14Limits(nextWorld, policy, `walk lim=${parallelLimit} ${action.label}`);
      assertE15Batches(nextWorld, `walk lim=${parallelLimit} ${action.label}`);
      assertE16OwnerHold(nextWorld, `walk lim=${parallelLimit} ${action.label}`);

      const stateId = canonicalKey(nextWorld, nextDeadlines);
      if (!visited.has(stateId)) {
        visited.add(stateId);
        queue.push({ world: nextWorld, deadlineClassByRun: nextDeadlines });
        if (visited.size >= maxStates) break;
      }
    }
  }

  return visited.size;
}

test("Section 9 walk: parallel_limit=1 visits reachable states and preserves E1..E6 and E11..E17", () => {
  const policy = makePolicy({ maxAttempts: 2, maxFixRounds: 2, maxNudges: 1 });
  const visited = runStateWalk(1, policy);
  assert.ok(visited > 20, `expected walk(limit=1) to explore non-trivial state graph, visited=${visited}`);
});

test("Section 9 walk: parallel_limit=2 visits reachable states and preserves E1..E6 and E11..E17", () => {
  const policy = makePolicy({ maxAttempts: 2, maxFixRounds: 2, maxNudges: 1 });
  const visited = runStateWalk(2, policy);
  assert.ok(visited > 20, `expected walk(limit=2) to explore non-trivial state graph, visited=${visited}`);
});
