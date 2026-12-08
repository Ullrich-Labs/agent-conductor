// Outside actions: every action is written here in the same transaction as the change that causes it, and sent
// later. A dedupe key records each action once (rule 15).

import { all, json, one, run, type Db } from "./connection.ts";
import { isOpenRunState, type OutboxKind, type OutboxState } from "./enums.ts";
import type { RunRow } from "./runs.ts";

export const SETTINGS_TEST_TIMEOUT_MS = 60_000;

export interface OutboxRow {
  id: number;
  kind: OutboxKind;
  dedupe_key: string;
  payload: string;
  state: OutboxState;
  attempts: number;
  lookup_attempts: number;
  next_attempt_at: number | null;
  run_id: number | null;
  card_id: number | null;
  sent_at: number | null;
  last_error: string | null;
  created_at: number;
}

export interface NewOutboxRow {
  kind: OutboxKind;
  dedupe_key: string;
  payload: unknown;
  run_id?: number | null;
  card_id?: number | null;
  next_attempt_at?: number | null;
}

/** The dedupe key of the alert for a "needs you" entry: a second incident on the same card is a second alert. */
export function alertDedupeKey(needsOwnerId: number, reason: "opened" | "aging" = "opened"): string {
  const key = `alert:needs_owner:${needsOwnerId}`;
  return reason === "opened" ? key : `${key}:${reason}`;
}

/** Read earlier alerts as well as those recorded by the current foreground paths. */
export const ALERT_NEED_ID = "coalesce(json_extract(item.payload, '$.needs_owner_id'), json_extract(item.payload, '$.need'))";
export const ALERT_FIRST_ATTEMPT_AT = "json_extract(item.payload, '$.firstAttemptAt')";

/** Records an outside action. Returns its id, or null when an action with the same dedupe key exists. */
export function enqueueOutbox(db: Db, row: NewOutboxRow, at: number): number | null {
  const { dedupe_key } = row;
  const inserted = one<{ id: number }>(
    db,
    `INSERT INTO outbox (kind, dedupe_key, payload, run_id, card_id, next_attempt_at, created_at)
     VALUES (:kind, :dedupe_key, :payload, :run_id, :card_id, :next_attempt_at, :at)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id`,
    {
      kind: row.kind,
      dedupe_key,
      payload: json(row.payload ?? null),
      run_id: row.run_id ?? null,
      card_id: row.card_id ?? null,
      next_attempt_at: row.next_attempt_at ?? null,
      at,
    },
  );
  return inserted?.id ?? null;
}

export interface OutboxPatch {
  attempts?: number;
  lookup_attempts?: number;
  next_attempt_at?: number | null;
  sent_at?: number | null;
  last_error?: string | null;
}

/**
 * Moves an outbox row from one state to another only if it is still in `from`. Returns whether it moved. The
 * sender sends only after its move from `pending` to `sending` succeeded.
 */
export function moveOutbox(
  db: Db,
  id: number,
  from: OutboxState,
  to: OutboxState,
  patch: OutboxPatch = {},
): boolean {
  return (
    run(
      db,
      `UPDATE outbox SET
         state = :to,
         attempts = CASE WHEN :set_attempts THEN :attempts ELSE attempts END,
         lookup_attempts = coalesce(:lookup_attempts, lookup_attempts),
         next_attempt_at = CASE WHEN :set_next THEN :next_attempt_at ELSE next_attempt_at END,
         sent_at = CASE WHEN :set_sent THEN :sent_at ELSE sent_at END,
         last_error = CASE WHEN :set_error THEN :last_error ELSE last_error END
       WHERE id = :id AND state = :from`,
      {
        id,
        from,
        to,
        set_attempts: "attempts" in patch ? 1 : 0,
        attempts: patch.attempts ?? 0,
        lookup_attempts: patch.lookup_attempts ?? null,
        set_next: "next_attempt_at" in patch ? 1 : 0,
        next_attempt_at: patch.next_attempt_at ?? null,
        set_sent: "sent_at" in patch ? 1 : 0,
        sent_at: patch.sent_at ?? null,
        set_error: "last_error" in patch ? 1 : 0,
        last_error: patch.last_error ?? null,
      },
    ) > 0
  );
}

/** A closed run no longer needs start lookup. A persisted report proves delivery. */
export function settleClosedStart(db: Db, row: RunRow, at: number): boolean {
  if (isOpenRunState(row.state)) return false;
  settleStart(db, row, at, row.result !== null);
  return true;
}

export function settleReportedStart(db: Db, row: RunRow, at: number): void {
  settleStart(db, row, at, true);
}

function settleStart(db: Db, row: RunRow, at: number, reported: boolean): void {
  run(db, `UPDATE outbox SET state = :state, sent_at = :sentAt, next_attempt_at = NULL, last_error = :error
    WHERE run_id = :id AND (state IN ('sending', 'unknown') OR (:reported AND state = 'failed'))
      AND dedupe_key IN (:launch, :fix)`, {
    id: row.id, launch: `launch:${row.launch_key}`, fix: `send:${row.launch_key}`, reported: reported ? 1 : 0,
    state: reported ? "sent" : "cancelled", sentAt: reported ? at : null, error: reported ? null : "run_closed",
  });
}

export function getOutbox(db: Db, id: number): OutboxRow | undefined {
  return one<OutboxRow>(db, "SELECT * FROM outbox WHERE id = :id", { id });
}

/** Re-arm the existing action after the owner asks for another round. An active round keeps its remaining budget. */
export function rearmCancel(db: Db, runId: number, at: number): void {
  run(db, `UPDATE outbox SET state = 'pending', attempts = 0, lookup_attempts = 0, next_attempt_at = :at, last_error = NULL
    WHERE run_id = :id AND state = 'failed'
      AND dedupe_key = (SELECT 'cancel:' || launch_key FROM run WHERE id = :id)`, { id: runId, at });
}

export function getOutboxByKey(db: Db, dedupeKey: string): OutboxRow | undefined {
  return one<OutboxRow>(db, "SELECT * FROM outbox WHERE dedupe_key = :key", { key: dedupeKey });
}

/** Pending actions that are due at `at`, in the order they were recorded. */
export function listDueOutbox(db: Db, at: number, limit = 100): OutboxRow[] {
  return all<OutboxRow>(
    db,
    `SELECT * FROM outbox WHERE state = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= :at)
     ORDER BY id LIMIT :limit`,
    { at, limit },
  );
}

/** Actions in a state, in the order they were recorded; used at start-up for rows left in `sending`. */
export function listOutboxInState(db: Db, state: OutboxState): OutboxRow[] {
  return all<OutboxRow>(db, "SELECT * FROM outbox WHERE state = :state ORDER BY id", { state });
}

export type OutboxLane = "delivery" | "cancel" | "alert";
const IN_LANE = `(:lane IS NULL OR CASE item.kind WHEN 'cancel' THEN 'cancel' WHEN 'alert' THEN 'alert' ELSE 'delivery' END = :lane)`;

export function interruptedEngineActions(db: Db, lane: OutboxLane | null = null): OutboxRow[] {
  return all<OutboxRow>(db, `SELECT item.* FROM outbox AS item WHERE item.state = 'sending'
    AND item.kind NOT IN ('settings_test', 'merge') AND ${IN_LANE} ORDER BY item.id`, { lane });
}

/** Compare the GitHub issue and label in existing rows as well as newly enqueued ones. */
export function hasNewerLabelIntent(db: Db, id: number, repo: string, issue: number, label: string): boolean {
  return one(db, `SELECT 1 FROM outbox WHERE id > :id AND kind = 'label'
    AND json_extract(payload, '$.repo') = :repo COLLATE NOCASE
    AND json_extract(payload, '$.issue') = :issue
    AND json_extract(payload, '$.label') = :label COLLATE NOCASE LIMIT 1`, { id, repo, issue, label }) !== undefined;
}

/** One label review at a time per card. This also discovers older failures that were acknowledged under the previous policy. */
export function labelsAwaitingOwner(db: Db): OutboxRow[] {
  return all<OutboxRow>(db, `SELECT item.* FROM outbox AS item
    WHERE item.id IN (
      SELECT min(failed.id) FROM outbox AS failed
      WHERE failed.kind = 'label' AND failed.state = 'failed' AND failed.last_error = 'lookup_unclear'
        AND failed.card_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM needs_owner AS entry WHERE entry.card_id = failed.card_id
            AND entry.kind = 'label_delivery_unclear' AND entry.resolved_at IS NULL
        )
      GROUP BY failed.card_id
    ) ORDER BY item.id`);
}

export function resolveLabelDelivery(db: Db, id: number, cardId: number, applied: boolean, at: number): boolean {
  return run(db, `UPDATE outbox SET state = :state, sent_at = :sent, next_attempt_at = NULL, last_error = :outcome
    WHERE id = :id AND card_id = :cardId AND kind = 'label' AND state = 'failed' AND last_error = 'lookup_unclear'`, {
    id, cardId, state: applied ? "sent" : "cancelled", sent: applied ? at : null,
    outcome: applied ? "owner_confirmed_applied" : "owner_confirmed_not_applied",
  }) === 1;
}

// Wait for older uncertain label writes on the same issue. Other targets can keep sending.
export const LABEL_PREDECESSOR = `item.kind = 'label' AND EXISTS (
  SELECT 1 FROM outbox AS earlier WHERE earlier.id < item.id AND earlier.kind = 'label'
    AND (earlier.state IN ('sending', 'unknown') OR (earlier.state = 'failed' AND earlier.last_error = 'lookup_unclear'))
    AND json_extract(earlier.payload, '$.repo') = json_extract(item.payload, '$.repo') COLLATE NOCASE
    AND json_extract(earlier.payload, '$.issue') = json_extract(item.payload, '$.issue')
    AND json_extract(earlier.payload, '$.label') = json_extract(item.payload, '$.label') COLLATE NOCASE
)`;
const READY_OUTBOX = `item.kind NOT IN ('settings_test', 'merge') AND item.state IN ('pending', 'unknown')
  AND NOT (${LABEL_PREDECESSOR})`;
const PUBLICATION_ENABLED = "(:publishReviews OR item.kind NOT IN ('review_summary', 'review_approval'))";

/** Earliest pending send or reconciliation that the sender can take. */
export function nextOutboxTime(db: Db, at: number, lane: OutboxLane | null = null, publishReviews = true): number | null {
  return one<{ next: number | null }>(db, `SELECT min(coalesce(item.next_attempt_at, :at)) AS next
    FROM outbox AS item WHERE ${READY_OUTBOX} AND ${IN_LANE} AND ${PUBLICATION_ENABLED}`, { at, lane, publishReviews: Number(publishReviews) })!.next;
}

/** Keep older actions ahead of newer ones when both are due, including actions that need reconciliation. */
export function nextDueOutbox(db: Db, at: number, lane: OutboxLane | null = null, publishReviews = true): OutboxRow | undefined {
  return one<OutboxRow>(db, `SELECT item.* FROM outbox AS item WHERE ${READY_OUTBOX} AND ${IN_LANE}
    AND ${PUBLICATION_ENABLED} AND (item.next_attempt_at IS NULL OR item.next_attempt_at <= :at) ORDER BY item.id LIMIT 1`,
    { at, lane, publishReviews: Number(publishReviews) });
}
