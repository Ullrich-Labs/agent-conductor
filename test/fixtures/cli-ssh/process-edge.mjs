import { closeSync, renameSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const mode = basename(process.argv[1], ".mjs");
const reply = JSON.stringify({ identity: "a".repeat(64), kind: "unclear" });
if (mode === "stderr-flood") {
  process.stderr.write(Buffer.alloc(128 * 1024, 120), () => process.stdout.write(reply));
} else if (mode === "stdin-closed") {
  closeSync(0);
  setTimeout(() => process.stdout.write(reply), 100);
} else {
  // Exercise escalation as well as the deadline. The test acts only after the child is ready.
  process.on("SIGTERM", () => {});
  const temporary = new URL(mode + ".tmp", import.meta.url);
  writeFileSync(temporary, JSON.stringify({ ssh: process.pid, watchdog: process.ppid }));
  renameSync(temporary, new URL(mode + ".json", import.meta.url));
  setInterval(() => {}, 1_000);
}
