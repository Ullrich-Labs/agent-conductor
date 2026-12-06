// People: "needs you" entries and the manual steps people took.

import { all, insert, json, one, run, type Db } from "./connection.ts";

export interface NeedsOwnerRow {
  id: number;
  card_id: number | null;
  batch_id: number | null;
  kind: string;
  reason: string;
  recommended_action: string | null;
  options: string | null;
  cause_event_id: number;
  opened_at: number;
  resolved_at: number | null;
  resolution: string | null;
  resolved_by: number | null;
  created_at: number;
}

export interface OwnerActionRow {
  id: number;
  user_id: number;
  kind: string;
  card_id: number | null;
  needs_owner_id: number | null;
  at: number;
  detail: string | null;
}

export type NeedsOwnerSubject = { card_id: number; batch_id?: never } | { batch_id: number; card_id?: never };

export type NewNeedsOwner = NeedsOwnerSubject & {
  kind: string;
  reason: string;
  recommended_action?: string | null;
  options?: unknown;
  /** The event that caused the entry. One entry per cause (rule 16). */
  cause_event_id: number;
};

/** Opens a "needs you" entry for a card or a batch. */
export function openNeedsOwner(db: Db, entry: NewNeedsOwner, at: number): number {
  return insert(
    db,
    `INSERT INTO needs_owner (card_id, batch_id, kind, reason, recommended_action, options, cause_event_id,
                              opened_at, created_at)
     VALUES (:card_id, :batch_id, :kind, :reason, :recommended_action, :options, :cause_event_id, :at, :at)`,
    {
      card_id: entry.card_id ?? null,
      batch_id: entry.batch_id ?? null,
      kind: entry.kind,
      reason: entry.reason,
      recommended_action: entry.recommended_action ?? null,
      options: json(entry.options),
      cause_event_id: entry.cause_event_id,
      at,
    },
  );
}

/** Resolves an open entry. Returns false if it was already resolved. */
export function resolveNeedsOwner(
  db: Db,
  id: number,
  resolution: { resolution: string; resolved_by: number | null; at: number },
): boolean {
  return (
    run(
      db,
      `UPDATE needs_owner SET resolved_at = max(:at, opened_at), resolution = :resolution, resolved_by = :by
       WHERE id = :id AND resolved_at IS NULL`,
      { id, at: resolution.at, resolution: resolution.resolution, by: resolution.resolved_by },
    ) > 0
  );
}

export function getNeedsOwner(db: Db, id: number): NeedsOwnerRow | undefined {
  return one<NeedsOwnerRow>(db, "SELECT * FROM needs_owner WHERE id = :id", { id });
}

/** Open entries, oldest first. */
export function listOpenNeedsOwner(db: Db): NeedsOwnerRow[] {
  return all<NeedsOwnerRow>(db, "SELECT * FROM needs_owner WHERE resolved_at IS NULL ORDER BY id");
}

/** Open entries of a card or a batch, oldest first. */
export function listOpenNeedsOwnerFor(db: Db, subject: NeedsOwnerSubject): NeedsOwnerRow[] {
  return subject.card_id !== undefined
    ? all<NeedsOwnerRow>(db, "SELECT * FROM needs_owner WHERE card_id = :id AND resolved_at IS NULL ORDER BY id", {
        id: subject.card_id,
      })
    : all<NeedsOwnerRow>(db, "SELECT * FROM needs_owner WHERE batch_id = :id AND resolved_at IS NULL ORDER BY id", {
        id: subject.batch_id,
      });
}

export function recordOwnerAction(
  db: Db,
  action: {
    user_id: number;
    kind: string;
    card_id?: number | null;
    needs_owner_id?: number | null;
    at: number;
    detail?: unknown;
  },
): number {
  return insert(
    db,
    `INSERT INTO owner_action (user_id, kind, card_id, needs_owner_id, at, detail)
     VALUES (:user_id, :kind, :card_id, :needs_owner_id, :at, :detail)`,
    {
      user_id: action.user_id,
      kind: action.kind,
      card_id: action.card_id ?? null,
      needs_owner_id: action.needs_owner_id ?? null,
      at: action.at,
      detail: json(action.detail),
    },
  );
}

export function listOwnerActions(db: Db, cardId: number): OwnerActionRow[] {
  return all<OwnerActionRow>(db, "SELECT * FROM owner_action WHERE card_id = :id ORDER BY id", { id: cardId });
}
