import type { BatchState } from "../db/enums.ts";
import type { summarizeActivity } from "./activity.ts";
import type { BatchForecast, scoreBatchForecast } from "./forecast.ts";
import type { ReportWeek } from "./report-week.ts";

export interface BatchInsight {
  id: number;
  name: string;
  project: string;
  state: BatchState;
  startedAt: number | null;
  actualFinishAt: number | null;
  sampleSize: number;
  forecast: BatchForecast | null;
  source: "recorded" | "historical";
  score: ReturnType<typeof scoreBatchForecast>;
}

export interface InsightsSnapshot {
  timezone: string;
  from: number;
  until: number;
  activity: ReturnType<typeof summarizeActivity>;
  minimumSamples: number;
  batches: BatchInsight[];
}

export interface WeeklyReportPeriod extends ReportWeek {
  hasActivity: boolean;
  activity: InsightsSnapshot["activity"];
  batchesInPeriod: number;
  batchesStarted: number;
  batchesCompleted: number;
  scoredForecasts: number;
  meanAbsoluteErrorMs: number | null;
}

export interface WeeklyBatch extends Omit<BatchInsight, "state"> {
  outcome: "completed" | "stopped" | null;
}

export interface WeeklyReportSnapshot {
  timezone: string;
  minimumSamples: number;
  week: WeeklyReportPeriod;
  previousWeek: WeeklyReportPeriod;
  batches: WeeklyBatch[];
}
