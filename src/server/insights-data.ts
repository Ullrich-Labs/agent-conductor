import { all, readTransaction, type BatchRow, type Db } from "../db/index.ts";
import { triageAdvice } from "../db/gate.ts";
import type { Policy } from "../engine/index.ts";
import { emptyActivity, summarizeActivity } from "../insights/activity.ts";
import { MINIMUM_SAMPLES, readBatchForecast } from "../insights/batch-data.ts";
import type { BatchInsight, InsightsSnapshot, WeeklyBatch, WeeklyReportPeriod, WeeklyReportSnapshot } from "../insights/contract.ts";
import { scoreBatchForecast, type BatchTiming } from "../insights/forecast.ts";
import { reportWeeks, type ReportWeek } from "../insights/report-week.ts";
import { readOwnerAlertHealth } from "./owner-alert-health.ts";
import { readRoutingPreview, type RoutingProfileForHost } from "./routing-preview.ts";

const ACTIVITY_WINDOW_MS = 30 * 86_400_000;
const RECENT_BATCH_LIMIT = 20;
const RECENT_TRIAGE_LIMIT = 20;

type ActivityFacts = Parameters<typeof summarizeActivity>[1];
type RecentBatch = BatchTiming & Pick<BatchRow, "name" | "project_id"> & { project: string };
type TriageRun = Parameters<typeof triageAdvice>[0];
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

function readTriage(db: Db, window: { from: number; until: number }): Pick<InsightsSnapshot, "triage" | "triageCounts"> {
  const completedInWindow = "r.state = 'succeeded' AND r.ended_at >= :from AND r.ended_at <= :until";
  const results = all<TriageRun>(db, `SELECT r.kind, r.state, r.result, r.base_sha
    FROM gate_triage t JOIN run r ON r.id = t.run_id WHERE ${completedInWindow}`, window);
  const triageCounts = { completed: 0, unknown: 0 };
  for (const row of results) {
    const advice = triageAdvice(row);
    if (!advice) continue;
    triageCounts.completed++;
    if (advice.category === "unknown") triageCounts.unknown++;
  }
  const rows = all<TriageRun & { cardTitle: string; project: string; finishedAt: number }>(db,
    `SELECT r.kind, r.state, r.result, r.base_sha, c.title AS cardTitle, p.name AS project, r.ended_at AS finishedAt
    FROM gate_triage t JOIN run r ON r.id = t.run_id JOIN card c ON c.id = r.card_id JOIN project p ON p.id = c.project_id
    WHERE ${completedInWindow}
    ORDER BY r.ended_at DESC, r.id DESC LIMIT :limit`, { ...window, limit: RECENT_TRIAGE_LIMIT });
  return {
    triageCounts,
    triage: rows.flatMap((row) => {
      const advice = triageAdvice(row);
      return advice ? [{ ...advice, cardTitle: row.cardTitle, project: row.project, finishedAt: row.finishedAt }] : [];
    }),
  };
}

function compareForecasts(batches: BatchInsight[]): InsightsSnapshot["forecastComparisons"] {
  type ScoredBatch = { id: number; actualFinishAt: number; absoluteErrorMs: number };
  const projects = new Map<number, { project: string; scored: ScoredBatch[] }>();
  for (const batch of batches) {
    let group = projects.get(batch.projectId);
    if (group === undefined) {
      group = { project: batch.project, scored: [] };
      projects.set(batch.projectId, group);
    }
    if (batch.score !== null) {
      group.scored.push({ id: batch.id, actualFinishAt: batch.actualFinishAt!, absoluteErrorMs: batch.score.absoluteErrorMs });
    }
  }
  return [...projects.values()].map(({ project, scored }) => {
    const [latest, previous] = scored.sort((a, b) => b.actualFinishAt - a.actualFinishAt || b.id - a.id);
    const latestAbsMs = latest?.absoluteErrorMs ?? null;
    const previousAbsMs = previous?.absoluteErrorMs ?? null;
    return {
      project, latestAbsMs, previousAbsMs, scoredSamples: scored.length,
      changeMs: latestAbsMs === null || previousAbsMs === null ? null : latestAbsMs - previousAbsMs,
    };
  });
}

export function readInsights(db: Db, until: number, timezone: string, policyFor: (projectId?: number) => Policy,
  previewChoice: string | null, alertsEnabled = false, routingProfile?: RoutingProfileForHost): InsightsSnapshot {
  const from = until - ACTIVITY_WINDOW_MS;
  return readTransaction(db, () => {
    const window = { from, until };
    const activity = readActivity(db, window);
    const rows = all<RecentBatch>(db, `${BATCH_ROWS}
      WHERE b.state <> 'draft' AND b.started_at <= :until
      ORDER BY b.started_at DESC, b.id DESC LIMIT :limit`, { until, limit: RECENT_BATCH_LIMIT });
    const batches = rows.map((batch) => ({ ...batchInsight(db, batch, until), state: batch.state }));
    return {
      timezone, ...window, activity, minimumSamples: MINIMUM_SAMPLES,
      ownerAlerts: readOwnerAlertHealth(db, alertsEnabled),
      batches, forecastComparisons: compareForecasts(batches),
      ...readTriage(db, window),
      routing: readRoutingPreview(db, policyFor, window, previewChoice, routingProfile),
    };
  });
}

function batchInsight(db: Db, batch: RecentBatch, through: number): Omit<BatchInsight, "state"> {
  const { id, name, project_id, project, state, started_at, finished_at } = batch;
  const result = readBatchForecast(db, batch);
  const actualFinishAt = state === "done" && started_at !== null && finished_at !== null
    && finished_at >= started_at && finished_at <= through
    ? finished_at : null;
  const score = result.source === "recorded" && result.forecast !== null && actualFinishAt !== null
    ? scoreBatchForecast(result.forecast, batch) : null;
  return {
    id, name, projectId: project_id, project, startedAt: started_at, actualFinishAt, ...result, score,
  };
}

export function readWeeklyReport(db: Db, now: number, timezone: string, date: string | null): WeeklyReportSnapshot | null {
  const weeks = reportWeeks(date, now, timezone);
  if (weeks === null) return null;

  return readTransaction(db, () => {
    const current = readWeek(db, weeks.week);
    const previous = readWeek(db, weeks.previousWeek);
    return {
      timezone, minimumSamples: MINIMUM_SAMPLES, week: current.period, previousWeek: previous.period,
      navigation: weeks.navigation, batches: current.batches,
    };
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
