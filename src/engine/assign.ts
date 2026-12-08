// assign(wants, slots, batches, policy): gives waiting cards to free slots (engine.md section 6) and reports the
// wants that can never be placed and the running batches that are stuck (section 7).

import type {
  DispatchKind,
  AssignResult,
  BatchLoad,
  BatchStuck,
  CannotPlace,
  Granted,
  Id,
  Policy,
  SlotInfo,
  SlotRole,
  WaitReason,
  Want,
} from "./types.ts";

const PRIORITY: Record<DispatchKind, number> = { fix: 0, review: 1, work: 2, triage: 3 };
const ROLE: Record<DispatchKind, SlotRole> = { work: "worker", fix: "worker", review: "reviewer", triage: "reviewer" };

function isRunKind(need: Want["need"]): need is DispatchKind {
  return need === "work" || need === "review" || need === "fix" || need === "triage";
}

/** Order when wants compete: fix, review, work, triage; then batch position, order key, card id. */
export function compareWants(a: Want, b: Want): number {
  const pa = isRunKind(a.need) ? PRIORITY[a.need] : 4;
  const pb = isRunKind(b.need) ? PRIORITY[b.need] : 4;
  return (
    pa - pb ||
    (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) ||
    a.order_key - b.order_key ||
    (a.card_id ?? 0) - (b.card_id ?? 0) ||
    (a.run?.attempt ?? 0) - (b.run?.attempt ?? 0) ||
    (a.blocked ?? "").localeCompare(b.blocked ?? "")
  );
}

function availableRoleSlots(slots: readonly SlotInfo[], kind: DispatchKind): SlotInfo[] {
  return slots.filter((slot) => slot.role === ROLE[kind] && slot.host_enabled);
}

function placementIssue(roleSlots: readonly SlotInfo[], excludedHost: Id | null): CannotPlace["reason"] | null {
  if (roleSlots.length === 0) return "no_slot_of_role";
  return roleSlots.every((slot) => slot.host_id === excludedHost) ? "only_excluded_server" : null;
}

export function canEverPlace(want: Want, slots: readonly SlotInfo[]): boolean {
  if (!want.run) return true;
  const { kind, exclude_host_id } = want.run;
  return placementIssue(availableRoleSlots(slots, kind), kind === "review" ? exclude_host_id : null) === null;
}

export function assign(
  wants: readonly Want[],
  slots: readonly SlotInfo[],
  batches: readonly BatchLoad[],
  policy: Policy | ((cardId: Id) => Policy),
): AssignResult {
  const policyFor = typeof policy === "function" ? policy : () => policy;
  // One want per card, in the order of section 6.
  const seen = new Set<Id>();
  const ordered = [...wants]
    .filter((w) => w.card_id !== null)
    .sort(compareWants)
    .filter((w) => {
      if (seen.has(w.card_id!)) return false;
      seen.add(w.card_id!);
      return true;
    });

  const batchMap = new Map<Id, BatchLoad>();
  for (const b of [...batches].sort((x, y) => x.id - y.id)) if (!batchMap.has(b.id)) batchMap.set(b.id, b);
  const used = new Map<Id, number>();
  for (const b of batchMap.values()) used.set(b.id, b.open_runs);

  const slotList = [...slots].sort((a, b) => a.id - b.id).filter((s, i, all) => i === 0 || all[i - 1]!.id !== s.id);
  const busy = new Set<Id>(slotList.filter((s) => s.run_id !== null).map((s) => s.id));

  const grants: Granted[] = [];
  const impossible: CannotPlace[] = [];
  const waits: AssignResult["waits"] = [];
  const grantedBatches = new Set<Id>();
  const impossibleBatches = new Set<Id>();
  const readyBatches = new Set<Id>();
  const pipelineBatches = new Set<Id>();
  const publicationWaits = new Map<Id, number>();

  for (const w of ordered) {
    const cardId = w.card_id!;
    if (w.blocked !== null || !isRunKind(w.need) || w.run === null || w.batch_id === null) {
      if (w.batch_id !== null && (w.blocked === "fix_publication" || w.blocked === "work_publication")) {
        publicationWaits.set(w.batch_id, (publicationWaits.get(w.batch_id) ?? 0) + 1);
      }
      if (w.batch_id !== null && (w.on === "gate" || w.blocked === "merge_pending" || w.blocked === "merge_train")) {
        pipelineBatches.add(w.batch_id);
      }
      waits.push({ card_id: cardId, reason: w.blocked ?? "none", on: w.blocked === null ? "nothing" : w.on });
      continue;
    }
    const kind = w.need;
    const plan = w.run;
    const batch = batchMap.get(w.batch_id);
    if (batch === undefined || batch.state !== "running") {
      const reason: WaitReason =
        batch?.state === "paused" ? "batch_paused" : batch?.state === "draft" ? "batch_draft" : "not_in_batch";
      waits.push({ card_id: cardId, reason, on: "slot" });
      continue;
    }
    readyBatches.add(batch.id);
    const roleSlots = availableRoleSlots(slotList, kind);
    const exclude = kind === "review" ? plan.exclude_host_id : null;
    const issue = placementIssue(roleSlots, exclude);
    if (kind !== "triage" && issue !== null) {
      impossible.push({ type: "CannotPlace", card_id: cardId, kind, reason: issue });
      impossibleBatches.add(batch.id);
      continue;
    }
    if (used.get(batch.id)! >= batch.parallel_limit) {
      waits.push({ card_id: cardId, reason: "batch_limit", on: "slot" });
      continue;
    }
    // A fix goes to its agent's server while that server is enabled and has worker slots.
    const agentHost =
      kind === "fix" && plan.agent_host_id !== null && roleSlots.some((s) => s.host_id === plan.agent_host_id)
        ? plan.agent_host_id
        : null;
    const free = roleSlots.filter(
      (s) => !busy.has(s.id) && s.host_id !== exclude && (agentHost === null || s.host_id === agentHost),
    );
    if (kind === "triage" && (free.length < 2 || used.get(batch.id)! + 1 >= batch.parallel_limit)) {
      waits.push({ card_id: cardId, reason: "owner_decision", on: "owner" });
      continue;
    }
    if (free.length === 0) {
      const excludedFree = exclude !== null && roleSlots.some((s) => !busy.has(s.id) && s.host_id === exclude);
      const reason: WaitReason =
        agentHost !== null ? "fix_server_busy" : excludedFree ? "reviewer_server_excluded" : "no_free_slot";
      waits.push({ card_id: cardId, reason, on: "slot" });
      continue;
    }
    const slot = pickSlot(free, plan.avoid_host_id ?? null);
    busy.add(slot.id);
    used.set(batch.id, used.get(batch.id)! + 1);
    grantedBatches.add(batch.id);
    const route = policyFor(cardId).routing[kind === "triage" ? "review" : kind];
    const { launch_key } = plan;
    grants.push({
      type: "Granted",
      card_id: cardId,
      batch_id: batch.id,
      kind,
      ...(plan.gate_attempt_id !== undefined && { gate_attempt_id: plan.gate_attempt_id }),
      attempt: plan.attempt,
      launch_key,
      parent_run_id: plan.parent_run_id,
      host_id: slot.host_id,
      slot_id: slot.id,
      agent_ref: agentHost !== null ? plan.agent_ref : null,
      runtime: route.runtime,
      model: route.model,
      effort: route.effort,
    });
  }

  const reasons = new Map<Id, WaitReason>(waits.map((x) => [x.card_id, x.reason]));
  const stuck: BatchStuck[] = [];
  for (const batch of batchMap.values()) {
    if (batch.state !== "running" || batch.unfinished === 0 || batch.open_runs > 0 || batch.open_needs > 0) continue;
    if (grantedBatches.has(batch.id) || impossibleBatches.has(batch.id) || readyBatches.has(batch.id) ||
        pipelineBatches.has(batch.id) || publicationWaits.get(batch.id) === batch.unfinished) continue;
    stuck.push({
      type: "BatchStuck",
      batch_id: batch.id,
      cards: ordered
        .filter((w) => w.batch_id === batch.id && w.blocked !== "fix_publication" && w.blocked !== "work_publication")
        .map((w) => ({ card_id: w.card_id!, reason: reasons.get(w.card_id!) ?? "none" }))
        .sort((a, b) => a.card_id - b.card_id),
    });
  }

  impossible.sort((a, b) => a.card_id - b.card_id);
  waits.sort((a, b) => a.card_id - b.card_id);
  return { grants, impossible, stuck, waits };
}

/**
 * Among fitting servers: another server than the failed try's (a retry, section 4) when one has a free slot; then
 * the one with the most free slots of the role, then by name; then the lowest slot id.
 */
function pickSlot(free: readonly SlotInfo[], avoid: Id | null): SlotInfo {
  const perHost = new Map<Id, number>();
  for (const s of free) perHost.set(s.host_id, (perHost.get(s.host_id) ?? 0) + 1);
  const avoided = (s: SlotInfo): number => (s.host_id === avoid ? 1 : 0);
  return [...free].sort(
    (a, b) =>
      avoided(a) - avoided(b) ||
      perHost.get(b.host_id)! - perHost.get(a.host_id)! ||
      (a.host_name < b.host_name ? -1 : a.host_name > b.host_name ? 1 : 0) ||
      a.host_id - b.host_id ||
      a.id - b.id,
  )[0]!;
}
