// Outside actions: every action is written here in the same transaction as the change that causes it, and sent
// later. A dedupe key records each action once (rule 15).

import { all, json, one, run, type Db } from "./connection.ts";
import type { OutboxKind, OutboxState } from "./enums.ts";

export interface OutboxRow {
  id: number;
  kind: OutboxKind;
  dedupe_key: string;
  payload: string;
  state: OutboxState;
  attempts: number;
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
export function alertDedupeKey(needsOwnerId: number): string {
  return `alert:needs_owner:${needsOwnerId}`;
}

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

export function getOutbox(db: Db, id: number): OutboxRow | undefined {
  return one<OutboxRow>(db, "SELECT * FROM outbox WHERE id = :id", { id });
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

/** Earliest pending send or reconciliation that the sender can take. */
export function nextOutboxTime(db: Db, at: number): number | null {
  return one<{ next: number | null }>(db, `SELECT min(coalesce(next_attempt_at, :at)) AS next
    FROM outbox WHERE state IN ('pending', 'unknown')`, { at })!.next;
}

/** Keep older actions ahead of newer ones when both are due, including actions that need reconciliation. */
export function nextDueOutbox(db: Db, at: number): OutboxRow | undefined {
  return one<OutboxRow>(db, `SELECT * FROM outbox WHERE state IN ('pending', 'unknown')
    AND (next_attempt_at IS NULL OR next_attempt_at <= :at) ORDER BY id LIMIT 1`, { at });
}
