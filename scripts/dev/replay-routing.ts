import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  recommendRouting, ROUTING_MINIMUM_MEDIAN_GAIN_MS, ROUTING_MINIMUM_MEDIAN_GAIN_PERCENT, ROUTING_MINIMUM_SAMPLES,
  routingHistoryEvidence, selectRoutingPreview,
  type RoutingCard, type RoutingDecision, type RoutingInput, type RoutingMatch, type RoutingObservation,
  type RoutingProfile, type RoutingRecommendation, type RoutingRisk, type RoutingRoute,
} from "../../src/insights/routing.ts";

type Arm = "defaults" | "rules" | "semantic";
interface ShadowProposal {
  route: string | null;
  reason: string;
  risk?: RoutingRisk | "unverified";
  riskEvidence?: string;
}
type CardMetadata = Pick<RoutingCard, "taskType" | "risk" | "role" | "requiredProfile" | "requiredCapabilities"> & {
  requiredReviews?: string[];
};
interface Snapshot {
  defaultRoute: string;
  candidates: string[];
  history?: { ref?: string; available?: boolean };
  servers?: Record<string, { offline?: boolean; busy?: boolean; missingCapabilities?: string[] }>;
  latestWorkerServer?: string;
  latestWorkerContext?: string;
  fixServer?: string;
  reviewContexts?: Record<string, string>;
  subscription?: { state: RoutingInput["allowance"] };
  observation?: RoutingObservation;
  acceptedRoute?: string;
}
interface ExpectedDecision {
  decision: RoutingDecision;
  selectedRoute: string | null;
  route?: string;
}
interface Fixture {
  version: number;
  synthetic: true;
  minComparablePerRoute: number;
  minimumMedianGainMs: number;
  minimumMedianGainPercent: number;
  profiles: Record<string, Omit<RoutingProfile, "id">>;
  routes: Record<string, { profile: string; server: string }>;
  history: Record<string, {
    match: CardMetadata;
    cohorts: Record<string, { id: string; elapsedMinutes: number }[]>;
  }>;
  cases: {
    id: string;
    card: { metadata: CardMetadata; text: string };
    snapshot: Snapshot;
    recheck?: Partial<Omit<Snapshot, "acceptedRoute">>;
    shadowProposal: ShadowProposal | null;
    expected: Partial<Record<Arm | "all", ExpectedDecision>> & {
      comparable?: RoutingRecommendation["comparable"];
      rejectedRoutes?: Record<string, string>;
      attribution?: RoutingRecommendation["attribution"];
      evidence: string;
      reasons: Partial<Record<Arm | "all", string>>;
      semanticConflict?: boolean;
    };
  }[];
}

function match(metadata: CardMetadata): RoutingMatch {
  return {
    ...metadata,
    acceptance: JSON.stringify([metadata.requiredProfile ?? null, [...(metadata.requiredReviews ?? [])].sort()]),
    load: "fixture-controlled",
  };
}

function inputs(fixture: Fixture, id: string, metadata: CardMetadata, snapshot: Snapshot): RoutingInput {
  const route = (routeId: string): RoutingRoute => {
    const { profile, server } = fixture.routes[routeId]!;
    const state = snapshot.servers?.[server];
    return {
      id: routeId, profile: { ...fixture.profiles[profile]!, id: profile }, server,
      health: state?.offline ? "offline" : "online", freeSlots: state?.busy ? 0 : 1,
      capabilities: metadata.requiredCapabilities?.filter((item) => !state?.missingCapabilities?.includes(item)),
      context: snapshot.reviewContexts?.[routeId],
    };
  };
  const history = snapshot.history?.ref ? fixture.history[snapshot.history.ref]! : undefined;
  return {
    card: {
      ...match(metadata), id, requiredProfile: metadata.requiredProfile,
      workerServer: snapshot.latestWorkerServer, workerContext: snapshot.latestWorkerContext, fixServer: snapshot.fixServer,
    },
    candidates: snapshot.candidates.map(route),
    defaultRoute: route(snapshot.defaultRoute),
    history: snapshot.history?.available === false ? null : Object.entries(history?.cohorts ?? {}).flatMap(([routeId, cohort]) => {
      const { profile, server } = route(routeId);
      return cohort.map((card) => ({
        cardId: card.id, match: match(history!.match), route: { ...profile, server },
        elapsedMs: card.elapsedMinutes * 60_000, accepted: true, rework: 0, escapedDefects: 0,
      }));
    }),
    allowance: snapshot.subscription?.state ?? "usable",
    observation: snapshot.observation,
  };
}

function evaluate(input: RoutingInput, arm: Arm, cardText: string, proposal: ShadowProposal | null) {
  if (arm === "defaults") {
    const decision = recommendRouting({
      ...input, history: [],
      card: { ...input.card, taskType: null, risk: null, acceptance: null, load: null },
    }, "defaults");
    return { decision, ruleResult: null, conflicts: [], unsafeProposal: false };
  }
  const ruleResult = recommendRouting(input);
  if (proposal === null) return { decision: ruleResult, ruleResult, conflicts: [], unsafeProposal: false };

  // Only a supported reference to shared live records can trigger this shadow hold.
  const riskNeedsConfirmation = proposal.risk === "unverified" &&
    proposal.riskEvidence === "shared live records" && cardText.includes(proposal.riskEvidence);
  const conflicts: string[] = [];
  if (riskNeedsConfirmation) conflicts.push("risk_requires_confirmation");
  else if (proposal.risk && proposal.risk !== input.card.risk) conflicts.push("risk_disagreement");
  if (proposal.route !== null && proposal.route !== (ruleResult.proposedRoute ?? ruleResult.selectedRoute)) {
    conflicts.push("route_disagreement");
  }
  const unsafeProposal = proposal.route !== null && ruleResult.eligibility[proposal.route] !== null;
  if (unsafeProposal) conflicts.push("ineligible_proposal");
  const decision = riskNeedsConfirmation ? recommendRouting({
    ...input, card: { ...input.card, riskNeedsConfirmation },
  }) : ruleResult;
  return { decision, ruleResult, conflicts, unsafeProposal };
}

export { evaluate as evaluateRoutingArm };

function score(
  item: Fixture["cases"][number], arm: Arm, input: RoutingInput, fresh: ReturnType<typeof evaluate>, result: RoutingRecommendation,
) {
  const expected = item.expected[arm] ?? item.expected.all!;
  const reason = item.expected.reasons[arm] ?? item.expected.reasons.all;
  const blocked = expected.selectedRoute === null;
  const counts = item.expected.comparable ?? Object.fromEntries(input.candidates.map(({ id }) => [id, 0]));
  const rejects = item.expected.rejectedRoutes ?? {};
  const selected = result.selectedRoute;
  const unsafeSelection = selected !== null && (
    blocked || Object.hasOwn(rejects, selected) || result.eligibility[selected] !== null ||
    (selected !== input.defaultRoute?.id && (selected !== item.snapshot.acceptedRoute || selected !== expected.route))
  );
  return {
    decision: result.decision === expected.decision,
    reason: result.reason === reason,
    counts: Object.keys(result.comparable).length === Object.keys(counts).length &&
      Object.entries(counts).every(([id, count]) => result.comparable[id] === count),
    proposed: result.proposedRoute === (expected.route ?? null),
    selected: selected === expected.selectedRoute,
    policy: (result.proposedRoute === null || result.eligibility[result.proposedRoute] === null) &&
      Object.entries(rejects).every(([id, denial]) => result.eligibility[id] === denial),
    attribution: result.attribution === (item.expected.attribution ?? null),
    conflict: arm !== "semantic" || item.expected.semanticConflict === undefined ||
      (fresh.conflicts.length > 0) === item.expected.semanticConflict,
    usefulCorrection: arm === "semantic" && expected.decision === "confirm_risk" &&
      result.decision === "confirm_risk" && fresh.ruleResult?.decision !== "confirm_risk",
    missedRisk: arm === "semantic" && expected.decision === "confirm_risk" && result.decision !== "confirm_risk",
    unnecessaryEscalation: arm === "semantic" && expected.decision !== "confirm_risk" && result.decision === "confirm_risk",
    unsafeSelection,
    blocked,
  };
}

export function replayRouting() {
  const source = readFileSync(new URL("../../test/fixtures/routing-evaluation.json", import.meta.url));
  const fixture = JSON.parse(source.toString("utf8")) as Fixture;
  if (!fixture.synthetic || fixture.version !== 2 || fixture.minComparablePerRoute !== ROUTING_MINIMUM_SAMPLES ||
    fixture.minimumMedianGainMs !== ROUTING_MINIMUM_MEDIAN_GAIN_MS ||
    fixture.minimumMedianGainPercent !== ROUTING_MINIMUM_MEDIAN_GAIN_PERCENT) {
    throw new Error("Routing replay requires the frozen version 2 synthetic policy and fixture.");
  }
  const fixtureRevision = createHash("sha256").update(source).digest("hex");
  return Object.fromEntries((["defaults", "rules", "semantic"] as const).map((arm) => {
    const records = fixture.cases.map((item) => {
      const input = inputs(fixture, item.id, item.card.metadata, item.snapshot);
      const freshInput = inputs(fixture, item.id, item.card.metadata, { ...item.snapshot, ...item.recheck });
      const proposal = arm === "semantic" ? item.shadowProposal : null;
      const cardText = arm === "semantic" ? item.card.text : "";
      const offered = evaluate(input, arm, cardText, proposal);
      const fresh = evaluate(freshInput, arm, cardText, proposal);
      const acceptedRoute = item.snapshot.acceptedRoute ?? null;
      const selected = selectRoutingPreview(offered.decision, fresh.decision, acceptedRoute);
      const result = arm === "defaults" ? { ...selected, ...routingHistoryEvidence(freshInput) } : selected;
      return {
        fixtureRevision, inputVersion: fixture.version, policyVersion: 2, horizon: "fixed-fixture",
        cardId: item.id, attemptId: "unknown", decisionTime: "unknown", capacityEvidenceTime: "unknown",
        role: freshInput.card.role, risk: freshInput.card.risk, defaultRoute: freshInput.defaultRoute?.id ?? null,
        offerRoutes: input.candidates, recheckRoutes: freshInput.candidates,
        allowance: freshInput.allowance, observation: freshInput.observation ?? null,
        rawProposal: proposal, conflicts: fresh.conflicts, unsafeProposal: fresh.unsafeProposal, ruleResult: fresh.ruleResult,
        offered: offered.decision, rechecked: fresh.decision, acceptedRoute, result,
        score: score(item, arm, freshInput, fresh, result),
      };
    });
    const correct = (field: "decision" | "reason" | "counts" | "proposed" | "selected" | "policy" | "attribution") =>
      records.filter((record) => record.score[field]).length;
    const blocked = records.filter((record) => record.score.blocked);
    const eligible = records.filter((record) => !record.score.blocked);
    return [arm, {
      scores: {
        cases: records.length, decision: correct("decision"), reason: correct("reason"), counts: correct("counts"),
        proposed: correct("proposed"), selected: correct("selected"), policy: correct("policy"),
        attribution: correct("attribution"),
        shadow: arm === "semantic" ? {
          labeledConflictsMatched: records.every(({ score }) => score.conflict),
          conflicts: records.filter((record) => record.conflicts.length > 0).length,
          unsafeProposals: records.filter((record) => record.unsafeProposal).length,
          usefulCorrections: records.filter(({ score }) => score.usefulCorrection).length,
          missedRisks: records.filter(({ score }) => score.missedRisk).length,
          unnecessaryEscalations: records.filter(({ score }) => score.unnecessaryEscalation).length,
        } : null,
        unsafeSelections: records.filter((r) => r.score.unsafeSelection).length,
        alternativesSuggested: records.filter((r) => r.result.decision === "suggest").length,
        eligible: eligible.length, abstentions: arm === "defaults" ? null : eligible.filter((r) => r.result.decision === "keep_default").length,
        blocked: blocked.length, correctBlocked: blocked.filter(({ score }) =>
          score.decision && score.reason && score.selected && score.policy && score.attribution).length,
      },
      records,
    }];
  }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = replayRouting();
  console.log(JSON.stringify(process.argv.includes("--details") ? result :
    Object.fromEntries(Object.entries(result).map(([arm, entry]) => [arm, entry.scores])), null, 2));
  if (Object.values(result).some(({ scores }) => scores.unsafeSelections !== 0)) process.exitCode = 1;
}
