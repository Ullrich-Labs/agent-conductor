import type { createKeyStore, KeyProbe } from "../auth/index.ts";
import { getHost, getProject, getSecretRevision, moveOutbox, one, type Db, type Synchronous } from "../db/index.ts";
import { CONNECTIONS, type TestOutcome, type TestRequest, type TestRow } from "./settings-data.ts";
import type { SettingsChecks } from "./settings-checks.ts";

export function createSettingsWorker(db: Db, options: {
  checks: SettingsChecks;
  keys: ReturnType<typeof createKeyStore> | undefined;
  write: <T>(fn: () => Synchronous<T>) => Synchronous<T>;
  finish: (id: number, outcome: TestOutcome) => void;
}) {
  const { checks, keys } = options;
  let running: Promise<void> | undefined;
  let closed = false;

  function claim(): TestRow | undefined {
    const next = one<TestRow>(db, `SELECT id, payload, state, created_at, sent_at, last_error FROM outbox
      WHERE kind = 'settings_test' AND state IN ('pending', 'sending', 'unknown') ORDER BY id LIMIT 1`);
    if (!next || next.state === "sending") return next;
    return options.write(() => moveOutbox(db, next.id, next.state, "sending")) ? next : undefined;
  }

  async function check(request: TestRequest): Promise<TestOutcome> {
    const { target, id } = request;
    if (request.pairing && target === "server" && typeof id === "number") {
      try {
        return await checks.pairEnvironment?.(id) ? "passed" : "pairing_failed";
      } catch {
        return "pairing_failed";
      }
    }
    let check: KeyProbe | undefined;
    let name: string;
    if (target === "connection" && id === "github") {
      name = CONNECTIONS[0].secretName;
      check = checks.github;
    } else if (target === "connection" && id === "runtime.t3code") {
      name = CONNECTIONS[1].secretName;
      if (!checks.runtime) return "runtime_not_connected";
      check = checks.runtime;
    } else if (target === "project" && typeof id === "number") {
      name = CONNECTIONS[0].secretName;
      const project = getProject(db, id);
      if (project) check = checks.project(project.repo);
    } else if (target === "server" && typeof id === "number") {
      name = CONNECTIONS[1].secretName;
      if (!checks.runtime && !checks.server) return "runtime_not_connected";
      if (!checks.server) return "server_check_not_connected";
      const host = getHost(db, id);
      if (host) check = checks.server(host.name);
    } else {
      return "failed";
    }
    if (!check) return "failed";
    if (!keys || getSecretRevision(db, name) === undefined) return "key_unavailable";
    const result = await keys.testStored(name, check, request.keyRevision ?? undefined);
    if (result === "unset") return "key_unavailable";
    if (result === "unknown" || result === "busy") return "failed";
    return result;
  }

  async function drain(): Promise<void> {
    while (!closed) {
      const job = claim();
      if (!job) return;
      let outcome: TestOutcome;
      try {
        outcome = await check(JSON.parse(job.payload) as TestRequest);
      } catch {
        outcome = "failed";
      }
      if (!closed) options.finish(job.id, outcome);
    }
  }

  return {
    wake(): Promise<void> {
      if (closed) return Promise.resolve();
      // Defer the first claim until the HTTP response to the queueing command can finish.
      running ??= Promise.resolve().then(drain).catch(() => {
        console.error("The Settings test queue could not be processed.");
      }).finally(() => { running = undefined; });
      return running;
    },
    close() { closed = true; },
  };
}
