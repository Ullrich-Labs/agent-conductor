import { all, type CardRow, type Db } from "../db/index.ts";
import type { RoutingOutcome, RoutingRole } from "./routing.ts";

interface RecordedOutcome {
  card_id: number;
  project_id: number;
  size: CardRow["size"];
  risk: CardRow["risk"];
  task_type: CardRow["task_type"];
  acceptance: string | null;
  approval_id: number | null;
  reviewer_profile: string | null;
  host_load: string | null;
  kind: RoutingRole;
  host_id: number | null;
  runtime: string | null;
  model: string | null;
  effort: string | null;
  speed: string | null;
  settings_state: "verified" | "conflicting" | null;
  elapsed_ms: number | null;
  findings: number;
  escaped_defects: number | null;
  repeated_attempt: 0 | 1;
  completed_outcome: 0 | 1;
}

/** Start with in-window runs, then attach evidence without filtering out missing or failed outcomes. */
export function readRoutingHistory(db: Db, projectIds: readonly number[], from: number, until: number) {
  try {
    return all<RecordedOutcome>(db, `
      WITH run_universe AS (
        SELECT r.* FROM run r JOIN card c ON c.id = r.card_id
        WHERE c.project_id IN (SELECT value FROM json_each(:projectIds)) AND r.kind IN ('work', 'review', 'fix')
          AND r.created_at < :until AND (
            coalesce(r.ended_at, :until) >= :from
            OR (coalesce(c.source_merged_at, c.closed_at) >= :from AND coalesce(c.source_merged_at, c.closed_at) < :until)
            OR EXISTS (SELECT 1 FROM stage_interval prior WHERE prior.card_id = c.id AND prior.stage IN ('done', 'dropped')
              AND prior.entered_at >= :from AND prior.entered_at < :until)
          )
      ), effective AS (
        SELECT run_id, min(runtime) AS runtime, min(model) AS model, min(effort) AS effort, min(speed) AS speed,
          CASE WHEN count(*) = 1 AND max(conflicting) = 0 THEN 'verified' ELSE 'conflicting' END AS settings_state
        FROM routing_run_settings GROUP BY run_id
      ), approvals AS (
        SELECT reviewed.id, reviewed.card_id, reviewed.host_id, reviewed.review_pr_number, reviewed.started_at, reviewed.ended_at
        FROM run reviewed JOIN card c ON c.id = reviewed.card_id
        WHERE reviewed.kind = 'review' AND reviewed.state = 'succeeded' AND reviewed.error_class IS NULL
          AND reviewed.base_sha = c.head_sha AND reviewed.head_sha = c.head_sha
          AND reviewed.ended_at <= c.closed_at
          AND json_extract(reviewed.result, '$.verdict') = 'approve'
      ), screened AS (
      SELECT c.id AS card_id, c.project_id, ctx.size, ctx.risk,
        ctx.task_type, ctx.host_load, r.id AS run_id, r.kind, r.host_id, ctx.acceptance,
        CASE WHEN c.stage = 'done' AND c.closed_at < :until AND r.state = 'succeeded' AND r.error_class IS NULL
          AND r.ended_at <= c.closed_at THEN 1 ELSE 0 END AS completed_outcome,
        (EXISTS (SELECT 1 FROM run attempt WHERE attempt.card_id = c.id AND attempt.kind IN ('work', 'review', 'fix')
            AND attempt.created_at < :until GROUP BY attempt.kind HAVING count(*) > 1)
          OR EXISTS (SELECT 1 FROM stage_interval closed JOIN stage_interval reopened ON reopened.card_id = closed.card_id
            WHERE closed.card_id = c.id AND closed.stage IN ('done', 'dropped') AND reopened.id > closed.id
              AND reopened.stage NOT IN ('done', 'dropped') AND reopened.entered_at < :until)) AS repeated_attempt,
        json_array_length(followup.defects) AS escaped_defects,
        (SELECT CASE WHEN count(*) = 1 THEN min(a.id) END FROM approvals a
          JOIN routing_run_context reviewed ON reviewed.run_id = a.id
          WHERE a.card_id = c.id AND a.review_pr_number = c.pr_number AND (r.id = a.id OR r.host_id <> a.host_id)
            AND a.started_at <= c.source_merged_at AND a.ended_at <= c.source_merged_at
            AND a.host_id <> (SELECT implementation.host_id FROM run implementation
              WHERE implementation.card_id = c.id AND implementation.kind IN ('work', 'fix') AND implementation.id < a.id
              ORDER BY implementation.id DESC LIMIT 1)
            AND reviewed.acceptance = ctx.acceptance AND reviewed.task_type = ctx.task_type
            AND reviewed.risk = ctx.risk AND reviewed.size = ctx.size
            AND CASE json_extract(ctx.acceptance, '$.gate')
              WHEN 'off' THEN NOT EXISTS (SELECT 1 FROM gate_review g WHERE g.review_run_id = a.id)
              WHEN 'core' THEN EXISTS (SELECT 1 FROM gate_attempt g JOIN merge_intent m ON m.gate_attempt_id = g.id
                WHERE g.review_run_id = a.id AND g.pr_number = c.pr_number AND g.head_sha = c.head_sha
                  AND g.state = 'passed' AND g.finished_at <= c.closed_at AND m.resolution = 'merged')
              ELSE 0 END
        ) AS approval_id,
        CASE WHEN r.kind = 'work' THEN coalesce(c.source_merged_at, c.closed_at) - (SELECT min(i.entered_at) FROM stage_interval i
          WHERE i.card_id = c.id AND i.stage = 'up_next' AND i.waiting_on = 'slot' AND i.left_at <= c.closed_at)
          ELSE r.ended_at - r.started_at END AS elapsed_ms,
        (SELECT count(*) FROM review_finding f JOIN run reviewing ON reviewing.id = f.run_id
          WHERE reviewing.card_id = c.id AND reviewing.state = 'succeeded' AND reviewing.error_class IS NULL
            AND reviewing.base_sha = reviewing.head_sha AND f.created_at <= c.closed_at) +
        (SELECT count(*) FROM run changes
          WHERE changes.card_id = c.id AND changes.kind = 'review' AND changes.state = 'succeeded'
            AND changes.ended_at < :until AND json_extract(changes.result, '$.verdict') = 'changes') AS findings
      FROM run_universe r JOIN card c ON c.id = r.card_id
      LEFT JOIN routing_run_context ctx ON ctx.run_id = r.id
      LEFT JOIN routing_defect_followup followup ON followup.card_id = c.id AND followup.window_start = c.source_merged_at
        AND followup.confirmed_at <= :until
      )
      SELECT s.card_id, s.project_id, s.size, s.risk, s.task_type, s.host_load, s.kind, s.host_id,
        e.runtime, e.model, e.effort, e.speed, e.settings_state, s.elapsed_ms, s.findings, s.escaped_defects,
        s.acceptance, s.approval_id, s.repeated_attempt, s.completed_outcome,
        CASE WHEN reviewer.settings_state = 'verified'
          AND (json_extract(s.acceptance, '$.reviewer.runtime') IN ('default', reviewer.runtime))
          AND (json_extract(s.acceptance, '$.reviewer.model') IN ('default', reviewer.model))
          AND (json_extract(s.acceptance, '$.reviewer.effort') IN ('default', reviewer.effort))
          THEN json_array(reviewer.runtime, reviewer.model, reviewer.effort, reviewer.speed) END AS reviewer_profile
      FROM screened s LEFT JOIN effective e ON e.run_id = s.run_id LEFT JOIN effective reviewer ON reviewer.run_id = s.approval_id
      ORDER BY s.card_id, s.run_id`, { projectIds: JSON.stringify(projectIds), from, until });
  } catch (error) {
    if ((error as { code?: string }).code !== "ERR_SQLITE_ERROR") throw error;
    return null;
  }
}

export function outcomesFor(
  history: ReturnType<typeof readRoutingHistory>, card: CardRow, role: RoutingRole, candidateServers: ReadonlySet<string>,
) {
  if (history === null) return { screenedCards: null, outcomes: null };
  const recorded = history.filter((row) => row.project_id === card.project_id && row.card_id !== card.id && row.kind === role &&
    row.host_id !== null && candidateServers.has(String(row.host_id)));
  const outcomes: RoutingOutcome[] = recorded.map((row) => ({
    cardId: String(row.card_id),
    match: { taskType: row.task_type, acceptance: row.acceptance, load: row.host_load, risk: row.risk, size: row.size, role: row.kind },
    route: { server: String(row.host_id), billing: null, ...(row.settings_state === "verified"
      ? { runtime: row.runtime!, model: row.model!, effort: row.effort!, speed: row.speed }
      : { runtime: "unknown", model: "unknown", effort: "unknown", speed: null }) },
    ...(row.settings_state !== "verified" && { settingsIssue: row.settings_state ?? "unknown" }),
    exclusion: row.repeated_attempt ? "repeated_attempt" : !row.completed_outcome ? "outcome_incomplete"
      : row.approval_id === null ? "acceptance_unverified" : undefined,
    elapsedMs: row.elapsed_ms, accepted: row.completed_outcome === 1 && row.approval_id !== null,
    rework: row.findings, escapedDefects: row.escaped_defects,
    reviewerProfile: row.reviewer_profile,
  }));
  return { screenedCards: new Set(recorded.map(({ card_id }) => card_id)).size, outcomes };
}
