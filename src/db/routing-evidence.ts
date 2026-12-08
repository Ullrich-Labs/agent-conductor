import type { Change, DefectFollowup, Policy, RunInfo, SlotInfo } from "../engine/index.ts";
import { all, one, run, type Db } from "./connection.ts";
import type { RunRow } from "./runs.ts";

export function routingAcceptance(policy: Policy): string {
  const { runtime, model, effort } = policy.routing.review;
  return JSON.stringify({ version: 1, gate: policy.gate, merge: policy.merge,
    independentReview: policy.reviewer_other_server, reviewer: { runtime, model, effort } });
}

/** Compare managed slot occupancy immediately before reservation, across all roles on the host. */
export function routingLoad(slots: ReadonlyArray<Pick<SlotInfo, "role" | "run_id">>): string {
  return JSON.stringify(["worker", "reviewer", "gate"].map((role) => {
    const matching = slots.filter((slot) => slot.role === role);
    return [matching.length, matching.filter((slot) => slot.run_id !== null).length];
  }));
}

export function recordRoutingContext(db: Db, reserved: RunRow, policy: Policy): void {
  if (reserved.kind !== "work" && reserved.kind !== "review" && reserved.kind !== "fix") return;
  const slots = all<Pick<SlotInfo, "role" | "run_id">>(db, `SELECT s.role, l.run_id FROM host_slot s
    LEFT JOIN slot_lease l ON l.host_slot_id = s.id AND l.released_at IS NULL
    WHERE s.host_id = :host AND s.retired_at IS NULL`, { host: reserved.host_id });
  run(db, `INSERT INTO routing_run_context (run_id, task_type, risk, size, acceptance, host_load)
    SELECT :id, task_type, risk, size, :acceptance, :load FROM card WHERE id = :card`, {
    id: reserved.id, card: reserved.card_id, acceptance: routingAcceptance(policy), load: routingLoad(slots),
  });
}

export function recordedEffectiveSettings(db: Db, id: number, at: number): RunInfo["effective_settings"] {
  if (one(db, `SELECT c.id FROM routing_run_context c JOIN run r ON r.id = c.run_id
    WHERE r.id = :id AND r.started_at <= :at`, { id, at }) === undefined) return;
  return all<NonNullable<RunInfo["effective_settings"]>[number]>(db,
    "SELECT runtime, model, effort, speed, provider, conflicting FROM routing_run_settings WHERE run_id = :id", { id });
}

export function recentlyFinishedRoutingRuns(db: Db, since: number): RunRow[] {
  return all<RunRow>(db, `SELECT r.* FROM run r JOIN routing_run_context c ON c.run_id = r.id
    WHERE r.state = 'succeeded' AND r.ended_at >= :since AND r.external_ref IS NOT NULL AND r.host_id IS NOT NULL
    ORDER BY r.id`, { since });
}

export function recordEffectiveSettings(db: Db, change: Extract<Change, { type: "run_effective_settings" }>, at: number, eventId: number): void {
  const { run_id, external_ref, conflicting, effective: { runtime, model, effort, speed, provider = null } } = change;
  const written = run(db, `INSERT INTO routing_run_settings (run_id, runtime, model, effort, speed, provider, conflicting, observed_at, event_id)
    SELECT r.id, :runtime, :model, :effort, :speed, :provider, :conflicting, :at, :eventId FROM run r
    WHERE r.id = :run_id AND r.external_ref = :external_ref`, { run_id, external_ref, runtime, model, effort, speed, provider, conflicting, at, eventId });
  if (written !== 1) throw new Error("Effective settings require the confirmed runtime reference.");
}

export function recordedDefectFollowup(db: Db, cardId: number): string | undefined {
  return one<{ defects: string }>(db, `SELECT f.defects FROM routing_defect_followup f JOIN card c ON c.id = f.card_id
    WHERE c.id = :cardId AND c.stage = 'done' AND f.window_start = c.source_merged_at`, { cardId })?.defects;
}

export function recordDefectFollowup(db: Db, change: Omit<DefectFollowup, "type"> & { window_start: number; window_end: number }): void {
  run(db, `INSERT INTO routing_defect_followup (card_id, window_start, window_end, confirmed_at, confirmed_by, defects)
    VALUES (:card, :start, :end, :at, :user, :defects)`, {
    card: change.card_id, start: change.window_start, end: change.window_end, at: change.confirmed_at, user: change.user_id,
    defects: JSON.stringify(change.defects),
  });
}
