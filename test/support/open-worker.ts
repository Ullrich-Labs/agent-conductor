// Worker for the concurrent-open test: waits for the start signal, then opens the database once.

import { parentPort, workerData } from "node:worker_threads";
import { openDatabase } from "../../src/db/index.ts";

const { file, signal } = workerData as { file: string; signal: SharedArrayBuffer };
const flag = new Int32Array(signal);
parentPort!.postMessage({ ready: true });
Atomics.wait(flag, 0, 0);
try {
  openDatabase(file).close();
  parentPort!.postMessage({ ok: true });
} catch (error) {
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
  parentPort!.postMessage({ ok: false, error: `${String(error)}${cause}` });
}
