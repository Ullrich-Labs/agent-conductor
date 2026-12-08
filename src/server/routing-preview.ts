import { createHash } from "node:crypto";
import { all, getCard, getRun, listHosts, listOpenRuns, type BatchRow, type Db } from "../db/index.ts";
import { routingAcceptance, routingLoad } from "../db/routing-evidence.ts";
import { assign, want, type BatchLoad, type Policy, type View, type Want } from "../engine/index.ts";
import { compareWants } from "../engine/assign.ts";
import { exhaustion, reviewChurnLimit } from "../engine/want.ts";
import type { RoutingBatchPreview, RoutingCardPreview } from "../insights/contract.ts";
import { outcomesFor, readRoutingHistory } from "../insights/routing-data.ts";
import { recommendRouting, selectRoutingPreview, type RoutingObservation, type RoutingRole, type RoutingRoute } from "../insights/routing.ts";
import { buildBatch, buildSlots, buildView } from "../loop/view.ts";
import type { RuntimeRoutingSettings } from "../runtime/runtime.ts";

export type RoutingProfileForHost = (
  hostId: number, project: string, route: Policy["routing"][RoutingRole],
) => RuntimeRoutingSettings | undefined;

function observationFor(view: View, role: RoutingRole, policy: Policy): RoutingObservation | undefined {
  if (role !== "review") return;
  const latest = view.runs.filter((run) => run.kind === "review").at(-1);
  if (latest?.error_class !== "stale_commit" && latest?.error_class !== "review_commit_mismatch") return;
  return {
    targetHead: latest.base_sha ?? undefined, reportedHead: latest.head_sha ?? undefined,
    currentHead: view.card?.head_sha ?? undefined, churnLimitReached: reviewChurnLimit(view),
    attemptsRemaining: exhaustion(view, role, policy) === "attempts_used" ? 0 : undefined,
  };
}

type PreparedWant = {
  request: Want & { run: NonNullable<Want["run"]> };
  view: View;
  load: BatchLoad;
  policy: Policy;
  blocker: string | undefined;
  workerHost: number | null;
  repo: string;
};

export function readRoutingPreview(
  db: Db, policyFor: (projectId?: number) => Policy, window: { from: number; until: number }, choice: string | null,
  routingProfile?: RoutingProfileForHost,
): { batches: RoutingBatchPreview[]; choiceAccepted: boolean } {
  const batches = all<Pick<BatchRow, "id" | "project_id" | "name"> & { enabled: number; repo: string }>(db, `
    SELECT b.id, b.project_id, b.name, p.enabled, p.repo FROM batch b JOIN project p ON p.id = b.project_id
    WHERE b.state IN ('draft', 'running', 'paused') AND b.created_at <= :until
      AND EXISTS (SELECT 1 FROM batch_card m WHERE m.batch_id = b.id AND m.state IN ('queued', 'active'))
    ORDER BY b.id DESC`, { until: window.until });
  if (batches.length === 0) return { batches: [], choiceAccepted: false };
  const openRuns = listOpenRuns(db);
  const slots = buildSlots(db);
  const hosts = new Map(listHosts(db).map((host) => [host.id, host]));
  const health = new Map([...hosts].map(([id, host]) => [
    id, host.runtime_identity_state === "mismatch" || host.runtime_identity_state === "unpaired" ? "offline" as const : host.state,
  ]));
  const history = readRoutingHistory(db, [...new Set(batches.map((batch) => batch.project_id))], window.from, window.until);

  const requestsByBatch = batches.map((batchRow) => {
    const policy = policyFor(batchRow.project_id);
    const batch = buildBatch(db, batchRow.id, openRuns)!;
    const members = batch.members.filter((member) => member.state === "queued" || member.state === "active");
    const previewBatch = batch.state === "draft" ? { ...batch, state: "running" as const } : batch;
    const batchViews = new Map([[batch.id, previewBatch]]);
    const load: BatchLoad = { ...previewBatch, open_runs: batch.open_runs.length, unfinished: members.length, open_needs: 0 };
    const requests = members.flatMap(({ card_id }): PreparedWant[] => {
      const view = buildView(db, { cardId: card_id }, batchViews);
      const request = want(view, policy);
      if (request.run === null) return [];
      const workerHost = view.runs.filter((run) => (run.kind === "work" || run.kind === "fix") && run.host_id !== null).at(-1)?.host_id ?? null;
      const run = request.run.kind === "review" ? { ...request.run, exclude_host_id: workerHost } : request.run;
      return [{
        request: { ...request, run }, view, load, policy, workerHost, repo: batchRow.repo,
        blocker: batchRow.enabled ? request.blocked ?? undefined : "project_disabled",
      }];
    });
    return { id: batch.id, name: batchRow.name, requests };
  });

  let choiceAccepted = false;
  const cardPreviews = new Map<number, RoutingCardPreview>();
  const ordered = requestsByBatch.flatMap(({ requests }) => requests).sort((a, b) => compareWants(a.request, b.request));
  for (const { request, view, load, policy, blocker, workerHost, repo } of ordered) {
    const card = getCard(db, request.card_id!)!;
    const plan = request.run;
    const role = plan.kind;
    if (role === "triage") continue;
    const roleSlots = slots.filter((slot) => slot.role === (role === "review" ? "reviewer" : "worker"));
    const healthySlots = roleSlots.map((slot) => health.get(slot.host_id) === "online"
      ? slot : { ...slot, run_id: slot.run_id ?? -1 });
    const grant = blocker === undefined ? assign([request], healthySlots, [load], policy).grants[0] : undefined;
    // Keep a baseline visible for a blocked card, with the checks below explaining why it cannot be selected.
    const hostId = grant?.host_id ?? assign([{ ...request, blocked: null }], roleSlots.map((slot) => ({ ...slot, run_id: null })),
      [{ ...load, state: "running", open_runs: 0 }], policy).grants[0]?.host_id;
    const affinity = roleSlots.some((slot) => slot.host_enabled && slot.host_id === plan.agent_host_id);
    const parent = affinity && plan.parent_run_id !== null ? getRun(db, plan.parent_run_id) : undefined;
    const requested = affinity ? {
      runtime: parent?.runtime ?? "unknown", model: parent?.model ?? "unknown", effort: parent?.effort ?? "unknown",
    } : policy.routing[role];
    const candidates = [...hosts].flatMap(([id, host]): RoutingRoute[] => {
      const available = roleSlots.filter((slot) => slot.host_id === id);
      if (available.length === 0) return [];
      const fixed = affinity ? undefined : routingProfile?.(id, repo, requested);
      return [{
        id: String(id), server: String(id), enabled: Boolean(host.enabled), health: health.get(id)!,
        profile: { id: role, roles: [role], approved: true, ...requested, speed: null, ...fixed, billing: null },
        freeSlots: available.filter((slot) => slot.run_id === null).length, evidenceAt: host.health_checked_at,
        load: routingLoad(slots.filter((slot) => slot.host_id === id)),
      }];
    });
    const defaultRoute = candidates.find((route) => route.id === String(hostId)) ?? null;
    const { outcomes, screenedCards } = outcomesFor(history, card, role, new Set(candidates.map(({ server }) => server)));
    const acceptance = routingAcceptance(policy);
    const fresh = recommendRouting({
      card: {
        id: String(card.id), risk: card.risk, size: card.size, role, taskType: card.task_type, acceptance, load: null,
        workerServer: workerHost === null ? undefined : String(workerHost),
        fixServer: affinity ? String(plan.agent_host_id) : undefined,
      },
      defaultRoute, candidates, history: outcomes, allowance: "unknown", blocker, compareElapsedOnly: true,
      batchFull: load.open_runs >= load.parallel_limit,
      observation: observationFor(view, role, policy),
    });
    const alternative = candidates.find((route) => route.id === fresh.proposedRoute);
    // The offer is scoped to this card, attempt, head, and pair of routes. Recompute it on every request.
    const offer = alternative === undefined ? null : createHash("sha256").update(JSON.stringify([
      card.id, load.id, role, plan.attempt, plan.base_sha, card.task_type, card.risk, card.size, acceptance,
      defaultRoute?.id, defaultRoute?.profile, defaultRoute?.load, alternative.id, alternative.profile, alternative.load,
    ])).digest("hex");
    const accepted = offer !== null && choice === offer;
    const selected = selectRoutingPreview(fresh, fresh, accepted ? alternative!.id : null);
    choiceAccepted ||= accepted && selected.selectedRoute === alternative?.id;
    if (selected.selectedRoute !== null) {
      const slot = slots.find((slot) => slot.id === grant?.slot_id && String(slot.host_id) === selected.selectedRoute)
        ?? slots.find((slot) => String(slot.host_id) === selected.selectedRoute && slot.run_id === null && roleSlots.includes(slot))!;
      slot.run_id = -1;
      load.open_runs++;
    }
    const describe = (route: RoutingRoute | null | undefined) => route == null ? null : {
      id: route.id, server: hosts.get(Number(route.server))!.name,
      runtime: route.profile.runtime, model: route.profile.model, effort: route.profile.effort,
      source: affinity ? "thread_launch" as const : "policy" as const,
      comparableCards: fresh.comparable[route.id] ?? null,
      medianElapsedMs: fresh.medianElapsedMs[route.id] ?? null,
    };
    cardPreviews.set(card.id, {
      cardId: card.id, title: card.title, role, decision: fresh.decision, reason: fresh.reason,
      defaultRoute: describe(defaultRoute), alternative: describe(alternative), selectedRoute: selected.selectedRoute,
      evidence: fresh.evidence, screenedCards, exclusions: fresh.exclusions, offer,
    });
  }
  return {
    batches: requestsByBatch.map(({ id, name, requests }) => ({
      id, name, cards: requests.map(({ request }) => cardPreviews.get(request.card_id!)!),
    })),
    choiceAccepted,
  };
}
