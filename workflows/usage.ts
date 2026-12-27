// Every morning: collect agent usage from all servers and rebuild the private usage page.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";

const { workflow, step, daily, Tick } = T3;
const PROJECT = `${homedir()}/projects/repos/Ullrich-Labs/agent-conductor`;

const run = (command: string, ...args: string[]) => Effect.tryPromise({
  try: async () => (await promisify(execFile)(command, args, { cwd: PROJECT })).stdout.trim(),
  catch: (error: Error & { stderr?: string; code?: unknown }) =>
    Object.assign(new Error(`${command} ${args.join(" ")}: ${String(error.stderr || error.message).slice(-800)}`), { code: error.code }),
});

workflow("usage", { version: 2, payload: Tick, triggers: [daily("06:00")] }, Effect.fn(function* () {
  return yield* step("refresh", { returns: Schema.String }, Effect.gen(function* () {
    yield* run("git", "pull", "--quiet", "--ff-only");
    // Exit code 1: a server could not be read. That must not stop the page, which marks that server. Other failures stop here.
    const collected = yield* run("node", "scripts/ops/agent-usage/collect.mjs").pipe(Effect.catch((error: Error & { code?: unknown }) =>
      error.code === 1 ? Effect.succeed(error.message) : Effect.fail(error)));
    yield* run("node", "scripts/ops/agent-usage/page.mjs");
    return collected;
  }));
}));

// Rendered by scripts/dev/brand.mjs from usage.ts.tmpl. Edit the .tmpl file, not this one.
