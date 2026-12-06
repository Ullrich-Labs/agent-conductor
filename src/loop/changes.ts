import {
  acquireLease, addCardToBatch, addDependency, addFinding, alertDedupeKey, enqueueOutbox, getNeedsOwner, getRunByLaunchKey, isOpenRunState,
  markFindingFixed, openNeedsOwner, rearmCancel, recordEvent, recordNudge, reserveRun, resolveLabelDelivery, resolveNeedsOwner, setBatchCardState,
  setBatchState, setFixPublication, settleClosedStart, settleReportedStart, setCardHold, setCardPullRequest, setCardStage, setCardWaitingOn, transitionRun, updateRun,
  waiveDependency, type Db,
} from "../db/index.ts";
import { updateCardTaskPullRequest } from "../db/task-source.ts";
import type { Change } from "../engine/index.ts";

/** Apply the core's changes within the caller's transaction. Shared by the loop and HTTP commands. */
export function writeEngineChanges(db: Db, changes: readonly Change[], at: number, actor: string): void {
  for (const change of changes) {
    switch (change.type) {
      case "run_reserve": {
        const run = reserveRun(db, change, change.at);
        if (run.launch_key !== change.launch_key || run.attempt !== change.attempt) throw new Error("Run changed before reservation.");
        acquireLease(db, change.slot_id, run.id, change.at);
        break;
      }
      case "run_state": {
        const run = transitionRun(db, change.run_id, change.to, change.at, change.cause, change.patch);
        if (change.to === "running" && run.cancel_requested_at !== null && run.report_id !== null) {
          settleReportedStart(db, run, at);
        } else if (!isOpenRunState(change.to) && (change.cause === "OwnerDecision" || change.cause === "RunReported")) {
          settleClosedStart(db, run, at);
        }
        break;
      }
      case "run_set": updateRun(db, change.run_id, change.patch, at); break;
      case "run_nudge": recordNudge(db, change.run_id, change.observation_id, at); break;
      case "cancel_retry": rearmCancel(db, change.run_id, at); break;
      case "card_stage":
        setCardStage(db, change.card_id, { ...change, stage: change.to, actor });
        break;
      case "card_waiting": setCardWaitingOn(db, change.card_id, change.waiting_on, change.at); break;
      case "card_hold": setCardHold(db, change.card_id, { ...change, actor }); break;
      case "card_pr": setCardPullRequest(db, change.card_id, change); break;
      case "card_pr_observed": updateCardTaskPullRequest(db, change.card_id, change.observation); break;
      case "fix_publication": setFixPublication(db, change.card_id, change.run_id, change.deadline_at); break;
      case "dependency_add": addDependency(db, change.card_id, change.depends_on_card_id, change.at); break;
      case "dependency_waive": waiveDependency(db, change.card_id, change.depends_on_card_id, change.at); break;
      case "finding_add": addFinding(db, change, change.at); break;
      case "finding_fixed": markFindingFixed(db, change.finding_id, change.fix_run_id); break;
      case "need_open": {
        const cause = recordEvent(db, {
          at: change.at, kind: "need.opened", card_id: change.card_id, actor,
          data: { batch_id: change.batch_id, kind: change.kind },
        });
        const subject = change.card_id === null ? { batch_id: change.batch_id! } : { card_id: change.card_id };
        const id = openNeedsOwner(db, {
          ...subject, kind: change.kind, reason: change.reason, cause_event_id: cause, options: change.options,
          recommended_action: change.kind === "label_delivery_unclear" ? null : change.options[0] ?? null,
          run_id: change.run_id, dependency_ids: change.dependency_ids, outbox_id: change.outbox_id,
        }, change.at);
        const alertKey = alertDedupeKey(id);
        enqueueOutbox(db, {
          kind: "alert", dedupe_key: alertKey, payload: { needs_owner_id: id }, card_id: change.card_id,
        }, change.at);
        break;
      }
      case "need_resolve": {
        if (!resolveNeedsOwner(db, change.need_id, change)) break;
        if (change.resolution === "label_applied" || change.resolution === "label_not_applied") {
          const need = getNeedsOwner(db, change.need_id);
          if (need?.kind !== "label_delivery_unclear" || need.outbox_id === null || need.card_id === null ||
              !resolveLabelDelivery(db, need.outbox_id, need.card_id, change.resolution === "label_applied", at)) {
            throw new Error("The label review no longer matches a failed outbox action.");
          }
        }
        break;
      }
      case "outbox": {
        const runId = change.run_id ?? (change.launch_key === null ? null : getRunByLaunchKey(db, change.launch_key)?.id);
        if (runId === undefined) throw new Error("Missing run for outside action.");
        enqueueOutbox(db, { ...change, run_id: runId }, change.at);
        break;
      }
      case "batch_state": setBatchState(db, change.batch_id, change.to, change.at); break;
      case "member_add": addCardToBatch(db, change, change.at); break;
      case "member_state": setBatchCardState(db, change.member_id, change.to); break;
    }
  }
}
