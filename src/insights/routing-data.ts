import { all, type CardRow, type Db } from "../db/index.ts";
import type { RoutingOutcome, RoutingRole } from "./routing.ts";

interface RecordedOutcome {
  card_id: number;
  project_id: number;
  size: CardRow["size"];
  risk: CardRow["risk"];
  kind: RoutingRole;
  host_id: number;
  elapsed_ms: number | null;
  findings: number;
}

/** Screen measured outcomes before comparison. Requested settings and missing observations stay separate. */
export function readRoutingHistory(db: Db, projectIds: readonly number[], from: number, until: number) {
  try {
    return all<RecordedOutcome>(db, `
      SELECT c.id AS card_id, c.project_id, c.size, c.risk, r.kind, r.host_id,
        CASE WHEN r.kind = 'work' THEN c.closed_at - (SELECT min(i.entered_at) FROM stage_interval i
          WHERE i.card_id = c.id AND i.stage = 'up_next' AND i.waiting_on = 'slot' AND i.left_at <= c.closed_at)
          ELSE r.ended_at - r.started_at END AS elapsed_ms,
        (SELECT count(*) FROM review_finding f JOIN run reviewing ON reviewing.id = f.run_id
          WHERE reviewing.card_id = c.id AND reviewing.state = 'succeeded' AND reviewing.error_class IS NULL
            AND reviewing.base_sha = reviewing.head_sha AND f.created_at <= c.closed_at) AS findings
      FROM card c JOIN run r ON r.card_id = c.id
      WHERE c.project_id IN (SELECT value FROM json_each(:projectIds)) AND c.stage = 'done'
        AND c.closed_at >= :from AND c.closed_at < :until AND c.risk IS NOT NULL AND c.size IS NOT NULL
        AND r.kind IN ('work', 'review', 'fix') AND r.state = 'succeeded' AND r.error_class IS NULL
        AND r.started_at IS NOT NULL AND r.ended_at <= c.closed_at AND r.host_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM run repeat WHERE repeat.card_id = c.id AND repeat.kind = r.kind AND repeat.id <> r.id)
        AND EXISTS (SELECT 1 FROM run accepted
          WHERE accepted.card_id = c.id AND accepted.kind = 'review' AND accepted.state = 'succeeded'
            AND accepted.error_class IS NULL AND accepted.base_sha = c.head_sha AND accepted.head_sha = c.head_sha
            AND json_extract(accepted.result, '$.verdict') = 'approve' AND accepted.ended_at <= c.closed_at
            AND (r.id = accepted.id OR r.host_id <> accepted.host_id))
      ORDER BY c.id, r.kind`, { projectIds: JSON.stringify(projectIds), from, until });
  } catch (error) {
    if ((error as { code?: string }).code !== "ERR_SQLITE_ERROR") throw error;
    return null;
  }
}

export function outcomesFor(
  history: ReturnType<typeof readRoutingHistory>, card: CardRow, role: RoutingRole,
) {
  if (history === null) return { screenedCards: null, outcomes: null };
  const recorded = history.filter((row) => row.project_id === card.project_id && row.card_id !== card.id &&
    row.risk === card.risk && row.size === card.size && row.kind === role);
  const outcomes: RoutingOutcome[] = recorded.map((row) => ({
    cardId: String(row.card_id),
    match: { taskType: null, acceptance: null, load: null, risk: row.risk, role: row.kind },
    // These columns describe the request. The file has no verified effective runtime, model, effort, speed or billing.
    route: { server: String(row.host_id), runtime: "unknown", model: "unknown", effort: "unknown", speed: null, billing: null },
    elapsedMs: row.elapsed_ms, accepted: true, rework: row.findings, escapedDefects: null,
  }));
  return { screenedCards: new Set(recorded.filter((row) => row.elapsed_ms !== null && row.elapsed_ms >= 0)
    .map(({ card_id }) => card_id)).size, outcomes };
}
