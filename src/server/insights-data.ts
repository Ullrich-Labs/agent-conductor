import { all, readTransaction, type BatchRow, type Db } from "../db/index.ts";
import type { Policy } from "../engine/index.ts";
import { emptyActivity, summarizeActivity } from "../insights/activity.ts";
import { MINIMUM_SAMPLES, readBatchForecast } from "../insights/batch-data.ts";
import type { BatchInsight, InsightsSnapshot, WeeklyBatch, WeeklyReportPeriod, WeeklyReportSnapshot } from "../insights/contract.ts";
import { scoreBatchForecast, type BatchTiming } from "../insights/forecast.ts";
import { reportWeeks, type ReportWeek } from "../insights/report-week.ts";
import { readRoutingPreview } from "./routing-preview.ts";

const ACTIVITY_WINDOW_MS = 30 * 86_400_000;
const RECENT_BATCH_LIMIT = 20;

type ActivityFacts = Parameters<typeof summarizeActivity>[1];
type RecentBatch = BatchTiming & Pick<BatchRow, "name" | "project_id"> & { project: string };
const BATCH_ROWS = `SELECT b.id, b.name, b.project_id, b.state, b.started_at, b.finished_at, p.name AS project
  FROM batch b JOIN project p ON p.id = b.project_id`;

function readActivity(db: Db, window: Parameters<typeof summarizeActivity>[0]) {
  return summarizeActivity(window, {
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
}

export function readInsights(db: Db, until: number, timezone: string, policyFor: (projectId?: number) => Policy,
  previewChoice: string | null): InsightsSnapshot {
  const from = until - ACTIVITY_WINDOW_MS;
  return readTransaction(db, () => {
    const window = { from, until };
    const activity = readActivity(db, window);
    const batches = all<RecentBatch>(db, `${BATCH_ROWS}
      WHERE b.state <> 'draft' AND b.started_at <= :until
      ORDER BY b.started_at DESC, b.id DESC LIMIT :limit`, { until, limit: RECENT_BATCH_LIMIT });
    return {
      timezone, ...window, activity, minimumSamples: MINIMUM_SAMPLES,
      batches: batches.map((batch) => ({ ...batchInsight(db, batch, until), state: batch.state })),
      routing: readRoutingPreview(db, policyFor, window, previewChoice),
    };
  });
}

function batchInsight(db: Db, batch: RecentBatch, through: number): Omit<BatchInsight, "state"> {
  const { id, name, project, state, started_at, finished_at } = batch;
  const result = readBatchForecast(db, batch);
  const actualFinishAt = state === "done" && started_at !== null && finished_at !== null
    && finished_at >= started_at && finished_at <= through
    ? finished_at : null;
  const score = result.source === "recorded" && result.forecast !== null && actualFinishAt !== null
    ? scoreBatchForecast(result.forecast, batch) : null;
  return {
    id, name, project, startedAt: started_at, actualFinishAt, ...result, score,
  };
}

export function readWeeklyReport(db: Db, now: number, timezone: string, date: string | null): WeeklyReportSnapshot | null {
  const weeks = reportWeeks(date, now, timezone);
  if (weeks === null) return null;

  return readTransaction(db, () => {
    const current = readWeek(db, weeks.week);
    const previous = readWeek(db, weeks.previousWeek);
    return { timezone, minimumSamples: MINIMUM_SAMPLES, week: current.period, previousWeek: previous.period, batches: current.batches };
  });
}

function readWeek(db: Db, week: ReportWeek) {
  const { from, observedUntil: until } = week;
  const window = { from, until };
  const activity = from < until ? readActivity(db, window) : emptyActivity();
  // Include batches open at any point in the period and outcomes at its opening boundary.
  const rows = from < until ? all<RecentBatch>(db, `${BATCH_ROWS}
    WHERE b.state <> 'draft' AND b.started_at < :until
      AND (b.finished_at IS NULL OR b.finished_at >= :from)
    ORDER BY b.started_at DESC, b.id DESC`, window) : [];
  let batchesStarted = 0;
  let batchesCompleted = 0;
  let scoredForecasts = 0;
  let totalAbsoluteErrorMs = 0;
  const batches = rows.map((row): WeeklyBatch => {
    const batch = batchInsight(db, row, until - 1);
    if (row.started_at !== null && row.started_at >= from) batchesStarted++;
    if (batch.actualFinishAt !== null && batch.actualFinishAt >= from) {
      batchesCompleted++;
      if (batch.score !== null) {
        scoredForecasts++;
        totalAbsoluteErrorMs += batch.score.absoluteErrorMs;
      }
    }
    const outcome = batch.actualFinishAt !== null ? "completed"
      : row.state === "stopped" && row.finished_at !== null && row.finished_at < until ? "stopped" : null;
    return { ...batch, outcome };
  });
  const period: WeeklyReportPeriod = {
    ...week, activity, batchesInPeriod: batches.length, batchesStarted, batchesCompleted, scoredForecasts,
    hasActivity: batches.length > 0 || activity.timedCards > 0 || activity.timedRuns > 0
      || activity.fixAttemptsStarted > 0 || activity.ownerDecisions > 0 || Object.values(activity.reviewFindings).some((count) => count > 0),
    meanAbsoluteErrorMs: scoredForecasts > 0 ? totalAbsoluteErrorMs / scoredForecasts : null,
  };
  return { period, batches };
}
