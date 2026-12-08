import {
  run as execute, acquireLease, addCardToBatch, addDependency, addFinding, enqueueOutbox, getNeedsOwner, getRunByLaunchKey, isOpenRunState,
  markFindingFixed, rearmCancel, recordEvent, recordNudge, reserveRun, resolveLabelDelivery, resolveNeedsOwner, setBatchCardState,
  setBatchState, setPublication, settleClosedStart, settleReportedStart, setCardHold, setCardPullRequest, setCardStage, setCardWaitingOn, transitionRun, updateRun,
  waiveDependency, type Db,
} from "../db/index.ts";
import { updateCardTaskPullRequest } from "../db/task-source.ts";
import { recordDefectFollowup, recordEffectiveSettings, recordRoutingContext } from "../db/routing-evidence.ts";
import type { Change, Policy } from "../engine/index.ts";
import { recordBatchForecast } from "../insights/batch-data.ts";
import { openAlertedNeed } from "./owner-alerts.ts";

/** Apply the core's changes within the caller's transaction. Shared by the loop and HTTP commands. */
export function writeEngineChanges(db: Db, changes: readonly Change[], at: number, actor: string, policy: Policy, eventId?: number): void {
  for (const change of changes) {
    switch (change.type) {
      case "run_reserve": {
        const run = reserveRun(db, change, change.at);
        if (run.launch_key !== change.launch_key || run.attempt !== change.attempt) throw new Error("Run changed before reservation.");
        recordRoutingContext(db, run, policy);
        acquireLease(db, change.slot_id, run.id, change.at);
        if (change.gate_attempt_id !== undefined && !execute(db, `UPDATE gate_triage SET run_id = :runId
          WHERE gate_attempt_id = :attemptId AND run_id IS NULL`, { runId: run.id, attemptId: change.gate_attempt_id })) {
          throw new Error("The failed gate attempt already has a triage run.");
        }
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
      case "run_effective_settings":
        if (eventId === undefined) throw new Error("Effective settings require an audited engine fact.");
        recordEffectiveSettings(db, change, at, eventId);
        break;
      case "run_nudge": recordNudge(db, change.run_id, change.observation_id, at); break;
      case "cancel_retry": rearmCancel(db, change.run_id, at); break;
      case "card_stage":
        setCardStage(db, change.card_id, { ...change, stage: change.to, actor });
        break;
      case "card_waiting": setCardWaitingOn(db, change.card_id, change.waiting_on, change.at); break;
      case "card_hold": setCardHold(db, change.card_id, { ...change, actor }); break;
      case "gate_review": {
        execute(db, `INSERT INTO gate_review (card_id, review_run_id, pr_number, head_sha)
          VALUES (:card_id, :review_run_id, :pr_number, :head_sha)`, {
          card_id: change.card_id, review_run_id: change.review_run_id, pr_number: change.pr_number, head_sha: change.head_sha,
        });
        break;
      }
      case "core_retry":
        if (change.kind === "gate_failed") {
          execute(db, `UPDATE gate_attempt SET invalidated_at = :at WHERE card_id = :card_id
            AND invalidated_at IS NULL AND state = 'failed'`, { at, card_id: change.card_id });
        }
        execute(db, `UPDATE core_wait SET surfaced = 0,
          deadline_at = CASE
          WHEN :kind = 'merge_wait' AND (cause = 'candidate' OR (cause = 'merge' AND EXISTS (
            SELECT 1 FROM merge_intent i JOIN outbox o ON o.id = i.outbox_id
            WHERE o.card_id = :id AND i.resolved_at IS NULL
          ))) THEN :at + timeout_ms
          ELSE NULL END WHERE card_id = :id`, { id: change.card_id, kind: change.kind, at });
        break;
      case "card_pr": setCardPullRequest(db, change.card_id, change); break;
      case "card_pr_observed": updateCardTaskPullRequest(db, change.card_id, change.observation); break;
      case "card_publication": setPublication(db, change.card_id, change.run_id, change.deadline_at); break;
      case "dependency_add": addDependency(db, change.card_id, change.depends_on_card_id, change.at); break;
      case "dependency_waive": waiveDependency(db, change.card_id, change.depends_on_card_id, change.at); break;
      case "finding_add": addFinding(db, change, change.at); break;
      case "finding_fixed": markFindingFixed(db, change.finding_id, change.fix_run_id); break;
      case "defect_followup": recordDefectFollowup(db, change); break;
      case "need_open": {
        const cause = recordEvent(db, {
          at: change.at, kind: "need.opened", card_id: change.card_id, actor,
          data: { batch_id: change.batch_id, kind: change.kind },
        });
        const subject = change.card_id === null ? { batch_id: change.batch_id! } : { card_id: change.card_id };
        openAlertedNeed(db, {
          ...subject, kind: change.kind, reason: change.reason, cause_event_id: cause, options: change.options,
          recommended_action: change.kind === "label_delivery_unclear" ? null : change.options[0] ?? null,
          run_id: change.run_id, dependency_ids: change.dependency_ids, outbox_id: change.outbox_id,
        }, change.at);
        break;
      }
      case "need_acknowledge":
        execute(db, `UPDATE needs_owner SET acknowledged_at = :at
          WHERE id = :id AND kind = 'task_issue_access' AND resolved_at IS NULL AND acknowledged_at IS NULL`,
        { id: change.need_id, at: change.at });
        break;
      case "need_resolve": {
        if (!resolveNeedsOwner(db, change.need_id, change)) break;
        if (change.owner_decision) {
          // Inspection can start a gate before a candidate wait exists. Save the boundary without arming a wait.
          execute(db, `INSERT INTO core_wait(card_id, cause, timeout_ms, gate_restart_after_id)
            SELECT a.card_id, 'candidate', a.deadline_at - a.started_at, a.id
            FROM gate_attempt a JOIN needs_owner n ON n.card_id = a.card_id
            WHERE n.id = :id ORDER BY a.id DESC LIMIT 1
            ON CONFLICT(card_id) DO UPDATE SET gate_restart_after_id = excluded.gate_restart_after_id`,
          { id: change.need_id });
        }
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
      case "batch_state":
        setBatchState(db, change.batch_id, change.to, change.at);
        if (change.from === "draft" && change.to === "running") recordBatchForecast(db, change.batch_id);
        break;
      case "member_add": addCardToBatch(db, change, change.at); break;
      case "member_state": setBatchCardState(db, change.member_id, change.to); break;
    }
  }
}
