import { fileURLToPath } from "node:url";
import { CLI_ID } from "../cli-config.ts";
import { CLI_LAUNCH_KEY } from "../cli-ssh.ts";
import { rehearseCodex } from "./codex-rehearsal.ts";
import { exchange } from "./exchange.ts";
import { clearStaleLock, initJournal, openJournal, readRunnerConfig } from "./journal.ts";
import { CodexTrialRefusal } from "./codex-trial-refusal.ts";
import { readMessage } from "./wire.ts";
import { supervise, type WorkerJob } from "./worker.ts";

async function liveCommand(path: string) {
  const { runLiveCodexOperator } = await import("./codex-live-operator.ts");
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await runLiveCodexOperator(path, fileURLToPath(import.meta.url), cancel.signal);
    process.stdout.write("Codex trial completed. The report is private.\n");
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) {
  const [mode, path, ...extra] = process.argv.slice(2);
  try {
    process.umask(0o077);
    if (!path || (mode !== "clear-stale" && extra.length)) throw new Error("Invalid runner command.");
    if (mode === "run-live-codex") await liveCommand(path);
    else await runnerCommand(mode, path, extra);
  } catch (error) {
    // Requests, subprocess output, paths and credentials belong on private channels only.
    if (mode === "run-live-codex") {
      process.stderr.write(error instanceof CodexTrialRefusal ? "The Codex live trial was refused (" + error.code + ").\n"
        : "The Codex live trial could not be confirmed.\n");
    } else process.stderr.write("The runner could not confirm the exchange.\n");
    process.exitCode = 1;
  }
}

async function runnerCommand(mode: string, path: string, extra: string[]) {
  const config = readRunnerConfig(path);
  if (mode === "clear-stale") {
    const [reference, key] = extra;
    if (extra.length !== 2 || !CLI_ID.test(reference) || !CLI_LAUNCH_KEY.test(key)) throw new Error("Invalid runner command.");
    const result = clearStaleLock(config, reference, key);
    process.stdout.write(JSON.stringify(result));
    if (!result.cleared) process.exitCode = 1;
  } else if (mode === "init") process.stdout.write(JSON.stringify({ identity: initJournal(config) }));
  else if (mode === "rehearse-codex") process.stdout.write(JSON.stringify(await rehearseCodex(config)) + "\n");
  else if (mode === "read-rehearsal-report" && config.offlineCodexRehearsal) {
    const { journal } = openJournal(config);
    try {
      const report = journal.prepare("SELECT body FROM rehearsal_report").get();
      if (typeof report?.body !== "string") process.exitCode = 1;
      else process.stdout.write(report.body + "\n");
    } finally {
      journal.close();
    }
  } else if (mode === "exchange") {
    const reply = await exchange(config, await readMessage(process.stdin), fileURLToPath(import.meta.url), path);
    process.stdout.write(JSON.stringify(reply));
  } else if (mode === "supervise") {
    await supervise(config, await readMessage(process.stdin) as WorkerJob);
  } else throw new Error("Invalid runner command.");
}
