import type { createKeyStore, KeyProbe } from "../auth/index.ts";
import { getHost, getProject, getSecretRevision, moveOutbox, one, run, type Db, type Synchronous } from "../db/index.ts";
import { CONNECTIONS, GITHUB_REVIEWER_CONNECTION, NTFY_CONNECTION, type TestOutcome, type TestRequest, type TestRow } from "./settings-data.ts";
import type { SettingsChecks } from "./settings-checks.ts";

export function createSettingsWorker(db: Db, options: {
  checks: SettingsChecks;
  keys: ReturnType<typeof createKeyStore> | undefined;
  pairingIssuer: string;
  write: <T>(fn: () => Synchronous<T>) => Synchronous<T>;
  finish: (id: number, outcome: TestOutcome, verifiedIdentity?: string) => void;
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
    let check: KeyProbe | undefined;
    let name: string;
    if (target === "connection" && id === "github") {
      name = CONNECTIONS[0].secretName;
      check = checks.github;
    } else if (target === "connection" && id === GITHUB_REVIEWER_CONNECTION.id) {
      name = GITHUB_REVIEWER_CONNECTION.secretName;
      check = checks.githubReviewer;
    } else if (target === "connection" && id === NTFY_CONNECTION.id) {
      if (!checks.ntfy || request.alertDestination !== checks.ntfy.destination) return "alert_destination_changed";
      name = checks.ntfy.secretName;
      check = checks.ntfy.probe;
    } else if (target === "connection" && id === "runtime.t3code") {
      name = CONNECTIONS[1].secretName;
      if (!checks.runtime) return "runtime_not_connected";
      check = checks.runtime;
    } else if (target === "project" && typeof id === "number") {
      name = CONNECTIONS[0].secretName;
      const project = getProject(db, id);
      if (project) check = checks.project(project.repo);
    } else if (target === "server" && typeof id === "number") {
      const host = getHost(db, id);
      if (checks.cliServer) return host ? checks.cliServer.test(host.id) : "failed";
      name = CONNECTIONS[1].secretName;
      if (!checks.runtime && !checks.server) return "runtime_not_connected";
      if (!checks.server) return "server_check_not_connected";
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

  async function pair(job: TestRow, request: TestRequest): Promise<string | undefined> {
    const { id, pairing } = request;
    if (request.target !== "server" || !pairing || typeof id !== "number" || !checks.pairing) return;
    let expected = pairing.expectedIdentity;
    if (expected === undefined) {
      // An interrupted job without a bound identity cannot safely authorize another environment.
      if (job.state !== "pending" || pairing.issuer !== options.pairingIssuer) return;
      const firstIdentity = await checks.pairing.identify(id);
      if (firstIdentity === undefined || closed) return;
      const bound = options.write(() => run(db, `UPDATE outbox
        SET payload = json_set(payload, '$.pairing.expectedIdentity', :expected)
        WHERE id = :id AND kind = 'settings_test' AND state = 'sending'
          AND json_type(payload, '$.pairing.expectedIdentity') IS NULL`, { id: job.id, expected: firstIdentity }));
      if (!bound) return;
      expected = firstIdentity;
    }
    return await checks.pairing.verify(id, expected) ? expected : undefined;
  }

  async function drain(): Promise<void> {
    while (!closed) {
      const job = claim();
      if (!job) return;
      let outcome: TestOutcome = "failed";
      let verifiedIdentity: string | undefined;
      try {
        const request = JSON.parse(job.payload) as TestRequest;
        if (request.pairing) {
          outcome = "pairing_failed";
          verifiedIdentity = await pair(job, request);
          if (verifiedIdentity !== undefined) outcome = "passed";
        } else if (request.target === "connection" && request.id === NTFY_CONNECTION.id && job.state !== "pending") {
          outcome = "test_interrupted";
        } else {
          outcome = await check(request);
        }
      } catch {
        // Keep the failure outcome associated with the queued test.
      }
      if (!closed) options.finish(job.id, outcome, verifiedIdentity);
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
