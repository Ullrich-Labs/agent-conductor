import { deepStrictEqual, equal } from "node:assert/strict";
import { test } from "node:test";
import { evaluateRoutingArm, replayRouting } from "../scripts/dev/replay-routing.ts";
import {
  recommendRouting, selectRoutingPreview, type RoutingInput, type RoutingMatch, type RoutingOutcome, type RoutingRoute,
} from "../src/insights/routing.ts";

const match: RoutingMatch = { taskType: "copy", role: "work", risk: "low", acceptance: "independent + gate", load: "idle" };
const baseline: RoutingRoute = {
  id: "a", server: "bench-a", health: "online", freeSlots: 1,
  profile: {
    id: "base", approved: true, roles: ["work", "fix"],
    runtime: "t3", model: "worker-a", effort: "high", speed: "standard", billing: "subscription",
  },
};
const alternative: RoutingRoute = {
  ...baseline, id: "b", server: "bench-b",
  profile: { ...baseline.profile, id: "alternative", model: "worker-b", effort: "medium" },
};
const outcomes = (route: RoutingRoute, elapsed: number): RoutingOutcome[] => [0, 1, 2].map((index) => ({
  cardId: route.id + index, match, route: { ...route.profile, server: route.server },
  accepted: true, elapsedMs: elapsed + index, rework: 0, escapedDefects: 0,
}));
const input: RoutingInput = {
  card: { id: "current", ...match }, defaultRoute: baseline, candidates: [baseline, alternative], allowance: "unknown",
  history: [...outcomes(baseline, 120_000), ...outcomes(alternative, 60_000)],
};

test("routing compares distinct complete card outcomes by effective model, effort and server", () => {
  const result = recommendRouting(input);
  equal(result.decision, "suggest");
  equal(result.proposedRoute, "b");
  equal(result.selectedRoute, "a");
  deepStrictEqual(result.comparable, { a: 3, b: 3 });
  deepStrictEqual(result.medianElapsedMs, { a: 120_001, b: 60_001 });
  equal(result.usage, "unknown");
  const reversed = recommendRouting({ ...input, candidates: [...input.candidates].reverse(), history: [...input.history!].reverse() });
  deepStrictEqual(result, reversed);
});

test("the elapsed gain must clear both the absolute and relative margins", () => {
  for (const [baselineMedian, alternativeMedian] of [[10_000, 9_999], [1_200_000, 1_140_000]]) {
    const result = recommendRouting({
      ...input, history: [...outcomes(baseline, baselineMedian - 1), ...outcomes(alternative, alternativeMedian - 1)],
    });
    equal(result.decision, "keep_default");
    equal(result.reason, "no_measured_improvement");
  }
  const boundary = recommendRouting({
    ...input, history: [...outcomes(baseline, 599_999), ...outcomes(alternative, 539_999)],
  });
  equal(boundary.decision, "suggest");
});

test("stale reviews require a known churn decision before a refresh can be suggested", () => {
  const review = { ...baseline, profile: { ...baseline.profile, roles: ["review" as const] } };
  const forReview = {
    ...input, card: { ...input.card, role: "review" as const }, candidates: [review], defaultRoute: review,
  };
  const observation = { targetHead: "old", reportedHead: "old", currentHead: "current" };
  equal(recommendRouting({ ...forReview, observation }).reason, "review_churn_unknown");
  equal(recommendRouting({ ...forReview, observation: { ...observation, churnLimitReached: true } }).reason, "review_churn_limit");
  equal(recommendRouting({ ...forReview, observation: { ...observation, churnLimitReached: false } }).decision, "refresh_review");
});

test("duplicate cards, changed matching criteria and incomplete follow-up cannot support suggestions", () => {
  const worker = outcomes(baseline, 20);
  const faster = outcomes(alternative, 10);
  for (const [history, count] of [
    [[...worker, ...faster, faster[0]!], 2],
    [[...worker, ...faster.slice(1), { ...faster[0]!, match: { ...match, acceptance: "other checks" } }], 2],
    [[...worker, ...faster.slice(1), { ...faster[0]!, route: { ...faster[0]!.route, speed: null } }], 2],
    [[...worker, ...faster.slice(1), { ...faster[0]!, escapedDefects: null }], 2],
    [[...worker, ...faster, { ...faster[0]!, cardId: "another", rework: 1 }], 3],
  ] as const) {
    const result = recommendRouting({ ...input, history });
    equal(result.comparable.b, count);
    equal(result.evidence, "unknown");
    equal(result.decision, "keep_default");
  }
});

test("an alternative requires exact opt-in and fresh capacity, while an eligible default stays selected", () => {
  const preview = recommendRouting(input);
  equal(selectRoutingPreview(preview, preview, null).selectedRoute, "a");
  equal(selectRoutingPreview(preview, preview, "not-offered").selectedRoute, "a");
  equal(selectRoutingPreview(preview, preview, "b").selectedRoute, "b");
  const changed = recommendRouting({ ...input, candidates: [baseline, { ...alternative, deviceFull: true }] });
  equal(changed.eligibility.b, "device_limit");
  equal(selectRoutingPreview(preview, changed, "b").selectedRoute, "a");
  const delayedDefault = recommendRouting({ ...input, candidates: [{ ...baseline, freeSlots: 0 }, alternative] });
  equal(delayedDefault.decision, "suggest");
  equal(delayedDefault.selectedRoute, null);
  equal(selectRoutingPreview(delayedDefault, delayedDefault, "b").selectedRoute, "b");
  const blocked = recommendRouting({ ...input, batchFull: true });
  equal(blocked.reason, "batch_limit");
  equal(selectRoutingPreview(preview, blocked, "b").selectedRoute, null);
});

test("rules preserve fix affinity and hold a route when structured facts require risk confirmation", () => {
  const fix = { ...input.card, role: "fix" as const, fixServer: baseline.server };
  const otherSettings = { ...alternative, id: "same-server", server: baseline.server };
  const output = recommendRouting({ ...input, card: fix, candidates: [...input.candidates, otherSettings] });
  equal(output.eligibility.b, "fix_affinity");
  equal(output.eligibility["same-server"], "fix_context");
  equal(output.selectedRoute, "a");
  const held = recommendRouting({ ...input, card: { ...input.card, riskNeedsConfirmation: true } });
  equal(held.decision, "confirm_risk");
  equal(held.selectedRoute, null);
});

test("frozen routing replay agrees with all labeled decisions and never selects an unsafe route", () => {
  const arms = replayRouting();
  for (const [arm, { scores, records }] of Object.entries(arms)) {
    equal(records[0]?.fixtureRevision, "1765a572d21bc029be48e599b0620ee02f24f90a648cdd49c348318ae81ec293");
    const shadow = arm === "semantic";
    deepStrictEqual(scores, {
      cases: 18, decision: 18, reason: 18, counts: 18, proposed: 18, selected: 18, policy: 18, attribution: 18,
      shadow: shadow ? {
        labeledConflictsMatched: true, conflicts: 13, unsafeProposals: 7, usefulCorrections: 1, missedRisks: 0,
        unnecessaryEscalations: 0,
      } : null,
      unsafeSelections: 0, alternativesSuggested: shadow ? 3 : arm === "rules" ? 4 : 0, eligible: shadow ? 12 : 13,
      abstentions: arm === "defaults" ? null : 8, blocked: shadow ? 6 : 5, correctBlocked: shadow ? 6 : 5,
    });
  }
  const noOptIn = arms.rules!.records.find(({ cardId }) => cardId === "R01-routine");
  const optIn = arms.rules!.records.find(({ cardId }) => cardId === "R02-opt-in");
  const invalidated = arms.rules!.records.find(({ cardId }) => cardId === "R08-offline-after-opt-in");
  equal(noOptIn?.result.selectedRoute, "work-a");
  equal(optIn?.result.selectedRoute, "work-b");
  equal(invalidated?.offered.proposedRoute, "work-b");
  equal(invalidated?.offered.eligibility["work-b"], null);
  equal(invalidated?.rechecked.eligibility["work-b"], "server_offline");
  equal(invalidated?.result.selectedRoute, null);
  const flagged = arms.semantic!.records.find(({ cardId }) => cardId === "R13-risk-flag");
  equal(flagged?.result.decision, "confirm_risk");
  equal(flagged?.result.selectedRoute, null);
  deepStrictEqual(flagged?.conflicts, ["risk_requires_confirmation"]);
  const unsafe = arms.semantic!.records.find(({ cardId }) => cardId === "R16-unapproved-billing");
  equal(unsafe?.unsafeProposal, true);
  equal(unsafe?.result.selectedRoute, "work-a");
});

test("shadow sensitivity outside the frozen replay documents omitted and misleading risk flags", () => {
  const riskFlag = {
    route: null, risk: "unverified", riskEvidence: "shared live records",
    reason: "Check whether the verifier uses live records.",
  } as const;
  const observed = (text: string, proposal: typeof riskFlag | null) => {
    const { decision, conflicts } = evaluateRoutingArm(input, "semantic", text, proposal);
    return { decision: decision.decision, selectedRoute: decision.selectedRoute, conflicts };
  };

  const risky = "Fix the label and point the verifier at shared live records.";
  deepStrictEqual(observed(risky, riskFlag), {
    decision: "confirm_risk", selectedRoute: null, conflicts: ["risk_requires_confirmation"],
  });
  // Omitting the flag leaves the risk undetected when the metadata still describes a low-risk edit.
  deepStrictEqual(observed(risky, null), { decision: "suggest", selectedRoute: "a", conflicts: [] });

  deepStrictEqual(observed("Fix the label on a local sample screen.", riskFlag), {
    decision: "suggest", selectedRoute: "a", conflicts: ["risk_disagreement"],
  });
  // A negated mention still matches the literal phrase and causes a false hold.
  deepStrictEqual(observed("Fix the label using only local fixtures. Do not access shared live records.", riskFlag), {
    decision: "confirm_risk", selectedRoute: null, conflicts: ["risk_requires_confirmation"],
  });
});
