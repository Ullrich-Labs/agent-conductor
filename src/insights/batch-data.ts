import { all, getBatch, one, run, type BatchRow, type Db } from "../db/index.ts";
import { forecastBatchAtStart, type BatchTiming } from "./forecast.ts";

export const MINIMUM_SAMPLES = 3;

type ProjectBatch = BatchTiming & Pick<BatchRow, "project_id">;

function historicalBaseline(db: Db, batch: ProjectBatch) {
  const { id, project_id, started_at } = batch;
  if (started_at === null) return { sampleSize: 0, forecast: null };
  const history = all<BatchTiming>(db, `
    SELECT id, state, started_at, finished_at FROM batch
    WHERE project_id = :project_id AND state = 'done' AND finished_at < :started_at`, { project_id, started_at });
  return forecastBatchAtStart({ id, started_at }, history, MINIMUM_SAMPLES);
}

/** Called inside the transaction that changes a draft batch to running. Keep thin samples too. */
export function recordBatchForecast(db: Db, id: number): void {
  const batch = getBatch(db, id);
  if (batch?.state !== "running" || batch.started_at === null) throw new Error("The forecast requires a started batch.");
  const { sampleSize, forecast } = historicalBaseline(db, batch);
  run(db, `INSERT INTO batch_forecast (batch_id, issued_at, sample_size, typical_finish_at, historical_p80_finish_at)
    VALUES (:id, :issuedAt, :sampleSize, :typical, :p80) ON CONFLICT (batch_id) DO NOTHING`, {
    id, issuedAt: batch.started_at, sampleSize, typical: forecast?.typicalFinishAt ?? null, p80: forecast?.historicalP80FinishAt ?? null,
  });
}

export function readBatchForecast(db: Db, batch: ProjectBatch) {
  const recorded = one<{
    issued_at: number;
    sample_size: number;
    typical_finish_at: number | null;
    historical_p80_finish_at: number | null;
  }>(db, `SELECT issued_at, sample_size, typical_finish_at, historical_p80_finish_at FROM batch_forecast WHERE batch_id = :id`,
  { id: batch.id });
  if (recorded === undefined) return { ...historicalBaseline(db, batch), source: "historical" as const };

  const { issued_at, sample_size, typical_finish_at, historical_p80_finish_at } = recorded;
  const forecast = typical_finish_at === null || historical_p80_finish_at === null ? null : {
    batchId: batch.id, issuedAt: issued_at, typicalFinishAt: typical_finish_at, historicalP80FinishAt: historical_p80_finish_at,
  };
  return { sampleSize: sample_size, forecast, source: "recorded" as const };
}
