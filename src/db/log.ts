// The audit record: append-only event and run transition history. Both tables are read only for display.

import { all, insert, json, type Db, type Params } from "./connection.ts";
import type { RunState } from "./enums.ts";

export interface EventRow {
  id: number;
  at: number;
  kind: string;
  card_id: number | null;
  run_id: number | null;
  actor: string;
  data: string | null;
}

export interface RunTransitionRow {
  id: number;
  run_id: number;
  from_state: RunState | null;
  to_state: RunState;
  at: number;
  cause: string;
}

export interface NewEvent {
  at: number;
  kind: string;
  card_id?: number | null;
  run_id?: number | null;
  actor: string;
  data?: unknown;
}

/** Appends an event and returns its id, which orders events. */
export function recordEvent(db: Db, event: NewEvent): number {
  return insert(
    db,
    `INSERT INTO event (at, kind, card_id, run_id, actor, data) VALUES (:at, :kind, :card_id, :run_id, :actor, :data)`,
    {
      at: event.at,
      kind: event.kind,
      card_id: event.card_id ?? null,
      run_id: event.run_id ?? null,
      actor: event.actor,
      data: json(event.data),
    },
  );
}

function readEvents(db: Db, cardId: number | null, limit: number): EventRow[] {
  const filter = cardId === null ? "card_id IS NOT NULL OR kind LIKE 'batch.%' OR kind LIKE 'host.%'" : "card_id = :id";
  const order = cardId === null ? "DESC" : "ASC";
  const params: Params = cardId === null ? { limit } : { id: cardId, limit };
  return all<EventRow>(db, `SELECT id, at, kind, card_id, run_id, actor, data FROM event
    WHERE ${filter} ORDER BY id ${order} LIMIT :limit`, params);
}

/** History for display: the events of a card, oldest first. */
export function listCardHistory(db: Db, cardId: number, limit = 500): EventRow[] {
  return readEvents(db, cardId, limit);
}

/** History for display: the state changes of a run, oldest first. */
export function listRunHistory(db: Db, runId: number): RunTransitionRow[] {
  return all<RunTransitionRow>(db, "SELECT * FROM run_transition WHERE run_id = :id ORDER BY id", { id: runId });
}

/** The latest screen activity by event id, for display. */
export function listActivity(db: Db, limit: number): EventRow[] {
  return readEvents(db, null, limit);
}
