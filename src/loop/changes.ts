import {
  acquireLease, addCardToBatch, addDependency, addFinding, alertDedupeKey, enqueueOutbox, getRun, getRunByLaunchKey, isOpenRunState,
  markFindingFixed, openNeedsOwner, recordEvent, recordNudge, reserveRun, resolveNeedsOwner, setBatchCardState,
  setBatchState, settleClosedStart, setCardHold, setCardPullRequest, setCardStage, setCardWaitingOn, transitionRun, updateRun,
  waiveDependency, type Db,
} from "../db/index.ts";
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
      case "run_state":
        transitionRun(db, change.run_id, change.to, change.at, change.cause, change.patch);
        if (!isOpenRunState(change.to) && (change.cause === "OwnerDecision" || change.cause === "RunReported")) {
          settleClosedStart(db, getRun(db, change.run_id)!, at);
        }
        break;
      case "run_set": updateRun(db, change.run_id, change.patch, at); break;
      case "run_nudge": recordNudge(db, change.run_id, change.observation_id, at); break;
      case "card_stage":
        setCardStage(db, change.card_id, { ...change, stage: change.to, actor });
        break;
      case "card_waiting": setCardWaitingOn(db, change.card_id, change.waiting_on, change.at); break;
      case "card_hold": setCardHold(db, change.card_id, { ...change, actor }); break;
      case "card_pr": setCardPullRequest(db, change.card_id, change); break;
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
          recommended_action: change.options[0] ?? null, run_id: change.run_id, dependency_ids: change.dependency_ids,
        }, change.at);
        const alertKey = alertDedupeKey(id);
        enqueueOutbox(db, {
          kind: "alert", dedupe_key: alertKey, payload: { needs_owner_id: id }, card_id: change.card_id,
        }, change.at);
        break;
      }
      case "need_resolve": resolveNeedsOwner(db, change.need_id, change); break;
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
