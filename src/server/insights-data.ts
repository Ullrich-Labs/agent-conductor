import { all, readTransaction, type BatchRow, type Db } from "../db/index.ts";
import type { Policy } from "../engine/index.ts";
import { summarizeActivity } from "../insights/activity.ts";
import { MINIMUM_SAMPLES, readBatchForecast } from "../insights/batch-data.ts";
import type { BatchInsight, InsightsSnapshot } from "../insights/contract.ts";
import { scoreBatchForecast, type BatchTiming } from "../insights/forecast.ts";
import { readRoutingPreview } from "./routing-preview.ts";

const ACTIVITY_WINDOW_MS = 30 * 86_400_000;
const RECENT_BATCH_LIMIT = 20;

type ActivityFacts = Parameters<typeof summarizeActivity>[1];
type RecentBatch = BatchTiming & Pick<BatchRow, "name" | "project_id"> & { project: string };

export function readInsights(db: Db, until: number, timezone: string, policyFor: (projectId?: number) => Policy,
  previewChoice: string | null): InsightsSnapshot {
  const from = until - ACTIVITY_WINDOW_MS;
  return readTransaction(db, () => {
    const window = { from, until };
    const activity = summarizeActivity(window, {
      intervals: all<ActivityFacts["intervals"][number]>(db, `
        SELECT card_id, stage, waiting_on, entered_at, left_at FROM stage_interval
        WHERE entered_at < :until AND (left_at IS NULL OR left_at > :from)`, window),
      runs: all<ActivityFacts["runs"][number]>(db, `
        SELECT kind, started_at, ended_at FROM run
        WHERE started_at < :until AND (ended_at IS NULL OR ended_at >= :from)`, window),
      findings: all<ActivityFacts["findings"][number]>(db, `
        SELECT severity, created_at FROM review_finding WHERE created_at >= :from AND created_at < :until`, window),
      ownerActions: all<ActivityFacts["ownerActions"][number]>(db, `
        SELECT needs_owner_id, at FROM owner_action
        WHERE needs_owner_id IS NOT NULL AND at >= :from AND at < :until`, window),
    });
    const batches = all<RecentBatch>(db, `
      SELECT b.id, b.name, b.project_id, b.state, b.started_at, b.finished_at, p.name AS project
      FROM batch b JOIN project p ON p.id = b.project_id
      WHERE b.state <> 'draft' AND b.started_at <= :until
      ORDER BY b.started_at DESC, b.id DESC LIMIT :limit`, { until, limit: RECENT_BATCH_LIMIT });
    return {
      timezone, ...window, activity, minimumSamples: MINIMUM_SAMPLES,
      batches: batches.map((batch) => batchInsight(db, batch, until)),
      routing: readRoutingPreview(db, policyFor, window, previewChoice),
    };
  });
}

function batchInsight(db: Db, batch: RecentBatch, until: number): BatchInsight {
  const { id, name, project, state, started_at, finished_at } = batch;
  const result = readBatchForecast(db, batch);
  const actualFinishAt = state === "done" && started_at !== null && finished_at !== null
    && finished_at >= started_at && finished_at <= until
    ? finished_at : null;
  const score = result.source === "recorded" && result.forecast !== null && actualFinishAt !== null
    ? scoreBatchForecast(result.forecast, batch) : null;
  return {
    id, name, project, state, startedAt: started_at, actualFinishAt, ...result, score,
  };
}
