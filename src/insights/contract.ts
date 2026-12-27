import type { BatchState } from "../db/enums.ts";
import type { summarizeActivity } from "./activity.ts";
import type { BatchForecast, scoreBatchForecast } from "./forecast.ts";
import type { ReportWeek } from "./report-week.ts";
import type { TriageAdvice } from "../now/contract.ts";
import type { OwnerAlertHealth } from "../settings/contract.ts";
import type { RoutingDecision, RoutingRole } from "./routing.ts";

interface RoutingPreviewRoute {
  id: string;
  server: string;
  runtime: string;
  model: string;
  effort: string;
  source: "policy" | "thread_launch";
  comparableCards: number | null;
  medianElapsedMs: number | null;
}

export interface RoutingCardPreview {
  cardId: number;
  title: string;
  role: RoutingRole;
  decision: RoutingDecision;
  reason: string;
  defaultRoute: RoutingPreviewRoute | null;
  alternative: RoutingPreviewRoute | null;
  selectedRoute: string | null;
  evidence: "supported" | "unknown";
  screenedCards: number | null;
  exclusions: Record<string, Record<string, number>>;
  offer: string | null;
}

export interface RoutingBatchPreview {
  id: number;
  name: string;
  cards: RoutingCardPreview[];
}

export interface BatchInsight {
  id: number;
  name: string;
  projectId: number;
  project: string;
  state: BatchState;
  startedAt: number | null;
  actualFinishAt: number | null;
  sampleSize: number;
  forecast: BatchForecast | null;
  source: "recorded" | "historical";
  score: ReturnType<typeof scoreBatchForecast>;
}

interface ForecastComparison {
  project: string;
  latestAbsMs: number | null;
  previousAbsMs: number | null;
  changeMs: number | null;
  scoredSamples: number;
}

export interface InsightsSnapshot {
  timezone: string;
  from: number;
  until: number;
  activity: ReturnType<typeof summarizeActivity>;
  ownerAlerts: OwnerAlertHealth;
  minimumSamples: number;
  batches: BatchInsight[];
  forecastComparisons: ForecastComparison[];
  triageCounts: { completed: number; unknown: number };
  triage: (TriageAdvice & { cardTitle: string; project: string; finishedAt: number })[];
  routing: {
    batches: RoutingBatchPreview[];
    choiceAccepted: boolean;
  };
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
  navigation: { previousDate: string | null; nextDate: string | null };
  batches: WeeklyBatch[];
}
