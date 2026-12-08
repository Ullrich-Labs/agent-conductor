import { all, one, type Db } from "./connection.ts";
import { sanitizeTriageResult } from "../triage-evidence.ts";
import { unknownTriage } from "../engine/triage.ts";
import type { RunRow } from "./runs.ts";
import type { View } from "../engine/types.ts";
import type { GateAttempt } from "../engine/gate.ts";

export function currentGate(db: Db, cardId: number) {
  return one<GateAttempt & { failure: "failed" | "timed_out" | null }>(db, "SELECT * FROM gate_attempt WHERE card_id = :cardId AND invalidated_at IS NULL", { cardId });
}

export function currentGateTriage(db: Db, cardId: number): View["gate_triage"] {
  return one<NonNullable<View["gate_triage"]>>(db, `SELECT t.gate_attempt_id, g.pr_number, g.head_sha, t.run_id
    FROM gate_attempt g JOIN gate_triage t ON t.gate_attempt_id = g.id
    WHERE g.card_id = :cardId AND g.invalidated_at IS NULL AND g.state = 'failed'`, { cardId });
}

export function triageAdvice(run: Pick<RunRow, "kind" | "state" | "result" | "base_sha">) {
  if (run.kind !== "triage" || run.state !== "succeeded" || run.base_sha === null) return;
  let result = unknownTriage();
  if (run.result !== null) {
    try { result = sanitizeTriageResult(JSON.parse(run.result)); } catch { /* Older or damaged result. */ }
  }
  return { ...result, headSha: run.base_sha };
}

/** A displaced capture can void the approval that existed when its request started. */
export function approvedHeadChanged(db: Db, cardId: number, reviewRun: number | undefined, pr: number, head: string): boolean {
  return reviewRun !== undefined && one(db, `SELECT 1 FROM gate_review
    WHERE card_id = :cardId AND review_run_id = :reviewRun AND invalidated_at IS NULL
      AND pr_number = :pr AND head_sha <> :head`, { cardId, reviewRun, pr, head }) !== undefined;
}

// Approval history keeps the card core-managed across review invalidation and pull request replacement.
const MANAGED = `SELECT r.card_id FROM gate_review r
  JOIN card c ON c.id = r.card_id
  WHERE c.stage NOT IN ('done', 'dropped')`;
const OUTSTANDING = `SELECT g.card_id, i.project_id FROM merge_intent i
  JOIN gate_attempt g ON g.id = i.gate_attempt_id WHERE i.resolved_at IS NULL`;
const QUEUE_PREPARING = `SELECT p.id AS project_id FROM project p
  WHERE EXISTS (SELECT 1 FROM queue_preparation q WHERE q.repo = p.repo AND q.settled = 0)
    OR EXISTS (SELECT 1 FROM card c JOIN gate_attempt g ON g.card_id = c.id
      WHERE c.project_id = p.id AND g.queue_head = 1 AND g.invalidated_at IS NULL)`;

export function coreMergeStates(db: Db, queueRepository?: string) {
  const managed = new Set(all<{ card_id: number }>(db, MANAGED).map((row) => row.card_id));
  const intents = new Map(all<{ project_id: number; card_id: number }>(db, OUTSTANDING)
    .map((row) => [row.project_id, row.card_id]));
  const queueProjects = new Set(all<{ project_id: number }>(db, QUEUE_PREPARING).map((row) => row.project_id));
  if (queueRepository !== undefined) {
    const configured = one<{ id: number }>(db, "SELECT id FROM project WHERE repo = :repo", { repo: queueRepository });
    if (configured) queueProjects.add(configured.id);
  }
  return (cardId: number, projectId: number) => mergeState(cardId, managed.has(cardId), intents.get(projectId), queueProjects.has(projectId));
}

export function coreMergeState(db: Db, cardId: number, projectId: number) {
  const state = one<{ managed: number; intent_card_id: number | null; queue_preparing: number }>(db, `SELECT
    EXISTS (SELECT 1 FROM (${MANAGED}) WHERE card_id = :cardId) AS managed,
    (SELECT card_id FROM (${OUTSTANDING}) WHERE project_id = :projectId) AS intent_card_id,
    EXISTS (SELECT 1 FROM (${QUEUE_PREPARING}) WHERE project_id = :projectId) AS queue_preparing`, { cardId, projectId })!;
  return mergeState(cardId, state.managed === 1, state.intent_card_id ?? undefined, state.queue_preparing === 1);
}

function mergeState(cardId: number, managed: boolean, intentCardId: number | undefined, queuePreparing: boolean) {
  const ownsIntent = intentCardId === cardId;
  return { core_merge: managed || ownsIntent, merge_intent_open: ownsIntent, merge_intent_card_id: intentCardId,
    queue_preparing: queuePreparing };
}

/** The open acknowledgment of an ungated merge on the card's attached pull request holds its dependents. */
export const externalMergeAcknowledgments = `SELECT m.card_id, n.id AS need_id, n.resolved_at
  FROM merge_observation m
  JOIN card c ON c.id = m.card_id AND c.pr_number = m.pr_number AND c.stage = 'done'
  JOIN needs_owner n ON n.card_id = m.card_id AND n.kind = 'merge_conflict'
    AND n.options = '["acknowledge"]'
  WHERE m.gated = 0`;

export function pendingExternalMergeAcks(db: Db, dependentCardId: number | null = null): Set<number> {
  return new Set(all<{ card_id: number }>(db, `SELECT card_id FROM (${externalMergeAcknowledgments})
    WHERE resolved_at IS NULL AND (:dependentCardId IS NULL OR card_id IN (
      SELECT depends_on_card_id FROM card_dependency WHERE card_id = :dependentCardId
    ))`, { dependentCardId }).map(({ card_id }) => card_id));
}

const waitHasNoEntry = `w.deadline_at IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM needs_owner n WHERE n.card_id = w.card_id AND n.resolved_at IS NULL
    AND ((w.cause LIKE 'train:%' AND n.kind = 'train_stalled') OR
      (w.cause = 'merge' AND n.kind = 'merge_wait') OR
      (w.cause = 'candidate' AND n.kind IN ('merge_wait', 'gate_failed')))
)`;

export function expiredCoreWaits(db: Db, at: number) {
  return all<{ card_id: number; cause: string }>(db, `SELECT w.card_id, w.cause FROM core_wait w
    WHERE w.deadline_at <= :at AND ${waitHasNoEntry}`, { at });
}

export function coreDeadlines(db: Db): Map<number, number> {
  const rows = all<{ card_id: number; deadline_at: number }>(db, `
    SELECT w.card_id, w.deadline_at FROM core_wait w WHERE ${waitHasNoEntry}
    UNION ALL SELECT g.card_id, g.deadline_at FROM gate_attempt g WHERE g.invalidated_at IS NULL AND g.state = 'running'
    ORDER BY deadline_at DESC`);
  return new Map(rows.map((row) => [row.card_id, row.deadline_at]));
}
