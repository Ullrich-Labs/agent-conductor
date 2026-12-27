import { all, getSettingValue, one, type Db, type ProjectRow } from "../db/index.ts";
import type { Policy } from "../engine/index.ts";
import type { Choices, ConnectionView, RulesDefaults, TestTarget, TestView } from "../settings/contract.ts";
import { NTFY_SECRET_NAME } from "./ntfy.ts";

export const GITHUB_REVIEWER_CONNECTION = {
  id: "github.reviewer", kind: "github", name: "GitHub reviewer", secretName: "github.reviewer.token", label: "Reviewer token",
  okLine: "The reviewer account can authenticate with GitHub.",
  setupLine: "Optional. Add a reviewer token with pull request write access to publish native GitHub approvals.",
} as const;

export const NTFY_CONNECTION = {
  id: "owner_alerts.ntfy", kind: "owner_alert", name: "Owner alerts · ntfy", secretName: NTFY_SECRET_NAME, label: "Access token",
  okLine: "The ntfy topic accepted the test notification and returned it from its cache.",
  setupLine: "Add the private ntfy topic’s access token.",
} as const;

export const CONNECTIONS = [
  {
    id: "github", kind: "github", name: "GitHub", secretName: "github.token", label: "Token",
    okLine: "The token can authenticate with GitHub.",
    setupLine: "Add a token that can read and write issues and read pull requests.",
  },
  {
    id: "runtime.t3code", kind: "agent_runtime", name: "Agent runtime: T3 Code", secretName: "runtime.t3code.token",
    label: "Access token", okLine: "The runtime health endpoint is reachable.",
    setupLine: "Add the runtime's access token.",
  },
  GITHUB_REVIEWER_CONNECTION,
  NTFY_CONNECTION,
] as const satisfies readonly {
  id: string; kind: ConnectionView["kind"]; name: string; secretName: string; label: string; okLine: string; setupLine: string;
}[];

export const projectRulesKey = (id: number) => `project.${id}.rules`;

export function projectRules(db: Db, project: ProjectRow, policy: Policy): RulesDefaults {
  return getSettingValue<RulesDefaults>(db, projectRulesKey(project.id)) ?? {
    parallelLimit: 1, maxFixRounds: policy.max_fix_rounds,
    workModel: policy.routing.work.model, reviewModel: policy.routing.review.model,
  };
}

export function projectPolicy(db: Db, base: Policy, projectId?: number): Policy {
  if (projectId === undefined) return base;
  const rules = getSettingValue<Partial<RulesDefaults>>(db, projectRulesKey(projectId));
  return rules === undefined || rules === null ? base : {
    ...base, max_fix_rounds: rules.maxFixRounds ?? base.max_fix_rounds,
    routing: {
      ...base.routing,
      work: { ...base.routing.work, model: rules.workModel ?? base.routing.work.model },
      fix: { ...base.routing.fix, model: rules.workModel ?? base.routing.fix.model },
      review: { ...base.routing.review, model: rules.reviewModel ?? base.routing.review.model },
    },
  };
}

export const DEFAULT_CHOICES: Choices = {
  models: ["default"], maxSlotsPerRole: 8, maxParallelLimit: 10, maxFixRounds: 10,
};

export interface TestRequest {
  target: TestTarget;
  id: string | number;
  keyRevision: number | null;
  commandId?: string;
  notify?: false;
  alertDestination?: string;
  pairing?: { by: number; reason: "initial_pairing" | "replace_identity"; issuer: string; expectedIdentity?: string };
}

export { SETTINGS_TEST_TIMEOUT_MS as TEST_TIMEOUT_MS } from "../db/outbox.ts";

const TEST_MESSAGES = {
  passed: "The check passed.",
  failed: "The check failed.",
  unreachable: "The endpoint is unreachable.",
  credentials_error: "The endpoint rejected the credentials.",
  configuration_error: "Check the endpoint or target configuration.",
  test_timeout: "The check timed out.",
  runtime_not_connected: "The agent runtime is not connected. Configure its health endpoint.",
  server_check_not_connected: "Configure the runtime’s server health endpoint to test this server.",
  key_unavailable: "The key required for this check is unavailable.",
  superseded: "The key changed before the check could run. Test again.",
  pairing_failed: "Pairing failed. Check the server address and credentials, then try again.",
  test_interrupted: "The test was interrupted. Check the destination before running another test.",
  alert_destination_changed: "The ntfy destination changed. Add a token and test the new destination.",
} as const;

export type TestOutcome = keyof typeof TEST_MESSAGES;

export interface TestRow {
  id: number;
  payload: string;
  state: "pending" | "sending" | "unknown" | "sent" | "failed" | "cancelled";
  created_at: number;
  sent_at: number | null;
  last_error: string | null;
}

export function readSettingsTests(db: Db) {
  // Keep a running test and its last completed predecessor. These rows store only target identifiers.
  const rows = all<TestRow>(db, `SELECT id, payload, state, created_at, sent_at, last_error FROM (
    SELECT id, payload, state, created_at, sent_at, last_error,
      row_number() OVER (PARTITION BY json_extract(payload, '$.target'), json_extract(payload, '$.id'),
        json_extract(payload, '$.alertDestination') ORDER BY id DESC) AS rank
    FROM outbox WHERE kind = 'settings_test'
  ) WHERE rank <= 2 ORDER BY id DESC`);
  const byTarget = new Map<string, { latest: TestRow; finished: TestRow | null }>();
  for (const row of rows) {
    const request = JSON.parse(row.payload) as TestRequest;
    const key = `${request.target}:${request.id}:${request.alertDestination ?? ""}`;
    const existing = byTarget.get(key);
    const finished = row.sent_at === null ? null : row;
    if (!existing) byTarget.set(key, { latest: row, finished });
    else existing.finished ??= finished;
  }
  return (target: TestTarget, id: number | string, destination?: string) => byTarget.get(`${target}:${id}:${destination ?? ""}`);
}

/** A credential error or a queue timeout cannot replace the last reachability observation. */
export function lastReachability(db: Db, target: "server" | "connection", id: number | string) {
  return one<{ available: 0 | 1; checkedAt: number }>(db, `SELECT state = 'sent' AS available, sent_at AS checkedAt
    FROM outbox WHERE kind = 'settings_test' AND sent_at IS NOT NULL
      AND json_extract(payload, '$.target') = :target AND json_extract(payload, '$.id') = :id
      AND (state = 'sent' OR last_error = 'unreachable')
    ORDER BY id DESC LIMIT 1`, { target, id });
}

export function testView(row: TestRow | null | undefined, success: string = TEST_MESSAGES.passed): TestView | null {
  if (!row) return null;
  if (row.sent_at === null) return { state: "running", startedAt: row.created_at, finishedAt: null, text: "Testing…" };
  return {
    state: row.state === "sent" ? "passed" : "failed", startedAt: row.created_at, finishedAt: row.sent_at,
    text: row.state === "sent" ? success
      : row.last_error && Object.hasOwn(TEST_MESSAGES, row.last_error)
        ? TEST_MESSAGES[row.last_error as TestOutcome] : TEST_MESSAGES.failed,
  };
}
