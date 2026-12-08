import { fileURLToPath } from "node:url";
import { CLI_ID } from "../cli-config.ts";
import { CLI_LAUNCH_KEY } from "../cli-ssh.ts";
import { exchange } from "./exchange.ts";
import { clearStaleLock, initJournal, readRunnerConfig } from "./journal.ts";
import { readMessage } from "./wire.ts";
import { supervise, type WorkerJob } from "./worker.ts";

if (import.meta.main) {
  try {
    process.umask(0o077);
    const [mode, path, ...extra] = process.argv.slice(2);
    if (!path || (mode !== "clear-stale" && extra.length)) throw new Error("Invalid runner command.");
    const config = readRunnerConfig(path);
    if (mode === "clear-stale") {
      const [reference, key] = extra;
      if (extra.length !== 2 || !CLI_ID.test(reference) || !CLI_LAUNCH_KEY.test(key)) throw new Error("Invalid runner command.");
      const result = clearStaleLock(config, reference, key);
      process.stdout.write(JSON.stringify(result));
      if (!result.cleared) process.exitCode = 1;
    } else if (mode === "init") process.stdout.write(JSON.stringify({ identity: initJournal(config) }));
    else if (mode === "exchange") {
      const reply = await exchange(config, await readMessage(process.stdin), fileURLToPath(import.meta.url), path);
      process.stdout.write(JSON.stringify(reply));
    } else if (mode === "supervise") {
      await supervise(config, await readMessage(process.stdin) as WorkerJob);
    }
    else throw new Error("Invalid runner command.");
  } catch {
    // Requests, subprocess output, paths and credentials belong on private channels only.
    process.stderr.write("The runner could not confirm the exchange.\n");
    process.exitCode = 1;
  }
}
