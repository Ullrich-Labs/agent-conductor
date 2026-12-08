import type { BatchState } from "../db/enums.ts";
import type { summarizeActivity } from "./activity.ts";
import type { BatchForecast, scoreBatchForecast } from "./forecast.ts";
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
  routing: {
    batches: RoutingBatchPreview[];
    choiceAccepted: boolean;
  };
}
