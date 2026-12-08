import type { BatchState } from "../db/enums.ts";
import type { summarizeActivity } from "./activity.ts";
import type { BatchForecast, scoreBatchForecast } from "./forecast.ts";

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
