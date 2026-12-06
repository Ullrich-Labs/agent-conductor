import * as db from "../db/index.ts";
import type { Change } from "../engine/index.ts";

/** The caller owns the transaction containing the input fact and every change in this list. */
export function writeChanges(conn: db.Db, changes: readonly Change[], at: number): void {
  for (const change of changes) {
    switch (change.type) {
      case "run_reserve": {
        const row = db.reserveRun(conn, change, change.at);
        if (row.launch_key !== change.launch_key || row.attempt !== change.attempt) {
          throw new Error("The reserved run differs from the engine grant");
        }
        db.acquireLease(conn, change.slot_id, row.id, change.at);
        break;
      }
      case "run_state": {
        db.transitionRun(conn, change.run_id, change.to, change.at, change.cause, change.patch);
        if (!db.isOpenRunState(change.to) && (change.cause === "OwnerDecision" || change.cause === "RunReported")) {
          db.settleClosedStart(conn, db.getRun(conn, change.run_id)!, at);
        }
        break;
      }
      case "run_set":
        db.updateRun(conn, change.run_id, change.patch, at);
        break;
      case "run_nudge":
        db.recordNudge(conn, change.run_id, change.observation_id, at);
        break;
      case "card_stage":
        db.setCardStage(conn, change.card_id, {
          stage: change.to, waiting_on: change.waiting_on, at: change.at, actor: "engine", cause: change.cause,
        });
        break;
      case "card_waiting":
        db.setCardWaitingOn(conn, change.card_id, change.waiting_on, change.at);
        break;
      case "card_hold":
        db.setCardHold(conn, change.card_id, { hold: change.hold, reason: change.reason, at: change.at, actor: "engine" });
        break;
      case "card_pr":
        db.setCardPullRequest(conn, change.card_id, change);
        break;
      case "dependency_add":
        db.addDependency(conn, change.card_id, change.depends_on_card_id, change.at);
        break;
      case "dependency_waive":
        db.waiveDependency(conn, change.card_id, change.depends_on_card_id, change.at);
        break;
      case "finding_add":
        db.addFinding(conn, change, change.at);
        break;
      case "finding_fixed":
        db.markFindingFixed(conn, change.finding_id, change.fix_run_id);
        break;
      case "need_open":
        openNeed(conn, change);
        break;
      case "need_resolve": {
        db.resolveNeedsOwner(conn, change.need_id, change);
        if (change.resolved_by !== null) {
          const need = db.getNeedsOwner(conn, change.need_id)!;
          db.recordOwnerAction(conn, {
            user_id: change.resolved_by, kind: "decide", card_id: need.card_id,
            needs_owner_id: need.id, at: change.at, detail: { option: change.resolution },
          });
        }
        break;
      }
      case "outbox": {
        const runId = change.launch_key === null ? change.run_id : db.getRunByLaunchKey(conn, change.launch_key)!.id;
        db.enqueueOutbox(conn, { ...change, run_id: runId }, change.at);
        break;
      }
      case "batch_state":
        db.setBatchState(conn, change.batch_id, change.to, change.at);
        break;
      case "member_add":
        db.addCardToBatch(conn, change, change.at);
        break;
      case "member_state":
        db.setBatchCardState(conn, change.member_id, change.to);
        break;
    }
  }
}

function openNeed(conn: db.Db, change: Extract<Change, { type: "need_open" }>): void {
  const { card_id, batch_id, kind, reason, options, at, run_id, dependency_ids } = change;
  const cause = db.recordEvent(conn, {
    at, kind: "needs.open", card_id, run_id, actor: "engine", data: { kind, batch_id },
  });
  const subject = card_id !== null ? { card_id } : { batch_id: batch_id! };
  const id = db.openNeedsOwner(conn, {
    ...subject, kind, reason, options, recommended_action: options[0] ?? null,
    cause_event_id: cause, run_id, dependency_ids,
  }, at);
  const marker = db.alertDedupeKey(id);
  db.enqueueOutbox(conn, { kind: "alert", dedupe_key: marker, payload: { need: id }, card_id }, at);
}
