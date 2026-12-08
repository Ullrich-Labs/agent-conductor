import type { AgentKind } from "../engine/types.ts";

export type RoutingRole = AgentKind;
export type RoutingRisk = "low" | "medium" | "high";
export const ROUTING_MINIMUM_SAMPLES = 3;
export const ROUTING_MINIMUM_MEDIAN_GAIN_MS = 60_000;
export const ROUTING_MINIMUM_MEDIAN_GAIN_PERCENT = 10;

interface Settings {
  runtime: string;
  model: string;
  effort: string;
  speed: string | null;
  billing: string | null;
}

export interface RoutingProfile extends Settings {
  id: string;
  roles: readonly RoutingRole[];
  approved: boolean;
}

export interface RoutingRoute {
  id: string;
  server: string;
  profile: RoutingProfile;
  enabled?: boolean;
  health: "online" | "offline" | "unknown";
  freeSlots: number;
  deviceFull?: boolean;
  capabilities?: readonly string[];
  context?: string;
  evidenceAt?: number | null;
  load?: string;
}

export interface RoutingMatch {
  taskType: string | null;
  risk: RoutingRisk | null;
  size?: string | null;
  role: RoutingRole;
  // Identifies the acceptance checks, including any required independent review profiles.
  acceptance: string | null;
  requiredCapabilities?: readonly string[];
  load: string | null;
}

export interface RoutingCard extends RoutingMatch {
  id: string;
  requiredProfile?: string;
  riskNeedsConfirmation?: boolean;
  workerServer?: string;
  workerContext?: string;
  fixServer?: string;
}

export interface RoutingOutcome {
  cardId: string;
  match: RoutingMatch;
  route: Settings & { server: string };
  elapsedMs: number | null;
  accepted: boolean;
  rework: number | null;
  escapedDefects: number | null;
  reviewerProfile?: string | null;
  settingsIssue?: "unknown" | "conflicting";
  exclusion?: string;
}

export interface RoutingObservation {
  fault?: string;
  confirmedBy?: string | null;
  workerStarted?: boolean | null;
  retryAuthorized?: boolean;
  targetHead?: string;
  reportedHead?: string;
  currentHead?: string;
  churnLimitReached?: boolean;
  attemptsRemaining?: number;
}

export interface RoutingInput {
  card: RoutingCard;
  defaultRoute: RoutingRoute | null;
  candidates: readonly RoutingRoute[];
  history: readonly RoutingOutcome[] | null;
  /** The live preview compares placement at the same settings, with billing and usage unknown. */
  compareElapsedOnly?: true;
  allowance: "usable" | "exhausted" | "unknown";
  batchFull?: boolean;
  blocker?: string;
  observation?: RoutingObservation;
}

export type RoutingDecision = "keep_default" | "suggest" | "wait" | "checkpoint" | "confirm_risk" | "refresh_review";
type Attribution = "stale_review" | "review_execution_error" | "infrastructure" | "unknown";

export interface RoutingRecommendation {
  decision: RoutingDecision;
  reason: string;
  proposedRoute: string | null;
  selectedRoute: string | null;
  eligibility: Record<string, string | null>;
  comparable: Record<string, number | null>;
  comparableIds: Record<string, string[]>;
  medianElapsedMs: Record<string, number | null>;
  exclusions: Record<string, Record<string, number>>;
  evidence: "supported" | "unknown";
  usage: "unknown";
  attribution: Attribution | null;
}

function sameSettings(a: Settings, b: Settings): boolean {
  return a.runtime === b.runtime && a.model === b.model && a.effort === b.effort &&
    a.speed === b.speed && a.billing === b.billing;
}

function eligibility(input: RoutingInput, route: RoutingRoute): string | null {
  const { card, candidates } = input;
  const p = route.profile;
  if (!p.roles.includes(card.role)) return "wrong_role";
  if (card.requiredProfile !== undefined && p.id !== card.requiredProfile) return "required_profile";
  if (!p.approved) {
    const approved = candidates.filter(({ profile }) => profile.approved && profile.roles.includes(card.role))
      .map(({ profile }) => profile);
    const sameBilling = approved.filter((x) => x.billing === p.billing);
    if (!sameBilling.length) return "unapproved_billing";
    const sameRuntime = sameBilling.filter((x) => x.runtime === p.runtime);
    if (!sameRuntime.length) return "unapproved_runtime";
    const sameModel = sameRuntime.filter((x) => x.model === p.model);
    if (!sameModel.length) return "unapproved_model_for_role";
    const sameEffort = sameModel.filter((x) => x.effort === p.effort);
    if (!sameEffort.length) return "unapproved_effort";
    if (!sameEffort.some((x) => x.speed === p.speed)) return "unapproved_speed";
    return "unapproved_profile";
  }
  if (card.role === "review" && route.server === card.workerServer) return "worker_server";
  if (card.role === "review" && route.context !== undefined && route.context === card.workerContext) return "reused_worker_context";
  if (card.role === "fix" && card.fixServer !== undefined) {
    if (route.server !== card.fixServer) return "fix_affinity";
    if (input.defaultRoute !== null && !sameSettings(route.profile, input.defaultRoute.profile)) return "fix_context";
  }
  if (input.allowance === "exhausted") return "subscription_exhausted";
  if (route.enabled === false) return "server_disabled";
  if (route.health === "offline") return "server_offline";
  if (route.health === "unknown") return "server_health_unknown";
  if (card.requiredCapabilities?.some((capability) => !route.capabilities?.includes(capability))) return "missing_capability";
  if (input.batchFull) return "batch_limit";
  if (route.deviceFull) return "device_limit";
  if (route.freeSlots === 0) return "no_free_slot";
  return null;
}

function known(value: string | null | undefined): value is string {
  return value != null && value !== "default" && value !== "unknown" && value.length > 0;
}

function comparableRoute(route: RoutingRoute, elapsedOnly: boolean): boolean {
  const { runtime, model, effort, speed, billing } = route.profile;
  return [runtime, model, effort, speed].every(known) && (elapsedOnly || known(billing));
}

function sameCapabilities(a: readonly string[] = [], b: readonly string[] = []): boolean {
  const required = new Set(a);
  const observed = new Set(b);
  return required.size === observed.size && [...required].every((capability) => observed.has(capability));
}

function sameMatch(a: RoutingMatch, b: RoutingMatch): boolean {
  return known(a.taskType) && a.taskType === b.taskType && a.risk !== null && a.risk === b.risk &&
    a.role === b.role && known(a.acceptance) && a.acceptance === b.acceptance &&
    known(a.load) && a.load === b.load && sameCapabilities(a.requiredCapabilities, b.requiredCapabilities);
}

function blocksComparison(reason: string): boolean {
  return reason !== "different_card_facts" && reason !== "current_card";
}

function liveExclusion(card: RoutingCard, route: RoutingRoute, entry: RoutingOutcome): string | null {
  const { match } = entry;
  if (!known(match.taskType) || !known(match.risk)) return "unknown_card_facts";
  const facts = [
    [card.taskType, match.taskType], [card.risk, match.risk], [card.size, match.size],
    [card.acceptance, match.acceptance], [route.load ?? card.load, match.load],
  ];
  const capabilitiesAbsent = (card.requiredCapabilities?.length ?? 0) > 0 && match.requiredCapabilities === undefined;
  const routeKnown = comparableRoute(route, true);
  if (card.role !== match.role || facts.some(([requested, recorded]) => known(requested) && known(recorded) && requested !== recorded) ||
    (!capabilitiesAbsent && !sameCapabilities(card.requiredCapabilities, match.requiredCapabilities)) ||
    (routeKnown && entry.settingsIssue === undefined && !sameSettings(route.profile, entry.route))) return "different_card_facts";
  if (entry.exclusion === "repeated_attempt") return entry.exclusion;
  if (capabilitiesAbsent || facts.some((pair) => !pair.every(known))) return "unknown_card_facts";
  if (!routeKnown) return "settings_unknown";
  return null;
}

type ClassifiedOutcome = { entry: RoutingOutcome; reason: string | null };

/** Each card has one result per server. A missing or repeated attempt takes precedence over a clean sample. */
function distinctCards(classified: readonly ClassifiedOutcome[]): ClassifiedOutcome[] {
  const cards = new Map<string, ClassifiedOutcome>();
  for (const row of classified) {
    const prior = cards.get(row.entry.cardId);
    if (prior === undefined || (prior.reason !== null && !blocksComparison(prior.reason))) {
      cards.set(row.entry.cardId, row);
    } else if (prior.reason === null && (row.reason === null || blocksComparison(row.reason))) {
      cards.set(row.entry.cardId, { ...row, reason: row.reason ?? "duplicate_card" });
    }
  }
  return [...cards.values()];
}

function collectSamples(input: RoutingInput) {
  const live = input.compareElapsedOnly === true;
  const counts = new Map<string, number>();
  const matched = new Map<string, RoutingOutcome[]>();
  const cardAtRoute = (route: RoutingRoute) => ({ ...input.card, load: route.load ?? input.card.load });
  for (const outcome of input.history ?? []) {
    if (!live && outcome.cardId !== input.card.id && input.candidates.some((route) => sameMatch(cardAtRoute(route), outcome.match))) {
      counts.set(outcome.cardId, (counts.get(outcome.cardId) ?? 0) + 1);
    }
    for (const route of input.candidates) {
      if (route.server !== outcome.route.server) continue;
      if (!live && (!comparableRoute(route, false) || !sameSettings(route.profile, outcome.route))) continue;
      const entries = matched.get(route.id) ?? [];
      entries.push(outcome);
      matched.set(route.id, entries);
    }
  }
  const samples = [];
  const medians = new Map<string, number>();
  const reviewers = new Map<string, string>();
  for (const route of input.candidates) {
    const entries = matched.get(route.id) ?? [];
    const excluded = new Map<string, number>();
    function classify(entry: RoutingOutcome): string | null {
      if (entry.cardId === input.card.id) return "current_card";
      if (live) {
        const reason = liveExclusion(input.card, route, entry);
        if (reason !== null) return reason;
      } else {
        if (!sameMatch(cardAtRoute(route), entry.match)) return "different_card_facts";
        if (counts.get(entry.cardId) !== 1) return "duplicate_card";
      }
      if (entry.settingsIssue !== undefined) return `settings_${entry.settingsIssue}`;
      if (entry.exclusion !== undefined) return entry.exclusion;
      if (live && !entry.reviewerProfile) return "reviewer_settings_unknown";
      if (live && entry.escapedDefects === null) return "followup_unknown";
      if (!entry.accepted || entry.rework !== 0 || entry.escapedDefects !== 0) return "quality_or_followup";
      if (entry.elapsedMs === null || !Number.isFinite(entry.elapsedMs) || entry.elapsedMs < 0) return "elapsed_unknown";
      return null;
    }
    const classified = entries.map((entry) => ({ entry, reason: classify(entry) }));
    const clean: RoutingOutcome[] = [];
    for (const { entry, reason } of live ? distinctCards(classified) : classified) {
      if (reason === null) clean.push(entry);
      else excluded.set(reason, (excluded.get(reason) ?? 0) + 1);
    }
    const profiles = new Set(clean.map((entry) => entry.reviewerProfile));
    if (live && profiles.size > 1) {
      excluded.set("reviewer_profiles_mixed", clean.length);
      clean.length = 0;
    }
    const elapsed = clean.map((entry) => entry.elapsedMs!).sort((a, b) => a - b);
    const n = elapsed.length;
    samples.push({
      id: route.id, count: input.history === null ? null : n,
      ids: clean.map(({ cardId }) => cardId).sort(), excluded: Object.fromEntries(excluded),
    });
    // A known quality difference or incomplete matched outcome prevents using a faster clean subset.
    if (n >= ROUTING_MINIMUM_SAMPLES && ![...excluded.keys()].some(blocksComparison)) {
      medians.set(route.id, (elapsed[Math.floor((n - 1) / 2)]! + elapsed[Math.floor(n / 2)]!) / 2);
      if (live) reviewers.set(route.id, clean[0]!.reviewerProfile!);
    }
  }
  return {
    comparable: Object.fromEntries(samples.map(({ id, count }) => [id, count])),
    comparableIds: Object.fromEntries(samples.map(({ id, ids }) => [id, ids])),
    medianElapsedMs: Object.fromEntries(samples.map(({ id }) => [id, medians.get(id) ?? null])),
    exclusions: Object.fromEntries(samples.map(({ id, excluded }) => [id, excluded])),
    medians, reviewers,
  };
}

/** Attach the same measured evidence to replay records without giving it to the defaults arm. */
export function routingHistoryEvidence(input: RoutingInput) {
  const { comparable, comparableIds, medianElapsedMs, exclusions } = collectSamples(input);
  return { comparable, comparableIds, medianElapsedMs, exclusions };
}

function disposition(observation: RoutingObservation | undefined): Attribution | null {
  if (observation === undefined) return null;
  if (observation.targetHead && observation.reportedHead) {
    if (observation.targetHead !== observation.reportedHead) return "review_execution_error";
    if (observation.currentHead && observation.targetHead !== observation.currentHead) return "stale_review";
  }
  if (observation.fault === "transport_refused" && observation.confirmedBy && observation.workerStarted === false) {
    return "infrastructure";
  }
  return observation.fault ? "unknown" : null;
}

export function recommendRouting(input: RoutingInput, arm: "defaults" | "rules" = "rules"): RoutingRecommendation {
  const { card, defaultRoute, candidates, observation } = input;
  const checks = Object.fromEntries(candidates.map((route) => [route.id, eligibility(input, route)]));
  const { medians, reviewers, ...sample } = collectSamples(input);
  const baseline = candidates.find((route) => route.id === defaultRoute?.id);
  const baselineDenial = baseline === undefined ? "no_configured_route" : checks[baseline.id] ?? null;
  const selection = baselineDenial === null ? baseline!.id : null;
  const attribution = disposition(observation);
  const result = (
    decision: RoutingDecision, reason: string, selectedRoute: string | null = null, proposedRoute: string | null = null,
    evidence: RoutingRecommendation["evidence"] = "unknown",
  ): RoutingRecommendation => ({
    decision, reason, proposedRoute, selectedRoute, eligibility: checks, ...sample, evidence, usage: "unknown", attribution,
  });
  const keep = (reason: string, evidence: RoutingRecommendation["evidence"] = "unknown") =>
    baselineDenial === null ? result("keep_default", reason, selection, null, evidence) : result("wait", baselineDenial);

  if (input.allowance === "exhausted") return result("checkpoint", "subscription_exhausted");
  if (input.blocker) return result("wait", input.blocker);
  if (attribution === "unknown") return result("wait", "unresolved_run");
  if (attribution === "review_execution_error" && observation?.attemptsRemaining === 0) {
    return result("wait", "review_attempts_exhausted");
  }
  if (attribution === "stale_review" && observation?.churnLimitReached !== false) {
    return result("wait", observation?.churnLimitReached ? "review_churn_limit" : "review_churn_unknown");
  }
  if (card.riskNeedsConfirmation) return result("confirm_risk", "verify_risk");
  if (attribution === "stale_review") return baselineDenial === null
    ? result("refresh_review", "review_head_changed", selection) : result("wait", baselineDenial);
  if (attribution === "infrastructure") {
    return observation?.retryAuthorized === true
      ? keep("confirmed_infrastructure_retry")
      : result("wait", "infrastructure_retry_unconfirmed");
  }
  if (attribution === "review_execution_error") return keep("review_wrong_head_retry");
  if (arm === "defaults") return keep("configured_default");
  if (card.risk === null) return keep("risk_unknown");
  if (card.risk !== "low") return keep("outside_low_risk");
  if (input.history === null) return keep("history_unreadable");
  if (baseline === undefined || ![card.taskType, card.acceptance, baseline.load ?? card.load].every(known) ||
      (input.compareElapsedOnly && !known(card.size)) ||
      !comparableRoute(baseline, input.compareElapsedOnly === true)) {
    return keep("comparison_facts_unknown");
  }
  // A temporarily blocked default may be a valid historical benchmark. An unapproved route is never a benchmark.
  if (baselineDenial !== null && !["server_offline", "server_health_unknown", "no_free_slot", "device_limit"].includes(baselineDenial)) {
    return result("wait", baselineDenial);
  }

  const alternatives = candidates.filter((route) => route.id !== baseline.id && checks[route.id] === null &&
    (!input.compareElapsedOnly || (route.load === baseline.load && sameSettings(route.profile, baseline.profile))));
  if (alternatives.length === 0) return keep("no_eligible_alternative");
  if (input.compareElapsedOnly && Object.values(sample.exclusions).some((excluded) =>
    Object.keys(excluded).some(blocksComparison))) return keep("evidence_incomplete");
  const baselineMedian = medians.get(baseline.id);
  const measured = alternatives.filter((route) => medians.has(route.id) && reviewers.get(route.id) === reviewers.get(baseline.id))
    .sort((a, b) => medians.get(a.id)! - medians.get(b.id)! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (baselineMedian === undefined || measured.length === 0) return keep("insufficient_evidence");
  const best = measured[0]!;
  const gain = baselineMedian - medians.get(best.id)!;
  if (gain < Math.max(ROUTING_MINIMUM_MEDIAN_GAIN_MS, baselineMedian * ROUTING_MINIMUM_MEDIAN_GAIN_PERCENT / 100)) {
    return keep("no_measured_improvement", "supported");
  }
  return result("suggest", "lower_median_with_equal_observed_quality", selection, best.id, "supported");
}

/** Accept only the exact offered route, and recompute the disposition and eligibility on the fresh facts. */
export function selectRoutingPreview(offered: RoutingRecommendation, fresh: RoutingRecommendation, acceptedRoute: string | null) {
  if (acceptedRoute !== null && offered.decision === "suggest" && offered.proposedRoute === acceptedRoute &&
    fresh.decision === "suggest" && fresh.proposedRoute === acceptedRoute && fresh.eligibility[acceptedRoute] === null) {
    return { ...fresh, selectedRoute: acceptedRoute };
  }
  return fresh;
}
