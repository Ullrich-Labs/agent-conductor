import {
  all, getInstallationId, getSettingValue, isOpenRunState, listActiveSlots, listHosts, listOpenLeases, listProjects,
  type BatchCardRow, type BatchRow, type CardRow, type Db, type NeedsOwnerRow, type ReviewFindingRow,
  type RunRow, type StageIntervalRow,
} from "../db/index.ts";
import { defaultPolicy, NEED_OPTIONS, type BatchInfo, type NeedInfo, type NeedKind, type Policy, type SlotInfo, type View } from "../engine/index.ts";
import { coreDeadlines, coreMergeStates, pendingExternalMergeAcks } from "../db/gate.ts";
import { advisoryNeed } from "../engine/policy.ts";
import { withStartReportEvidence } from "../loop/view.ts";

interface Dependency {
  card_id: number;
  depends_on_card_id: number;
  waived_at: number | null;
}

function group<T>(items: readonly T[], key: (value: T) => number): Map<number, T[]> {
  const grouped = new Map<number, T[]>();
  for (const item of items) {
    const id = key(item);
    const values = grouped.get(id);
    if (values) values.push(item);
    else grouped.set(id, [item]);
  }
  return grouped;
}

const byId = <T extends { id: number }>(rows: readonly T[]) => new Map(rows.map((row) => [row.id, row]));

export function needInfo(row: NeedsOwnerRow): NeedInfo & Pick<NeedsOwnerRow, "opened_at" | "reason"> {
  const kind = row.kind as NeedKind;
  const known = Object.hasOwn(NEED_OPTIONS, kind) ? NEED_OPTIONS[kind] : [];
  const saved: unknown = row.options === null ? null : JSON.parse(row.options);
  const stored = saved === null || (Array.isArray(saved) && saved.length === 0 &&
    ["batch_stuck", "host_unhealthy", "task_issue_access"].includes(kind)) ? known : saved;
  const options = Array.isArray(stored) ? stored.filter((id): id is string => known.includes(id)) : [];
  if (row.recommended_action && options.includes(row.recommended_action)) {
    options.splice(options.indexOf(row.recommended_action), 1);
    options.unshift(row.recommended_action);
  }
  return { ...row, kind, options, dependency_ids: row.dependency_ids === null ? null : JSON.parse(row.dependency_ids) as number[] };
}

export function readPolicy(db: Db): Policy {
  const policy = defaultPolicy(getInstallationId(db));
  policy.gate_triage = getSettingValue<boolean>(db, "policy.gate_triage");
  const maxFix = getSettingValue<number>(db, "policy.max_fix_rounds");
  const maxAttempts = getSettingValue<number>(db, "policy.max_attempts");
  if (Number.isSafeInteger(maxFix) && maxFix! >= 0) policy.max_fix_rounds = maxFix!;
  if (Number.isSafeInteger(maxAttempts) && maxAttempts! >= 1) {
    policy.max_attempts = { work: maxAttempts!, review: maxAttempts!, fix: maxAttempts! };
  }
  return policy;
}

/** Read the same stored work and scheduler facts for snapshots and HTTP engine facts. */
export function readBoardRows(db: Db, queueRepository?: string) {
  const policy = readPolicy(db);
  const projects = listProjects(db);
  const hosts = listHosts(db);
  const hostIndex = byId(hosts);
  const slots = listActiveSlots(db);
  const leases = listOpenLeases(db);
  const leaseByRun = new Map(leases.map((lease) => [lease.run_id, lease]));
  const leaseBySlot = new Map(leases.map((lease) => [lease.host_slot_id, lease]));
  const cards = all<CardRow>(db, "SELECT * FROM card ORDER BY id");
  const cardIndex = byId(cards);
  const mergeStateFor = coreMergeStates(db, queueRepository);
  const pendingMergeAcks = pendingExternalMergeAcks(db);
  const deadlines = coreDeadlines(db);
  const waiting = all<{ card_id: number; deadline_at: number }>(db, `SELECT c.id AS card_id, min(w.deadline_at) AS deadline_at
    FROM wait_deadline w LEFT JOIN batch_card m ON m.batch_id = w.batch_id AND m.state IN ('queued', 'active')
    JOIN card c ON c.id = coalesce(w.card_id, m.card_id) WHERE w.deadline_at IS NOT NULL AND w.key GLOB 'schedule:*' GROUP BY c.id`);
  for (const { card_id, deadline_at } of waiting) {
    deadlines.set(card_id, Math.min(deadlines.get(card_id) ?? Infinity, deadline_at));
  }
  const runs = all<RunRow>(db, "SELECT * FROM run ORDER BY id").map(withStartReportEvidence);
  const runsByCard = group(runs, (r) => r.card_id);
  const findings = group(all<ReviewFindingRow>(db, "SELECT * FROM review_finding ORDER BY id"), (f) => f.run_id);
  const needs = all<NeedsOwnerRow>(db, "SELECT * FROM needs_owner ORDER BY id").map(needInfo);
  const cardNeeds = group(needs.filter((row) => !advisoryNeed(row.kind) && row.card_id !== null), (row) => row.card_id!);
  const batchNeeds = group(needs.filter((row) => !advisoryNeed(row.kind) && row.batch_id !== null), (row) => row.batch_id!);
  const intervals = group(all<StageIntervalRow>(db, "SELECT * FROM stage_interval ORDER BY id"), (row) => row.card_id);
  const deps = group(all<Dependency>(db, "SELECT card_id, depends_on_card_id, waived_at FROM card_dependency ORDER BY id"), (row) => row.card_id);
  const batches = all<BatchRow>(db, "SELECT * FROM batch ORDER BY id");
  const members = all<BatchCardRow>(db, "SELECT * FROM batch_card ORDER BY position, id");
  const membersByBatch = group(members, (row) => row.batch_id);
  const unfinished = members.filter((row) => row.state === "queued" || row.state === "active");
  const openMembers = new Map(unfinished.map((member) => [member.card_id, member]));
  const openRuns = runs.filter((r) => isOpenRunState(r.state));
  const openRunByCard = new Map(openRuns.map((r) => [r.card_id, r]));
  const batchViews = new Map<number, BatchInfo>(batches.map((batch) => {
    const batchMembers = membersByBatch.get(batch.id) ?? [];
    return [batch.id, {
      ...batch,
      members: batchMembers.filter((row) => row.state !== "removed"),
      open_runs: batchMembers.flatMap((row) => {
        if (!["queued", "active"].includes(row.state)) return [];
        const run = openRunByCard.get(row.card_id);
        return run ? [run] : [];
      }),
      needs: batchNeeds.get(batch.id) ?? [],
    }];
  }));
  const schedulerSlots: SlotInfo[] = slots.map((slot) => ({
    id: slot.id, host_id: slot.host_id, host_name: hostIndex.get(slot.host_id)!.name,
    host_enabled: Boolean(hostIndex.get(slot.host_id)!.enabled), role: slot.role,
    run_id: leaseBySlot.get(slot.id)?.run_id ?? null,
  }));
  const schedulerBatches = batches.map((batch) => {
    const view = batchViews.get(batch.id)!;
    const active = view.members.filter((member) => member.state === "queued" || member.state === "active");
    return {
      ...batch,
      open_runs: view.open_runs.length,
      unfinished: active.length,
      open_needs: view.needs.filter((n) => n.resolved_at === null).length +
        active.reduce((sum, m) => sum + (cardNeeds.get(m.card_id) ?? []).filter((n) => n.resolved_at === null).length, 0),
    };
  });

  function view(cardId?: number, batchId?: number): View {
    const card = cardId === undefined ? undefined : cardIndex.get(cardId);
    const cardRuns = cardId === undefined ? [] : runsByCard.get(cardId) ?? [];
    const membership = cardId === undefined ? null : openMembers.get(cardId) ?? null;
    return {
      card: card ? { ...card, waiting_on: intervals.get(card.id)?.find((row) => row.left_at === null)?.waiting_on ?? null } : null,
      runs: cardRuns.map((r) => ({
        ...r, slot_id: leaseByRun.get(r.id)?.host_slot_id ?? null,
        result: r.result === null ? null : JSON.parse(r.result) as unknown,
      })),
      findings: cardRuns.flatMap((r) => findings.get(r.id) ?? []),
      needs: card ? cardNeeds.get(card.id) ?? [] : [],
      dependencies: card ? (deps.get(card.id) ?? []).map((d) => ({
        card_id: d.depends_on_card_id, stage: cardIndex.get(d.depends_on_card_id)!.stage, waived: d.waived_at !== null,
        awaiting_merge_ack: pendingMergeAcks.has(d.depends_on_card_id),
      })) : [],
      membership,
      ...(card === undefined ? {} : mergeStateFor(card.id, card.project_id)),
      batch: batchViews.get(batchId ?? membership?.batch_id ?? 0) ?? null,
    };
  }

  return {
    projects, hosts, slots, cards, batches, needs, intervals, findings, runsByCard, leaseByRun, membersByBatch,
    schedulerSlots, schedulerBatches, deadlines, pendingMergeAcks, policy, view,
  };
}
