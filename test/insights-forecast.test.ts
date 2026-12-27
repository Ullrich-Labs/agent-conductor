import { deepStrictEqual, equal, ok, throws } from "node:assert/strict";
import { test } from "node:test";

import { getBatch, insertBatch, insertProject, setBatchState, transaction } from "../src/db/index.ts";
import { defaultPolicy } from "../src/engine/index.ts";
import { readBatchForecast, recordBatchForecast } from "../src/insights/batch-data.ts";
import { forecastBatchAtStart, scoreBatchForecast } from "../src/insights/forecast.ts";
import { readInsights } from "../src/server/insights-data.ts";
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

test("Insights compares recorded scores per project by finish time and batch id", (t) => {
  const db = memoryDb();
  t.after(() => db.close());
  const project = insertProject(db, { name: "Forecast project", repo: "example/forecast" }, 0);
  const other = insertProject(db, { name: "Other project", repo: "example/other" }, 0);
  function addBatch(project_id: number, start: number, finish: number, recorded = false, state: "done" | "stopped" = "done") {
    const id = insertBatch(db, { project_id, name: `Batch ${start}` }, start);
    setBatchState(db, id, "running", start);
    if (recorded) recordBatchForecast(db, id);
    setBatchState(db, id, state, finish);
    return id;
  }
  for (const projectId of [project, other]) {
    for (const start of [0, 20, 40]) addBatch(projectId, start, start + 10);
  }
  addBatch(project, 70, 86, true);
  addBatch(project, 123, 130, true);
  addBatch(project, 110, 120, true);
  const onForecast = addBatch(project, 120, 130, true);
  addBatch(project, 140, 150, true, "stopped");
  addBatch(project, 160, 180);
  addBatch(other, 165, 180, true);

  const snapshot = readInsights(db, 200, "UTC", () => defaultPolicy("test"), null);
  equal(snapshot.batches.find(({ id }) => id === onForecast)?.projectId, project);
  deepStrictEqual(snapshot.forecastComparisons, [
    { project: "Other project", latestAbsMs: 5, previousAbsMs: null, changeMs: null, scoredSamples: 1 },
    { project: "Forecast project", latestAbsMs: 0, previousAbsMs: 3, changeMs: -3, scoredSamples: 4 },
  ]);
});
