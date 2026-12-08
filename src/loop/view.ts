import * as db from "../db/index.ts";
import { coreMergeState, currentGate, currentGateTriage, pendingExternalMergeAcks } from "../db/gate.ts";
import type { BatchInfo, BatchLoad, NeedInfo, NeedKind, RunInfo, SlotInfo, View } from "../engine/index.ts";
import { advisoryNeed, NEED_OPTIONS } from "../engine/policy.ts";
import { dependencyDone, isFinalStage } from "../engine/want.ts";
import { hasStartReport } from "../runtime/reports.ts";

function need(row: db.NeedsOwnerRow): NeedInfo {
  const options: unknown = JSON.parse(row.options ?? "null");
  return {
    ...row,
    kind: row.kind as NeedKind,
    options: (row.kind === "batch_stuck" || row.kind === "task_issue_access") && (!Array.isArray(options) || options.length === 0)
      ? [...NEED_OPTIONS[row.kind]]
      : Array.isArray(options) ? options.filter((option): option is string => typeof option === "string") : [],
    dependency_ids: JSON.parse(row.dependency_ids ?? "null") as number[] | null,
  };
}

export function withStartReportEvidence(run: db.RunRow) {
  return { ...run, start_report_received: db.isOpenRunState(run.state) && hasStartReport(run) };
}

export function buildBatch(dbConn: db.Db, id: number, openRuns = db.listOpenRuns(dbConn)): BatchInfo | null {
  const row = db.getBatch(dbConn, id);
  if (row === undefined) return null;
  const members = db.listBatchCards(dbConn, id);
  const unfinished = new Set(members.filter(isUnfinished).map((m) => m.card_id));
  return {
    ...row,
    members,
    open_runs: openRuns.filter((r) => unfinished.has(r.card_id)).map(withStartReportEvidence),
    needs: db.listNeedsOwnerFor(dbConn, { batch_id: id }).filter((entry) => !advisoryNeed(entry.kind)).map(need),
  };
}

function isUnfinished(member: { state: db.BatchCardState }): boolean {
  return member.state === "queued" || member.state === "active";
}

interface ViewSubject {
  cardId?: number;
  batchId?: number;
  prNumber?: number;
}

/** Call inside the transaction that applies the fact for a consistent view. */
export function buildView(
  conn: db.Db, { cardId, batchId, prNumber }: ViewSubject, batches?: ReadonlyMap<number, BatchInfo>,
): View {
  const card = cardId === undefined ? undefined : db.getCard(conn, cardId);
  const membership = card === undefined ? null : db.getOpenMembership(conn, card.id) ?? null;
  const batchKey = batchId ?? membership?.batch_id;
  const batch = batchKey === undefined ? null : batches?.get(batchKey) ?? buildBatch(conn, batchKey);
  const rows = card === undefined ? [] : db.listCardRuns(conn, card.id);
  const runs: RunInfo[] = rows.map((r) => ({
    ...withStartReportEvidence(r),
    start_was_send: r.kind === "fix" && r.error_class === "refused_permanent"
      ? db.getOutboxByKey(conn, `send:${r.launch_key}`)?.kind === "send"
      : undefined,
    host_name: r.cancel_requested_at === null || r.host_id === null ? undefined : db.getHost(conn, r.host_id)?.name,
    slot_id: db.getOpenLease(conn, r.id)?.host_slot_id ?? null,
    observation_ids: db.listRunObservations(conn, r.id),
    result: JSON.parse(r.result ?? "null") as RunInfo["result"],
  }));
  const owner = card !== undefined && prNumber !== undefined
    ? db.findCardByPullRequest(conn, card.project_id, prNumber) : undefined;
  const dependencies = card === undefined ? [] : db.listDependencies(conn, card.id);
  const pendingMergeAcks = card && dependencies.length > 0 ? pendingExternalMergeAcks(conn, card.id) : undefined;
  return {
    card: card === undefined ? null : { ...card, waiting_on: db.getOpenStageInterval(conn, card.id)?.waiting_on ?? null },
    runs,
    findings: rows.flatMap((r) => db.listFindings(conn, r.id)),
    // A host incident is visible on the board and has no card decision or scheduling effect.
    needs: card === undefined ? [] : db.listNeedsOwnerFor(conn, { card_id: card.id })
      .filter((entry) => !advisoryNeed(entry.kind)).map(need),
    dependencies: dependencies.map((d) => ({
      card_id: d.depends_on_card_id, stage: d.stage, waived: d.waived_at !== null,
      awaiting_merge_ack: pendingMergeAcks?.has(d.depends_on_card_id),
    })),
    membership,
    batch,
    gate_triage: card?.stage === "gate" ? currentGateTriage(conn, card.id) : undefined,
    ...(card === undefined ? {} : coreMergeState(conn, card.id, card.project_id)),
    pr_owner_card_id: owner?.id === card?.id ? null : owner?.id ?? null,
  };
}

export function buildSlots(conn: db.Db): SlotInfo[] {
  const hosts = new Map(db.listHosts(conn).map((host) => [host.id, host]));
  const leases = new Map(db.listOpenLeases(conn).map((lease) => [lease.host_slot_id, lease.run_id]));
  return db.listActiveSlots(conn).map((slot) => {
    const host = hosts.get(slot.host_id)!;
    return {
      id: slot.id, host_id: host.id, host_name: host.name, host_enabled: host.enabled === 1,
      role: slot.role, run_id: leases.get(slot.id) ?? null,
    };
  });
}

export function buildSchedule(conn: db.Db) {
  const openRuns = db.listOpenRuns(conn);
  const batches = new Map<number, BatchInfo>();
  const cardIds = new Set<number>();
  for (const project of db.listProjects(conn)) {
    if (!project.enabled) continue;
    for (const row of db.listBatches(conn, project.id)) {
      if (row.state !== "running") continue;
      const batch = buildBatch(conn, row.id, openRuns)!;
      batches.set(batch.id, batch);
      for (const member of batch.members.filter(isUnfinished)) cardIds.add(member.card_id);
    }
  }
  const views = [...cardIds].map((cardId) => buildView(conn, { cardId }, batches));
  const loads: BatchLoad[] = [...batches.values()].map((batch) => ({
    id: batch.id,
    state: batch.state,
    parallel_limit: batch.parallel_limit,
    open_runs: batch.open_runs.length,
    unfinished: batch.members.filter(isUnfinished).length,
    open_needs: batch.needs.filter((n) => n.resolved_at === null && n.kind !== "batch_stuck").length,
  }));
  const byBatch = new Map(loads.map((load) => [load.id, load]));
  for (const view of views) {
    byBatch.get(view.membership!.batch_id)!.open_needs += view.needs.filter((n) => n.resolved_at === null).length;
  }
  return { views, loads, slots: buildSlots(conn) };
}

/** These cards are waiting for a prerequisite that the batch scheduler already tracks. */
export function trackedBatchDependencyWaits(conn: db.Db, views: readonly View[]): ReadonlySet<number> {
  const waiting = views.flatMap(({ card, membership, dependencies }) => {
    const pending = dependencies.filter((dependency) => !dependency.waived && !dependencyDone(dependency));
    return card && membership && pending.length > 0 ? [{ cardId: card.id, pending }] : [];
  });
  const ids = new Set(waiting.flatMap(({ pending }) => pending.map(({ card_id }) => card_id)));
  if (ids.size === 0) return new Set();
  const blockers = db.all<{ id: number }>(conn, `
    SELECT c.id FROM json_each(:ids) wanted
    JOIN card c ON c.id = wanted.value
    LEFT JOIN batch_card m ON m.card_id = c.id AND m.state IN ('queued', 'active')
    WHERE m.id IS NOT NULL OR c.stage <> 'up_next' OR c.hold <> 'none' OR c.owner_held = 1
      OR c.id IN (SELECT removed.card_id FROM batch_card removed JOIN batch b ON b.id = removed.batch_id
        WHERE removed.state = 'removed' AND b.state = 'stopped')`, { ids: JSON.stringify([...ids]) });
  const tracked = new Set(blockers.map(({ id }) => id));
  return new Set(waiting.filter(({ pending }) => pending.some(({ card_id }) => tracked.has(card_id))).map(({ cardId }) => cardId));
}

type PrerequisiteProgress = "progress" | "waiting" | "cycle";

type PrerequisiteFrame = {
  cardId: number;
  upstream: number[];
  next: number;
  status: PrerequisiteProgress;
};

type PrerequisiteRow = Pick<db.CardRow, "stage" | "project_id" | "owner_held" | "hold"> & {
  upstream_id: number | null;
  upstream_stage: db.CardRow["stage"] | null;
};

/** Share completed dependency and admission paths across all train fronts in this pass. */
export function trainPrerequisiteProgress(conn: db.Db, views: readonly View[], at: number) {
  const byId = new Map<number, View>();
  type FirstMember = Pick<db.BatchCardRow, "card_id" | "position">;
  const firstMembers = new Map<number, FirstMember | undefined>();
  for (const view of views) {
    if (view.card) byId.set(view.card.id, view);
    const member = view.membership;
    if (member && member.position < (firstMembers.get(member.batch_id)?.position ?? Infinity)) {
      firstMembers.set(member.batch_id, member);
    }
  }
  const ownerNeeds = db.listOpenNeedsOwner(conn).filter(({ kind, acknowledged_at }) => kind !== "train_stalled" && acknowledged_at === null);
  const cardNeeds = new Set(ownerNeeds.flatMap(({ card_id }) => card_id === null ? [] : [card_id]));
  const batchNeeds = new Set(ownerNeeds.flatMap(({ batch_id }) => batch_id === null ? [] : [batch_id]));
  const runsWithDeadlines = new Set(db.listOpenRuns(conn)
    .flatMap(({ card_id, deadline_at }) => deadline_at !== null && deadline_at > at ? [card_id] : []));
  const coreWaitsWithDeadlines = new Set(db.all<{ card_id: number }>(conn, `SELECT card_id FROM core_wait
    WHERE cause IN ('candidate', 'merge') AND deadline_at IS NOT NULL AND deadline_at > :at`, { at })
    .map(({ card_id }) => card_id));
  const results = new Map<number, PrerequisiteProgress>();
  let mergeAcks: ReturnType<typeof pendingExternalMergeAcks> | undefined;

  function firstMember(batchId: number) {
    if (!firstMembers.has(batchId)) {
      firstMembers.set(batchId, db.one<FirstMember>(conn, `SELECT card_id, position FROM batch_card
        WHERE batch_id = :batchId AND state IN ('queued', 'active') ORDER BY position LIMIT 1`, { batchId }));
    }
    return firstMembers.get(batchId);
  }

  function frame(cardId: number): PrerequisiteFrame {
    const view = byId.get(cardId);
    // Reach unselected cards without building a scheduling view or loading their run and decision history.
    const rows = view ? [] : db.all<PrerequisiteRow>(conn, `SELECT c.stage, c.project_id, c.owner_held, c.hold,
        upstream.id AS upstream_id, upstream.stage AS upstream_stage
      FROM card c LEFT JOIN card_dependency d ON d.card_id = c.id AND d.waived_at IS NULL
        AND c.stage NOT IN ('done', 'dropped')
      LEFT JOIN card upstream ON upstream.id = d.depends_on_card_id
      WHERE c.id = :cardId`, { cardId });
    const card = view?.card ?? rows[0];
    const result: PrerequisiteFrame = { cardId, upstream: [], next: 0, status: "waiting" };
    const admissionStage = card?.stage === "gate" || card?.stage === "merge";
    let member = view?.membership;
    if (!view && (admissionStage || batchNeeds.size > 0)) member = db.getOpenMembership(conn, cardId);
    const covered = cardNeeds.has(cardId) || (member != null && batchNeeds.has(member.batch_id));
    if (covered && card && (card.owner_held === 1 || card.hold === "blocked")) {
      // Releasing an explicit hold is actionable even if the card will still wait afterwards.
      result.status = "progress";
      return result;
    }
    if (card && !isFinalStage(card.stage)) {
      if (view) {
        result.upstream = view.dependencies.filter((dep) => !dep.waived && !dependencyDone(dep)).map((dep) => dep.card_id);
      } else {
        for (const { upstream_id, upstream_stage } of rows) {
          if (upstream_id !== null && (upstream_stage !== "done" ||
              (mergeAcks ??= pendingExternalMergeAcks(conn)).has(upstream_id))) {
            result.upstream.push(upstream_id);
          }
        }
      }
      if (admissionStage && member) {
        const core = view ?? coreMergeState(conn, cardId, card.project_id);
        if (!core.merge_intent_open && (card.stage === "gate" || core.core_merge)) {
          // Admission waits add a train edge even when a follower's gate can execute.
          const first = firstMember(member.batch_id);
          if (first && first.position < member.position) result.upstream.push(first.card_id);
        }
      }
    }
    const gate = card?.stage === "gate" ? currentGate(conn, cardId) : undefined;
    const liveGate = gate?.state === "running" && gate.deadline_at > at;
    if (covered || liveGate || coreWaitsWithDeadlines.has(cardId) || (result.upstream.length === 0 && runsWithDeadlines.has(cardId))) {
      result.status = "progress";
    }
    return result;
  }

  return (cardId: number): PrerequisiteProgress => {
    const cached = results.get(cardId);
    if (cached !== undefined) return cached;
    const stack = [frame(cardId)];
    const visiting = new Set([cardId]);
    while (stack.length > 0) {
      const current = stack[stack.length - 1]!;
      const nextId = current.upstream[current.next];
      if (current.status === "cycle" || nextId === undefined) {
        results.set(current.cardId, current.status);
        visiting.delete(current.cardId);
        stack.pop();
        continue;
      }
      const next = visiting.has(nextId) ? "cycle" : results.get(nextId);
      if (next === undefined) {
        stack.push(frame(nextId));
        visiting.add(nextId);
      } else {
        if (next !== "waiting") current.status = next;
        current.next++;
      }
    }
    return results.get(cardId)!;
  };
}
