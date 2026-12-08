import * as db from "../db/index.ts";
import { externalMergeAcknowledgments } from "../db/gate.ts";
import { recordedEffectiveSettings } from "../db/routing-evidence.ts";
import { apply, type ApplyResult, type Change, type Fact, type Policy } from "../engine/index.ts";
import type { TaskFact } from "../task-source/sync.ts";
import { publicationReviewHead } from "../engine/want.ts";
import { sanitizeTriageResult } from "../triage-evidence.ts";
import { writeEngineChanges } from "./changes.ts";
import { buildView } from "./view.ts";

export type FactPolicy = Policy | ((projectId?: number) => Policy);

/** In a write transaction, so audit, view, and changes all see the same state. */
export function applyFact(conn: db.Db, fact: Fact, at: number, policy: FactPolicy, actor: string): ApplyResult {
  if (fact.type !== "HostChanged") return applyToSubject(conn, fact, at, policy, actor);
  const entries = db.listOpenNeedsOwner(conn).filter((need) => need.kind === "cannot_place" && need.card_id !== null);
  const results = fact.enabled ? entries.map((need) => applyToSubject(conn, fact, at, policy, actor, need.card_id!)) : [];
  const changes = results.flatMap((result) => result.changes);
  if (results.length === 0) db.recordEvent(conn, { kind: fact.type, at, actor, data: fact });
  return { changes, reason: changes.length ? "applied" : "unchanged" };
}

function subject(conn: db.Db, fact: Fact) {
  if (fact.type === "PublicationDeadlinePassed") return { cardId: fact.card_id, runId: fact.run_id };
  if ("run_id" in fact) {
    const run = db.getRun(conn, fact.run_id);
    return { cardId: run?.card_id, runId: run?.id };
  }
  if (fact.type === "OwnerDecision") {
    const need = db.getNeedsOwner(conn, fact.need_id);
    return { cardId: need?.card_id ?? undefined, batchId: need?.batch_id ?? undefined, runId: need?.run_id ?? undefined };
  }
  if (fact.type === "RunReported") {
    const run = db.getRunByLaunchKey(conn, fact.launch_key);
    const number = (fact.result as { pr_number?: unknown } | null)?.pr_number;
    return {
      cardId: fact.card_id, runId: run?.id,
      prNumber: typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? number : undefined,
    };
  }
  if (fact.type === "PullRequestObserved") return { cardId: fact.card_id, prNumber: fact.number };
  if (fact.type === "BatchCommand" || fact.type === "BatchStuck" || (fact.type === "ProcessingFailed" && "batch_id" in fact)) {
    return { batchId: fact.batch_id, cardId: fact.type === "BatchCommand" ? fact.card_id : undefined };
  }
  return { cardId: "card_id" in fact ? fact.card_id : undefined };
}

function applyToSubject(
  conn: db.Db, fact: Fact, at: number, policy: FactPolicy, actor: string, cardIdOverride?: number, recorded = false,
): ApplyResult {
  const target = subject(conn, fact);
  const view = buildView(conn, { ...target, cardId: cardIdOverride ?? target.cardId });
  const settingsFact = fact.type === "RunSettingsObserved" || fact.type === "RunSettingsConflicted";
  if (settingsFact) {
    const run = view.runs.find(({ id }) => id === fact.run_id);
    if (run) run.effective_settings = recordedEffectiveSettings(conn, run.id, at);
  }
  const current = typeof policy === "function" ? policy(view.card?.project_id ?? (target.batchId === undefined ? undefined : db.getBatch(conn, target.batchId)?.project_id)) : policy;
  if (fact.type === "OwnerDecision" && fact.option === "review_current_head" && view.card !== null) {
    const pr = publicationReviewHead(view);
    if (pr !== null) view.pr_owner_card_id = db.findCardByPullRequest(conn, view.card.project_id, pr.number)?.id ?? null;
  }
  const input = fact.type === "RunReported" && view.runs.some((run) => run.id === target.runId && run.kind === "triage")
    ? { ...fact, result: sanitizeTriageResult(fact.result) } : fact;
  const result = apply(view, input, at, current);
  let eventId: number | undefined;
  if (!recorded && ((fact.type !== "RefreshWait" && !settingsFact) || result.reason === "applied")) {
    // Reports are stored on their run when accepted. The audit keeps the key and disposition even for invalid reports.
    const detail = fact.type === "RunReported" ? { launch: fact.launch_key } : fact;
    eventId = db.recordEvent(conn, {
      at, kind: fact.type, card_id: view.card?.id, run_id: target.runId, actor,
      data: { fact: detail, outcome: result.reason },
    });
  }
  if (fact.type === "OwnerDecision" && fact.user_id != null && result.reason === "applied") {
    db.recordOwnerAction(conn, { user_id: fact.user_id, kind: "decide", card_id: view.card?.id,
      needs_owner_id: fact.need_id, at, detail: { option: fact.option, ...(fact.pull_request && { pullRequest: fact.pull_request }) } });
  }
  writeEngineChanges(conn, result.changes, at, actor, current, eventId);
  notifyDependents(conn, result.changes, at, policy);
  return result;
}

/** Apply dependent-card facts within the transaction that changed the dependency. */
export function notifyDependents(conn: db.Db, changes: readonly Change[], at: number, policy: FactPolicy): void {
  for (const change of changes) {
    let id: number | undefined;
    if (change.type === "card_stage" && (change.to === "dropped" || change.to === "done")) {
      id = change.card_id;
    } else if (change.type === "need_resolve" && change.resolution === "acknowledge") {
      id = db.one<{ card_id: number }>(conn, `SELECT card_id FROM (${externalMergeAcknowledgments})
        WHERE need_id = :need_id`, { need_id: change.need_id })?.card_id;
    }
    if (id === undefined) continue;
    const dependents = db.all<{ card_id: number }>(conn, `SELECT card_id FROM card_dependency
      WHERE depends_on_card_id = :id AND waived_at IS NULL ORDER BY card_id`, { id });
    for (const { card_id } of dependents) {
      applyToSubject(conn, { type: "TaskChanged", card_id, closed: false }, at, policy, "engine");
    }
  }
}

/** syncProjectTasks already wrote the source fact event in this transaction. */
export function applyTaskFact(conn: db.Db, fact: TaskFact, at: number, policy: FactPolicy): undefined {
  const card_id = fact.cardId;
  let engineFact: Fact;
  switch (fact.kind) {
    case "TaskChanged":
      // The source passes known dependencies. The view already carries their current stages and waivers.
      engineFact = { type: fact.kind, card_id, closed: fact.closed };
      break;
    case "PullRequestHeadWitnessed":
      engineFact = { type: "CorePipeline", card_id, state: "changed", review: "current_head", witnessed_head_sha: fact.headSha };
      break;
    case "PullRequestObserved":
      engineFact = fact.state === "missing"
        ? { type: fact.kind, card_id, state: fact.state, number: fact.number, head_sha: null }
        : { type: fact.kind, card_id, state: fact.state, number: fact.number, head_sha: fact.headSha,
            contains_sha: fact.containsSha, fix_base_sha: fact.fixBaseSha, fix_ancestry_pending: fact.fixAncestryPending,
            merged_at: fact.mergedAt };
      break;
    case "TaskIssueAccessChanged":
      engineFact = fact.status === "needs_owner"
        ? { type: fact.kind, card_id, status: fact.status, reason: fact.reason, observations: fact.observations, first_seen_at: fact.firstSeenAt }
        : { type: fact.kind, card_id, status: fact.status };
      break;
  }
  applyToSubject(conn, engineFact, at, policy, "github", undefined, true);
}
