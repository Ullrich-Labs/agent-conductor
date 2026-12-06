// Applies engine Change lists to a real in-memory task-3 SQLite database (src/db) and verifies
// database rules 7, 13, 19 and 20 (rule E20).

import assert from "node:assert/strict";
import {
  acquireLease,
  addCardToBatch,
  addDependency,
  addFinding,
  addSlot,
  all,
  enqueueOutbox,
  getBatch,
  getCard,
  getInstallationId,
  getOpenLease,
  getOpenStageInterval,
  insertBatch,
  insertCard,
  insertHost,
  insertProject,
  insertUser,
  isOpenRunState,
  listBatchCards,
  listCardHistory,
  listOpenNeedsOwner,
  listRunHistory,
  markFindingFixed,
  openDatabase,
  openNeedsOwner,
  recordEvent,
  recordNudge,
  reserveRun,
  resolveNeedsOwner,
  run as sqlRun,
  setBatchCardState,
  setBatchState,
  setCardHold,
  setCardPullRequest,
  setCardStage,
  setHostEnabled,
  SLOT_RUN_KINDS,
  transaction,
  transitionRun,
  updateRun,
  type BatchRow,
  type CardRow,
  type Db,
  type RunRow,
  type SlotLeaseRow,
} from "../../../src/db/index.ts";
import type { Change, Fact } from "./contract.ts";
import type { WorldSetup } from "./world.ts";

export interface DbContext {
  readonly db: Db;
  readonly installationId: string;
  readonly projectId: number;
  readonly userId: number;
  /** Maps logical world ids to real SQLite row ids (1-to-1 when seeded in the same order). */
  readonly cardIds: Map<number, number>;
  readonly hostIds: Map<number, number>;
  readonly slotIds: Map<number, number>;
  readonly batchIds: Map<number, number>;
  readonly batchCardIds: Map<number, number>;
  readonly runIds: Map<number, number>;
  readonly findingIds: Map<number, number>;
  readonly needsOwnerIds: Map<number, number>;
}

/** Creates an in-memory task-3 SQLite database matching a WorldSetup. */
export function createDbFromSetup(setup: WorldSetup, at = 1_000): DbContext {
  const db = openDatabase(":memory:");
  const installationId = getInstallationId(db);
  const userId = insertUser(db, "owner", at);
  const projectId = insertProject(db, { name: "proj", repo: "org/repo" }, at);

  const ctx: DbContext = {
    db,
    installationId,
    projectId,
    userId,
    cardIds: new Map(),
    hostIds: new Map(),
    slotIds: new Map(),
    batchIds: new Map(),
    batchCardIds: new Map(),
    runIds: new Map(),
    findingIds: new Map(),
    needsOwnerIds: new Map(),
  };

  for (let cardId = 1; cardId <= setup.cardCount; cardId++) {
    const sourceKey = String(cardId);
    const orderKey = cardId * 10;
    const dbCardId = insertCard(
      db,
      {
        project_id: projectId,
        source_key: sourceKey,
        title: `Task ${cardId}`,
        url: `https://github.com/org/repo/issues/${cardId}`,
        order_key: orderKey,
      },
      at,
      "test",
    );
    ctx.cardIds.set(cardId, dbCardId);
  }

  for (const [cardId, dependsOn] of setup.dependencies ?? []) {
    addDependency(db, ctx.cardIds.get(cardId)!, ctx.cardIds.get(dependsOn)!, at);
  }

  let logicalSlotId = 1;
  setup.hosts.forEach((hostDef, index) => {
    const logicalHostId = index + 1;
    const dbHostId = insertHost(db, { name: hostDef.name, enabled: hostDef.enabled ?? true }, at, userId);
    ctx.hostIds.set(logicalHostId, dbHostId);
    for (let s = 1; s <= hostDef.workerSlots; s++) {
      const dbSlotId = addSlot(db, dbHostId, "worker", at, userId);
      ctx.slotIds.set(logicalSlotId++, dbSlotId);
    }
    for (let s = 1; s <= hostDef.reviewerSlots; s++) {
      const dbSlotId = addSlot(db, dbHostId, "reviewer", at, userId);
      ctx.slotIds.set(logicalSlotId++, dbSlotId);
    }
  });

  let logicalBatchCardId = 1;
  setup.batches.forEach((batchDef, index) => {
    const logicalBatchId = index + 1;
    const dbBatchId = insertBatch(
      db,
      { project_id: projectId, name: `batch-${logicalBatchId}`, parallel_limit: batchDef.parallelLimit },
      at,
    );
    ctx.batchIds.set(logicalBatchId, dbBatchId);
    batchDef.cardIds.forEach((cardId, position) => {
      const dbBcId = addCardToBatch(db, { batch_id: dbBatchId, card_id: ctx.cardIds.get(cardId)!, position }, at);
      ctx.batchCardIds.set(logicalBatchCardId++, dbBcId);
    });
    if (batchDef.state !== "draft") {
      setBatchState(db, dbBatchId, batchDef.state, at);
    }
  });

  return ctx;
}

export interface LogicalIdsCreated {
  readonly createdRunIds: readonly number[];
  readonly createdNeedsOwnerIds: readonly number[];
  readonly createdFindingIds: readonly number[];
}

/**
 * Commits a list of engine changes to the real task-3 SQLite database in one transaction,
 * recording the fact audit event first so `needs_owner.cause_event_id` references it.
 * Throws immediately if any SQLite constraint, trigger, or data-access guard refuses a write.
 */
export function commitChangesToDb(
  ctx: DbContext,
  fact: Fact,
  changes: readonly Change[],
  now: number,
  created: LogicalIdsCreated,
  logicalNextBatchCardId?: number,
): void {
  let runIdx = 0;
  let findingIdx = 0;
  let needsOwnerIdx = 0;
  let nextBcId = logicalNextBatchCardId ?? ctx.batchCardIds.size + 1;

  transaction(ctx.db, () => {
    const factCardId = "cardId" in fact ? (ctx.cardIds.get(fact.cardId) ?? null) : null;
    const factRunId = "runId" in fact ? (ctx.runIds.get(fact.runId) ?? null) : null;
    const causeEventId = recordEvent(ctx.db, {
      at: now,
      kind: `fact.${fact.kind}`,
      card_id: factCardId,
      run_id: factRunId,
      actor: "engine",
      data: fact,
    });

    for (const change of changes) {
      switch (change.kind) {
        case "reserve_run": {
          const dbCardId = ctx.cardIds.get(change.cardId)!;
          const dbSlotId = ctx.slotIds.get(change.slotId)!;
          const dbHostId = ctx.hostIds.get(change.hostId)!;
          const dbParentId = change.parentRunId !== null ? (ctx.runIds.get(change.parentRunId) ?? null) : null;
          const row = reserveRun(
            ctx.db,
            {
              card_id: dbCardId,
              kind: change.runKind,
              deadline_at: change.deadlineAt,
              parent_run_id: dbParentId,
              host_id: dbHostId,
              runtime: change.runtime,
              model: change.model,
              effort: change.effort,
              base_sha: change.baseSha,
            },
            now,
            change.cause,
          );
          assert.equal(
            row.launch_key,
            change.launchKey,
            `E20: reserve_run launchKey (${change.launchKey}) did not match task-3 DB launch_key (${row.launch_key})`,
          );
          assert.equal(
            row.attempt,
            change.attempt,
            `E20: reserve_run attempt (${change.attempt}) did not match task-3 DB attempt (${row.attempt})`,
          );
          acquireLease(ctx.db, dbSlotId, row.id, now);
          const logicalId = created.createdRunIds[runIdx++];
          if (logicalId !== undefined) ctx.runIds.set(logicalId, row.id);
          break;
        }
        case "transition_run": {
          const dbRunId = ctx.runIds.get(change.runId)!;
          transitionRun(ctx.db, dbRunId, change.toState, change.at, change.cause, {
            ...(change.externalRef !== undefined ? { external_ref: change.externalRef } : {}),
            ...(change.headSha !== undefined ? { head_sha: change.headSha } : {}),
            ...(change.deadlineAt !== undefined ? { deadline_at: change.deadlineAt } : {}),
            ...(change.result !== undefined ? { result: change.result } : {}),
            ...(change.errorClass !== undefined ? { error_class: change.errorClass } : {}),
          });
          break;
        }
        case "update_run": {
          const dbRunId = ctx.runIds.get(change.runId)!;
          if (change.nudgeObservationId !== undefined) {
            recordNudge(ctx.db, dbRunId, change.nudgeObservationId);
          }
          const patch: {
            deadline_at?: number | null;
            cancel_requested_at?: number | null;
            external_ref?: string | null;
            error_class?: string | null;
          } = {};
          if (change.deadlineAt !== undefined) patch.deadline_at = change.deadlineAt;
          if (change.cancelRequestedAt !== undefined) patch.cancel_requested_at = change.cancelRequestedAt;
          if (change.externalRef !== undefined) patch.external_ref = change.externalRef;
          if (change.errorClass !== undefined) patch.error_class = change.errorClass;
          updateRun(ctx.db, dbRunId, patch);
          break;
        }
        case "move_card_stage": {
          const dbCardId = ctx.cardIds.get(change.cardId)!;
          setCardStage(ctx.db, dbCardId, {
            stage: change.toStage,
            waiting_on: change.waitingOn,
            at: change.at,
            actor: "engine",
            cause: change.cause,
          });
          break;
        }
        case "set_card_hold": {
          const dbCardId = ctx.cardIds.get(change.cardId)!;
          setCardHold(ctx.db, dbCardId, {
            hold: change.hold,
            reason: change.reason,
            owner_held: change.ownerHeld,
            at: change.at,
            actor: "engine",
          });
          break;
        }
        case "set_card_pull_request": {
          const dbCardId = ctx.cardIds.get(change.cardId)!;
          setCardPullRequest(ctx.db, dbCardId, {
            pr_number: change.prNumber,
            head_sha: change.headSha,
          });
          break;
        }
        case "observe_pull_request":
          sqlRun(ctx.db, "UPDATE card SET task_pull_request = :observation WHERE id = :id", {
            id: ctx.cardIds.get(change.cardId)!, observation: change.observedPr === null ? null : JSON.stringify(change.observedPr),
          });
          break;
        case "set_publication":
          sqlRun(ctx.db, "UPDATE card SET publication_run_id = :run, publication_deadline_at = :deadline WHERE id = :id", {
            id: ctx.cardIds.get(change.cardId)!,
            run: change.publication == null ? null : ctx.runIds.get(change.publication.runId)!,
            deadline: change.publication?.deadlineAt ?? null,
          });
          break;
        case "set_card_dependencies": {
          const dbCardId = ctx.cardIds.get(change.cardId)!;
          for (const dep of change.add ?? []) {
            addDependency(ctx.db, dbCardId, ctx.cardIds.get(dep)!, now);
          }
          for (const dep of change.remove ?? []) {
            sqlRun(
              ctx.db,
              "DELETE FROM card_dependency WHERE card_id = :card_id AND depends_on_card_id = :dep",
              { card_id: dbCardId, dep: ctx.cardIds.get(dep)! },
            );
          }
          break;
        }
        case "add_finding": {
          const dbRunId = ctx.runIds.get(change.runId)!;
          const dbFindingId = addFinding(
            ctx.db,
            { run_id: dbRunId, severity: change.severity, title: change.title, location: change.location },
            now,
          );
          const logicalId = created.createdFindingIds[findingIdx++];
          if (logicalId !== undefined) ctx.findingIds.set(logicalId, dbFindingId);
          break;
        }
        case "mark_finding_fixed": {
          const dbFindingId = ctx.findingIds.get(change.findingId);
          const dbFixRunId = ctx.runIds.get(change.fixedByRunId);
          if (dbFindingId !== undefined && dbFixRunId !== undefined) {
            markFindingFixed(ctx.db, dbFindingId, dbFixRunId);
          }
          break;
        }
        case "open_needs_owner": {
          const subject =
            change.cardId !== null
              ? { card_id: ctx.cardIds.get(change.cardId)! }
              : { batch_id: ctx.batchIds.get(change.batchId!)! };
          const dbEntryId = openNeedsOwner(
            ctx.db,
            {
              ...subject,
              kind: change.entryKind,
              run_id: change.runId == null ? null : ctx.runIds.get(change.runId),
              reason: change.reason,
              recommended_action: change.recommendedAction,
              options: change.options,
              cause_event_id: causeEventId,
            },
            change.at,
          );
          const logicalId = created.createdNeedsOwnerIds[needsOwnerIdx++];
          if (logicalId !== undefined) ctx.needsOwnerIds.set(logicalId, dbEntryId);
          break;
        }
        case "resolve_needs_owner": {
          const dbEntryId = ctx.needsOwnerIds.get(change.needsOwnerId);
          assert.ok(dbEntryId !== undefined, `E20: resolve_needs_owner for unknown entry ${change.needsOwnerId}`);
          const resolved = resolveNeedsOwner(ctx.db, dbEntryId, {
            resolution: change.resolution,
            resolved_by: change.resolvedBy === null ? null : ctx.userId,
            at: change.at,
          });
          assert.ok(resolved, `E20: resolve_needs_owner failed for already-resolved entry ${change.needsOwnerId}`);
          break;
        }
        case "enqueue_outbox": {
          const dk = change.dedupeKey;
          const dbRunId = change.runId !== null ? (ctx.runIds.get(change.runId) ?? null) : null;
          const dbCardId = change.cardId !== null ? (ctx.cardIds.get(change.cardId) ?? null) : null;
          enqueueOutbox(
            ctx.db,
            {
              kind: change.outboxKind,
              dedupe_key: dk,
              payload: change.payload,
              run_id: dbRunId,
              card_id: dbCardId,
              next_attempt_at: change.nextAttemptAt,
            },
            now,
          );
          break;
        }
        case "set_batch_state": {
          const dbBatchId = ctx.batchIds.get(change.batchId)!;
          setBatchState(ctx.db, dbBatchId, change.state, change.at);
          break;
        }
        case "set_batch_card_state": {
          const dbBcId = ctx.batchCardIds.get(change.batchCardId)!;
          setBatchCardState(ctx.db, dbBcId, change.state);
          break;
        }
        case "add_batch_card": {
          const dbBatchId = ctx.batchIds.get(change.batchId)!;
          const dbCardId = ctx.cardIds.get(change.cardId)!;
          const dbBcId = addCardToBatch(
            ctx.db,
            { batch_id: dbBatchId, card_id: dbCardId, position: change.position },
            now,
          );
          ctx.batchCardIds.set(nextBcId++, dbBcId);
          break;
        }
        case "set_host_enabled": {
          const dbHostId = ctx.hostIds.get(change.hostId)!;
          setHostEnabled(ctx.db, dbHostId, change.enabled, change.at, ctx.userId);
          break;
        }
        case "record_extra_allowance": {
          // Recorded in audit log for traceability; no separate table in slice 1.
          recordEvent(ctx.db, {
            at: now,
            kind: "card.extra_allowance",
            card_id: ctx.cardIds.get(change.cardId) ?? null,
            actor: "owner",
            data: change,
          });
          break;
        }
      }
    }
  });
}

/**
 * Verifies task-3 database rules 7, 13, 19 and 20 directly against the SQLite tables (rule E20).
 */
export function assertTask3DbRules(db: Db, context = ""): void {
  const runs = all<RunRow>(db, "SELECT * FROM run ORDER BY id");
  const cards = all<CardRow>(db, "SELECT * FROM card ORDER BY id");
  const batches = all<BatchRow>(db, "SELECT * FROM batch ORDER BY id");

  // DB Rule 7: An open run of kind work, review, fix or gate holds exactly one open slot lease; closed holds none.
  for (const r of runs) {
    const lease = getOpenLease(db, r.id);
    if (isOpenRunState(r.state) && SLOT_RUN_KINDS.includes(r.kind)) {
      assert.ok(lease !== undefined, `E20/DB-rule-7 (${context}): open ${r.kind} run ${r.id} has no open slot_lease`);
    } else if (!isOpenRunState(r.state)) {
      assert.equal(lease, undefined, `E20/DB-rule-7 (${context}): closed run ${r.id} still holds open slot_lease`);
    }
  }
  const openLeases = all<SlotLeaseRow>(db, "SELECT * FROM slot_lease WHERE released_at IS NULL");
  for (const lease of openLeases) {
    const ownerRun = runs.find((r) => r.id === lease.run_id);
    assert.ok(
      ownerRun !== undefined && isOpenRunState(ownerRun.state),
      `E20/DB-rule-7 (${context}): open lease ${lease.id} belongs to non-open run ${lease.run_id}`,
    );
  }

  // DB Rule 13: Every card has exactly one open stage interval matching its current stage.
  for (const card of cards) {
    const openInterval = getOpenStageInterval(db, card.id);
    assert.ok(openInterval !== undefined, `E20/DB-rule-13 (${context}): card ${card.id} has no open stage_interval`);
    assert.equal(
      openInterval.stage,
      card.stage,
      `E20/DB-rule-13 (${context}): card ${card.id} open interval stage (${openInterval.stage}) != card.stage (${card.stage})`,
    );
  }

  // DB Rule 19: Every run.state and card.stage change has its unbroken log chain in run_transition / event.
  for (const r of runs) {
    const history = listRunHistory(db, r.id);
    assert.ok(history.length >= 1, `E20/DB-rule-19 (${context}): run ${r.id} has no run_transition rows`);
    assert.equal(history[0]!.from_state, null, `E20/DB-rule-19 (${context}): run ${r.id} first transition from_state != null`);
    assert.equal(
      history[0]!.to_state,
      "reserved",
      `E20/DB-rule-19 (${context}): run ${r.id} first transition to_state != reserved`,
    );
    for (let i = 1; i < history.length; i++) {
      assert.equal(
        history[i]!.from_state,
        history[i - 1]!.to_state,
        `E20/DB-rule-19 (${context}): run ${r.id} transition gap at index ${i}`,
      );
    }
    assert.equal(
      history.at(-1)!.to_state,
      r.state,
      `E20/DB-rule-19 (${context}): run ${r.id} last transition (${history.at(-1)!.to_state}) != run.state (${r.state})`,
    );
  }

  for (const card of cards) {
    const history = listCardHistory(db, card.id, 10_000);
    const created = history.filter((e) => e.kind === "card.created");
    assert.equal(created.length, 1, `E20/DB-rule-19 (${context}): card ${card.id} should have 1 card.created event`);
    let currentStage = "up_next";
    for (const ev of history) {
      if (ev.kind !== "card.stage") continue;
      const data = JSON.parse(ev.data ?? "{}") as { from?: string; to?: string };
      assert.equal(
        data.from,
        currentStage,
        `E20/DB-rule-19 (${context}): card ${card.id} stage event from=${data.from} != expected ${currentStage}`,
      );
      assert.ok(typeof data.to === "string" && data.to !== currentStage);
      currentStage = data.to;
    }
    assert.equal(
      currentStage,
      card.stage,
      `E20/DB-rule-19 (${context}): card ${card.id} logged stage (${currentStage}) != card.stage (${card.stage})`,
    );
  }

  // DB Rule 20: A batch is `done` exactly when every card in it is finished or removed (and no open runs).
  for (const batch of batches) {
    const members = listBatchCards(db, batch.id, true);
    const activeCardIds = new Set(members.filter((m) => m.state !== "removed").map((m) => m.card_id));
    const openBatchRuns = runs.filter((r) => activeCardIds.has(r.card_id) && isOpenRunState(r.state));
    const allEnded = members.every((m) => m.state === "finished" || m.state === "removed");

    if (batch.state === "done") {
      assert.ok(allEnded, `E20/DB-rule-20 (${context}): batch ${batch.id} is done with unfinished members`);
      assert.equal(openBatchRuns.length, 0, `E20/DB-rule-20 (${context}): batch ${batch.id} is done with open runs`);
      // Double-check batch still exists cleanly via getBatch
      assert.equal(getBatch(db, batch.id)?.state, "done");
    } else if (batch.state === "running" && members.length > 0) {
      assert.ok(
        !(allEnded && openBatchRuns.length === 0),
        `E20/DB-rule-20 (${context}): running batch ${batch.id} has all members finished/removed and 0 open runs but is not done`,
      );
    }
  }

  // Also verify E16 directly in the SQLite tables: card.hold === 'owner' iff open needs_owner exists for card.
  const openNeeds = listOpenNeedsOwner(db);
  for (const card of cards) {
    const dbCard = getCard(db, card.id)!;
    const cardNeeds = openNeeds.filter((n) => n.card_id === card.id);
    assert.equal(
      dbCard.hold === "owner",
      cardNeeds.length > 0,
      `E20/E16 (${context}): DB card ${card.id} hold=${dbCard.hold} with ${cardNeeds.length} open needs_owner rows`,
    );
  }
}
