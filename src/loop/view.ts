import * as db from "../db/index.ts";
import { coreMergeState, pendingExternalMergeAcks } from "../db/gate.ts";
import type { BatchInfo, BatchLoad, NeedInfo, NeedKind, RunInfo, SlotInfo, View } from "../engine/index.ts";
import { hasStartReport } from "../runtime/reports.ts";

function need(row: db.NeedsOwnerRow): NeedInfo {
  const options: unknown = JSON.parse(row.options ?? "null");
  return {
    ...row,
    kind: row.kind as NeedKind,
    options: Array.isArray(options) ? options.filter((option): option is string => typeof option === "string") : [],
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
    needs: db.listNeedsOwnerFor(dbConn, { batch_id: id }).map(need),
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
      .filter((entry) => entry.kind !== "host_unhealthy").map(need),
    dependencies: dependencies.map((d) => ({
      card_id: d.depends_on_card_id, stage: d.stage, waived: d.waived_at !== null,
      awaiting_merge_ack: pendingMergeAcks?.has(d.depends_on_card_id),
    })),
    membership,
    batch,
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
    open_needs: batch.needs.filter((n) => n.resolved_at === null).length,
  }));
  const byBatch = new Map(loads.map((load) => [load.id, load]));
  for (const view of views) {
    byBatch.get(view.membership!.batch_id)!.open_needs += view.needs.filter((n) => n.resolved_at === null).length;
  }
  return { views, loads, slots: buildSlots(conn) };
}
