import { deepStrictEqual, equal, ok, throws } from "node:assert/strict";
import { test } from "node:test";

import { getBatch, insertBatch, insertProject, setBatchState, transaction } from "../src/db/index.ts";
import { readBatchForecast, recordBatchForecast } from "../src/insights/batch-data.ts";
import { forecastBatchAtStart, scoreBatchForecast } from "../src/insights/forecast.ts";
import { memoryDb } from "./support/db.ts";

const target = { id: 10, started_at: 100 };
const completed = (id: number, start: number, end: number) =>
  ({ id, state: "done" as const, started_at: start, finished_at: end });

test("batch-start forecasts use only comparable batches already completed", () => {
  const result = forecastBatchAtStart(target, [
    completed(1, 25, 55),
    completed(2, 10, 20),
    completed(3, 0, 55),
    completed(4, 1, 21),
    completed(5, 60, 100),
    completed(6, 90, 150),
    completed(10, 100, 120),
    { ...completed(8, 0, 70), state: "stopped" },
    { ...completed(9, 0, 70), started_at: null },
    { ...completed(11, 0, 70), finished_at: null },
    completed(12, 70, 69),
  ], 4);

  deepStrictEqual(result, {
    sampleSize: 4,
    forecast: { batchId: 10, issuedAt: 100, typicalFinishAt: 125, historicalP80FinishAt: 155 },
  });
});

test("batch-start forecasts report the sample size when comparable history is thin", () => {
  deepStrictEqual(forecastBatchAtStart(target, [completed(1, 20, 80)], 2), { sampleSize: 1, forecast: null });
  throws(() => forecastBatchAtStart(target, [], 0), RangeError);
});

test("scoring uses the original forecast and the matching completed batch", () => {
  const { forecast } = forecastBatchAtStart(target, [completed(1, 20, 50)], 1);
  if (!forecast) throw new Error("Expected a forecast");

  deepStrictEqual(scoreBatchForecast(forecast, completed(10, 100, 120)),
    { errorMs: -10, absoluteErrorMs: 10, finishedWithinHistoricalP80: true });
  deepStrictEqual(scoreBatchForecast(forecast, completed(10, 100, 130)),
    { errorMs: 0, absoluteErrorMs: 0, finishedWithinHistoricalP80: true });
  deepStrictEqual(scoreBatchForecast(forecast, completed(10, 100, 145)),
    { errorMs: 15, absoluteErrorMs: 15, finishedWithinHistoricalP80: false });
  equal(scoreBatchForecast(forecast, completed(11, 100, 145)), null);
  equal(scoreBatchForecast(forecast, completed(10, 110, 145)), null);
  equal(scoreBatchForecast(forecast, { ...completed(10, 100, 145), finished_at: null }), null);
  equal(scoreBatchForecast(forecast, completed(10, 100, 99)), null);
  equal(scoreBatchForecast(forecast, { ...completed(10, 100, 145), state: "stopped" }), null);
});

test("SQLite keeps a half-millisecond median and excludes batches finishing after launch", (t) => {
  const db = memoryDb();
  t.after(() => db.close());
  const project_id = insertProject(db, { name: "Forecast project", repo: "example/forecast" }, 0);
  for (const [name, start, finish] of [
    ["Prior 1", 10, 11], ["Prior 2", 20, 22], ["Prior 3", 30, 33], ["Prior 4", 40, 44],
    ["Finishes after launch", 50, 101],
  ] as const) {
    const id = insertBatch(db, { project_id, name }, start);
    setBatchState(db, id, "running", start);
    setBatchState(db, id, "done", finish);
  }
  const id = insertBatch(db, { project_id, name: "Target" }, 90);
  transaction(db, () => {
    setBatchState(db, id, "running", 100);
    recordBatchForecast(db, id);
  });

  const batch = getBatch(db, id);
  ok(batch);
  deepStrictEqual(readBatchForecast(db, batch), {
    source: "recorded",
    sampleSize: 4,
    forecast: { batchId: id, issuedAt: 100, typicalFinishAt: 102.5, historicalP80FinishAt: 104 },
  });
});
