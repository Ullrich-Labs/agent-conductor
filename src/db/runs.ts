// Runs: one row per agent run, its state changes and the review findings.
// This module is the only writer of run.state. Each change writes its run_transition row in the same transaction
// (rule 19), and closing a run releases its slot lease in that transaction as well.

import { all, insert, json, one, run, transaction, type Db, type Params } from "./connection.ts";
import { CLOSED_RUN_STATES, OPEN_RUN_STATES, type FindingSeverity, type RunKind, type RunState } from "./enums.ts";
import { getInstallationId } from "./settings.ts";
import { releaseLease } from "./slots.ts";

export interface RunRow {
  id: number;
  card_id: number;
  kind: RunKind;
  attempt: number;
  parent_run_id: number | null;
  host_id: number | null;
  runtime: string | null;
  model: string | null;
  effort: string | null;
  launch_key: string;
  external_ref: string | null;
  state: RunState;
  base_sha: string | null;
  review_pr_number: number | null;
  head_sha: string | null;
  started_at: number | null;
  ended_at: number | null;
  deadline_at: number | null;
  cancel_requested_at: number | null;
  nudges: number;
  last_observation_id: string | null;
  result: string | null;
  report_id: string | null;
  report_hash: Uint8Array | null;
  report_applied_at: number | null;
  report_failed_at: number | null;
  report_apply_failures: number;
  late_report_result: string | null;
  error_class: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cost: number | null;
  created_at: number;
}

export interface ReviewFindingRow {
  id: number;
  run_id: number;
  severity: FindingSeverity;
  title: string;
  location: string | null;
  fixed_by_run_id: number | null;
  created_at: number;
}

/** Fields of a run that may change after it is reserved, apart from its state. `result` is stored as JSON. */
export interface RunPatch {
  host_id?: number | null;
  runtime?: string | null;
  model?: string | null;
  effort?: string | null;
  external_ref?: string | null;
  base_sha?: string | null;
  head_sha?: string | null;
  deadline_at?: number | null;
  cancel_requested_at?: number | null;
  last_observation_id?: string | null;
  result?: unknown;
  error_class?: string | null;
  tokens_in?: number | null;
  tokens_out?: number | null;
  cost?: number | null;
}

const PATCH_COLUMNS: readonly (keyof RunPatch)[] = [
  "host_id",
  "runtime",
  "model",
  "effort",
  "external_ref",
  "base_sha",
  "head_sha",
  "deadline_at",
  "cancel_requested_at",
  "last_observation_id",
  "result",
  "error_class",
  "tokens_in",
  "tokens_out",
  "cost",
];

/** The launch key of an attempt: the installation's id, the card, the kind and the attempt number. */
export function launchKey(installationId: string, cardId: number, kind: RunKind, attempt: number): string {
  return `${installationId}:card-${cardId}:${kind}:${attempt}`;
}

export interface NewRun {
  card_id: number;
  kind: RunKind;
  deadline_at: number;
  parent_run_id?: number | null;
  host_id?: number | null;
  runtime?: string | null;
  model?: string | null;
  effort?: string | null;
  base_sha?: string | null;
  review_pr_number?: number | null;
}

/**
 * Reserves a new run in state `reserved` with the next attempt number for its card and kind and a new launch key,
 * and writes its first transition. Nothing is sent. Group it with acquireLease and enqueueOutbox in one
 * transaction() to store the run, its slot and its start request together.
 */
export function reserveRun(db: Db, newRun: NewRun, at: number, cause = "granted"): RunRow {
  return transaction(db, () => {
    const attempt =
      one<{ next: number }>(
        db,
        "SELECT coalesce(max(attempt), 0) + 1 AS next FROM run WHERE card_id = :card_id AND kind = :kind",
        { card_id: newRun.card_id, kind: newRun.kind },
      )?.next ?? 1;
    const launch = launchKey(getInstallationId(db), newRun.card_id, newRun.kind, attempt);
    const reviewPr = newRun.review_pr_number ?? null;
    const id = insert(
      db,
      `INSERT INTO run (card_id, kind, attempt, parent_run_id, host_id, runtime, model, effort, launch_key,
                        state, base_sha, deadline_at, created_at${reviewPr === null ? "" : ", review_pr_number"})
       VALUES (:card_id, :kind, :attempt, :parent_run_id, :host_id, :runtime, :model, :effort, :launch_key,
               'reserved', :base_sha, :deadline_at, :at${reviewPr === null ? "" : ", :review_pr_number"})`,
      {
        card_id: newRun.card_id,
        kind: newRun.kind,
        attempt,
        parent_run_id: newRun.parent_run_id ?? null,
        host_id: newRun.host_id ?? null,
        runtime: newRun.runtime ?? null,
        model: newRun.model ?? null,
        effort: newRun.effort ?? null,
        launch_key: launch,
        base_sha: newRun.base_sha ?? null,
        ...(reviewPr === null ? {} : { review_pr_number: reviewPr }),
        deadline_at: newRun.deadline_at,
        at,
      },
    );
    writeTransition(db, id, null, "reserved", at, cause);
    return requireRun(db, id);
  });
}

/**
 * Moves a run to another state and writes the transition, in one transaction. Leaving `reserved` stamps
 * `started_at`; closing stamps `ended_at` (raised to `started_at` if the clock went back), clears the deadline
 * (a closed run has none) and releases the run's slot lease. `patch` sets other fields in the same write, for
 * example the next deadline or the result.
 */
export function transitionRun(
  db: Db,
  runId: number,
  to: RunState,
  at: number,
  cause: string,
  patch: RunPatch = {},
): RunRow {
  return transaction(db, () => {
    const current = requireRun(db, runId);
    if (current.state === to) throw new Error(`run ${runId} is already ${to}`);
    const closing = CLOSED_RUN_STATES.includes(to);
    const starting = OPEN_RUN_STATES.includes(to) && to !== "reserved";
    // The inbox already stored the immutable receipt. Validation may normalize its contents or field order.
    const storedResult = cause === "RunReported" && current.report_id !== null ? current.result : undefined;
    const { assignments, params } = patchSql(closing ? { ...patch, deadline_at: null } : patch, storedResult);
    run(
      db,
      `UPDATE run SET
         state = :state,
         started_at = CASE WHEN :starting THEN coalesce(started_at, :at) ELSE started_at END,
         ended_at = CASE WHEN :closing THEN max(:at, coalesce(started_at, :at)) ELSE NULL END
         ${assignments.map((a) => `, ${a}`).join("")}
       WHERE id = :id`,
      { ...params, id: runId, state: to, at, starting: starting ? 1 : 0, closing: closing ? 1 : 0 },
    );
    writeTransition(db, runId, current.state, to, at, cause);
    if (patch.last_observation_id) recordRunObservation(db, runId, patch.last_observation_id, at);
    if (closing) releaseLease(db, runId, at);
    return requireRun(db, runId);
  });
}

/**
 * Sets fields of a run without changing its state. Setting `last_observation_id` also stores the observation in
 * `run_observation` (rule 23), at `at` (default: when the run started).
 */
export function updateRun(db: Db, runId: number, patch: RunPatch, at?: number): void {
  const { assignments, params } = patchSql(patch);
  if (assignments.length === 0) return;
  transaction(db, () => {
    run(db, `UPDATE run SET ${assignments.join(", ")} WHERE id = :id`, { ...params, id: runId });
    if (patch.last_observation_id) recordRunObservation(db, runId, patch.last_observation_id, at);
  });
}

/** Counts a reminder sent to an agent and stores the observation that caused it (also in `run_observation`). */
export function recordNudge(db: Db, runId: number, observationId: string | null, at?: number): void {
  transaction(db, () => {
    run(db, "UPDATE run SET nudges = nudges + 1, last_observation_id = :obs WHERE id = :id", {
      id: runId,
      obs: observationId,
    });
    if (observationId) recordRunObservation(db, runId, observationId, at);
  });
}

/**
 * Stores that the engine consumed an observation of a run (rule 23). Storing the same one again changes nothing.
 * The loop loads them with listRunObservations so a replayed older observation is recognised (engine E9).
 */
export function recordRunObservation(db: Db, runId: number, observationId: string, at?: number): void {
  run(
    db,
    `INSERT INTO run_observation (run_id, observation_id, created_at)
     SELECT id, :obs, coalesce(:at, started_at, created_at) FROM run WHERE id = :run_id
     ON CONFLICT (run_id, observation_id) DO NOTHING`,
    { run_id: runId, obs: observationId, at: at ?? null },
  );
}

/** The observations already consumed for a run, oldest first. */
export function listRunObservations(db: Db, runId: number): string[] {
  return all<{ observation_id: string }>(
    db,
    "SELECT observation_id FROM run_observation WHERE run_id = :id ORDER BY id",
    { id: runId },
  ).map((row) => row.observation_id);
}

export function getRun(db: Db, id: number): RunRow | undefined {
  return one<RunRow>(db, "SELECT * FROM run WHERE id = :id", { id });
}

export function getRunByLaunchKey(db: Db, key: string): RunRow | undefined {
  return one<RunRow>(db, "SELECT * FROM run WHERE launch_key = :key", { key });
}

export function getReportReceipt(db: Db, reportId: string): { id: number; report_hash: Uint8Array } | undefined {
  return one(db, "SELECT id, report_hash FROM run WHERE report_id = :report_id", { report_id: reportId });
}

/** Write the receipt with its result. The caller groups this with the report's findings and audit entry. */
export function writeRunReport(db: Db, runId: number, reportId: string, hash: Uint8Array, result: object, late: boolean): void {
  const changed = run(db, `UPDATE run SET report_id = :report_id, report_hash = :hash,
      result = CASE WHEN :late THEN result ELSE :result END,
      late_report_result = CASE WHEN :late THEN :result END
    WHERE id = :id AND report_id IS NULL`, {
    id: runId, report_id: reportId, hash, result: json(result), late: late ? 1 : 0,
  });
  if (!changed) throw new Error("Run report receipt could not be written.");
}

export function listPendingReportRuns(db: Db): RunRow[] {
  return all(db, `SELECT * FROM run WHERE report_id IS NOT NULL AND report_applied_at IS NULL
    AND report_failed_at IS NULL ORDER BY id`);
}

/** Call in the same transaction as the engine changes or the decision that the report was late. */
export function markRunReportApplied(db: Db, reportId: string, at: number): boolean {
  return run(db, `UPDATE run SET report_applied_at = :at WHERE report_id = :report_id AND report_applied_at IS NULL
      AND report_failed_at IS NULL`,
    { report_id: reportId, at }) === 1;
}

/** Record a failed application after its savepoint has rolled back. */
export function recordRunReportApplyFailure(db: Db, reportId: string): boolean {
  return run(db, `UPDATE run SET report_apply_failures = report_apply_failures + 1
    WHERE report_id = :reportId AND report_applied_at IS NULL AND report_failed_at IS NULL`, { reportId }) === 1;
}

/** Call in the same transaction that opens the owner entry for an exhausted report. */
export function markRunReportFailed(db: Db, reportId: string, at: number): boolean {
  return run(db, `UPDATE run SET report_failed_at = :at WHERE report_id = :report_id AND report_applied_at IS NULL
      AND report_failed_at IS NULL`,
    { report_id: reportId, at }) === 1;
}

/** The open run of a card, if any (rule 1 allows at most one). */
export function getOpenRun(db: Db, cardId: number): RunRow | undefined {
  return one<RunRow>(
    db,
    "SELECT * FROM run WHERE card_id = :id AND state IN ('reserved', 'starting', 'running', 'unknown')",
    { id: cardId },
  );
}

/** Runs of a card in the order they were created. */
export function listCardRuns(db: Db, cardId: number): RunRow[] {
  return all<RunRow>(db, "SELECT * FROM run WHERE card_id = :id ORDER BY id", { id: cardId });
}

/** All open runs, by deadline. */
export function listOpenRuns(db: Db): RunRow[] {
  return all<RunRow>(
    db,
    "SELECT * FROM run WHERE state IN ('reserved', 'starting', 'running', 'unknown') ORDER BY deadline_at, id",
  );
}

/** Open runs whose deadline is at or before `at`. */
export function listOverdueRuns(db: Db, at: number): RunRow[] {
  return all<RunRow>(
    db,
    `SELECT * FROM run WHERE state IN ('reserved', 'starting', 'running', 'unknown') AND deadline_at <= :at
     ORDER BY deadline_at, id`,
    { at },
  );
}

function requireRun(db: Db, id: number): RunRow {
  const row = getRun(db, id);
  if (row === undefined) throw new Error(`run ${id} does not exist`);
  return row;
}

function writeTransition(db: Db, runId: number, from: RunState | null, to: RunState, at: number, cause: string): void {
  insert(
    db,
    `INSERT INTO run_transition (run_id, from_state, to_state, at, cause) VALUES (:run_id, :from, :to, :at, :cause)`,
    { run_id: runId, from, to, at, cause },
  );
}

function patchSql(patch: RunPatch, storedResult?: string | null): { assignments: string[]; params: Params } {
  const assignments: string[] = [];
  const params: Params = {};
  for (const column of PATCH_COLUMNS) {
    if (!(column in patch)) continue;
    const value = patch[column];
    assignments.push(`${column} = :p_${column}`);
    params[`p_${column}`] = column === "result"
      ? (storedResult === undefined ? json(value) : storedResult)
      : ((value ?? null) as Params[string]);
  }
  return { assignments, params };
}

// Review findings ------------------------------------------------------------------------------------------

export function addFinding(
  db: Db,
  finding: { run_id: number; severity: FindingSeverity; title: string; location?: string | null },
  at: number,
): number {
  return insert(
    db,
    `INSERT INTO review_finding (run_id, severity, title, location, created_at)
     VALUES (:run_id, :severity, :title, :location, :at)`,
    { run_id: finding.run_id, severity: finding.severity, title: finding.title, location: finding.location ?? null, at },
  );
}

export function markFindingFixed(db: Db, findingId: number, fixRunId: number): void {
  run(db, "UPDATE review_finding SET fixed_by_run_id = :fix WHERE id = :id", { id: findingId, fix: fixRunId });
}

export function listFindings(db: Db, runId: number): ReviewFindingRow[] {
  return all<ReviewFindingRow>(db, "SELECT * FROM review_finding WHERE run_id = :id ORDER BY id", { id: runId });
}
