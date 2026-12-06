// The audit record: the event log and the two history lists for display.
// `event` and `run_transition` are append-only. No code path reads them to decide what to do next; the two
// functions below are the only queries that read them, and they exist for display (acceptance check 4).

import { all, insert, json, type Db } from "./connection.ts";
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

/** History for display: the events of a card, oldest first. */
export function listCardHistory(db: Db, cardId: number, limit = 500): EventRow[] {
  return all<EventRow>(db, "SELECT * FROM event WHERE card_id = :id ORDER BY id LIMIT :limit", {
    id: cardId,
    limit,
  });
}

/** History for display: the state changes of a run, oldest first. */
export function listRunHistory(db: Db, runId: number): RunTransitionRow[] {
  return all<RunTransitionRow>(db, "SELECT * FROM run_transition WHERE run_id = :id ORDER BY id", { id: runId });
}
