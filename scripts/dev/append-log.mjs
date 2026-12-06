import { appendFileSync, closeSync, openSync, readSync, statSync } from "node:fs";

export function appendLogEntry(file, entry) {
  const line = JSON.stringify(entry);
  if (!line?.startsWith("{")) throw new TypeError("A log entry must serialize to a JSON object");

  const size = statSync(file, { throwIfNoEntry: false })?.size;
  if (size) {
    const log = openSync(file, "r");
    try {
      const last = Buffer.alloc(1);
      if (readSync(log, last, 0, 1, size - 1) !== 1 || last[0] !== 10) {
        throw new Error("The existing log must end in a newline");
      }
    } finally {
      closeSync(log);
    }
  }
  appendFileSync(file, line + "\n", { encoding: "utf8", flag: "a" });
}
