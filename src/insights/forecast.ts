import type { BatchRow } from "../db/work.ts";

export type BatchTiming = Pick<BatchRow, "id" | "state" | "started_at" | "finished_at">;

interface BatchStart {
  id: number;
  started_at: number;
}

export interface BatchForecast {
  batchId: number;
  issuedAt: number;
  typicalFinishAt: number;
  historicalP80FinishAt: number;
}

/**
 * Establish a batch-start baseline from comparable historical batches supplied by the caller.
 * The historical 80th percentile is a sample statistic. Live coverage is measured by scoring
 * forecasts against completed batches.
 */
export function forecastBatchAtStart(batch: BatchStart, history: readonly BatchTiming[], minimumSamples: number) {
  if (!Number.isSafeInteger(minimumSamples) || minimumSamples < 1) {
    throw new RangeError("A forecast requires a positive minimum sample size.");
  }

  const durations: number[] = [];
  for (const prior of history) {
    if (prior.id === batch.id || prior.state !== "done" || prior.started_at === null || prior.finished_at === null) continue;
    if (prior.finished_at >= batch.started_at || prior.finished_at < prior.started_at) continue;
    durations.push(prior.finished_at - prior.started_at);
  }
  const sampleSize = durations.length;
  if (sampleSize < minimumSamples) return { sampleSize, forecast: null };

  durations.sort((a, b) => a - b);
  const middle = Math.floor(sampleSize / 2);
  const median = sampleSize % 2 === 0 ? (durations[middle - 1] + durations[middle]) / 2 : durations[middle];
  const historicalP80 = durations[Math.ceil(sampleSize * 0.8) - 1];
  const forecast: BatchForecast = {
    batchId: batch.id,
    issuedAt: batch.started_at,
    typicalFinishAt: batch.started_at + median,
    historicalP80FinishAt: batch.started_at + historicalP80,
  };
  return { sampleSize, forecast };
}

export function scoreBatchForecast(forecast: BatchForecast, batch: BatchTiming) {
  if (batch.id !== forecast.batchId || batch.state !== "done" || batch.started_at !== forecast.issuedAt
      || batch.finished_at === null || batch.finished_at < forecast.issuedAt) return null;

  const errorMs = batch.finished_at - forecast.typicalFinishAt;
  return {
    errorMs,
    absoluteErrorMs: Math.abs(errorMs),
    finishedWithinHistoricalP80: batch.finished_at <= forecast.historicalP80FinishAt,
  };
}
