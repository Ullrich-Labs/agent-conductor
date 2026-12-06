import { all, getSettingValue, type Db, type ProjectRow } from "../db/index.ts";
import type { Policy } from "../engine/index.ts";
import type { Choices, ConnectionView, RulesDefaults, TestTarget, TestView } from "../settings/contract.ts";

export const CONNECTIONS = [
  {
    id: "github", kind: "github", name: "GitHub", secretName: "github.token", label: "Token",
    okLine: "Can read and write issues and read pull requests.",
    setupLine: "Add a token that can read and write issues and read pull requests.",
  },
  {
    id: "runtime.t3code", kind: "agent_runtime", name: "Agent runtime: T3 Code", secretName: "runtime.t3code.token",
    label: "Access token", okLine: "The runtime is ready to start and watch runs.",
    setupLine: "Add the runtime's access token.",
  },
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

export const DEFAULT_CHOICES: Choices = {
  models: ["default"], maxSlotsPerRole: 8, maxParallelLimit: 10, maxFixRounds: 10,
};

export interface TestRequest {
  target: TestTarget;
  id: string | number;
  keyRevision: number | null;
  commandId?: string;
}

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
      row_number() OVER (PARTITION BY json_extract(payload, '$.target'), json_extract(payload, '$.id') ORDER BY id DESC) AS rank
    FROM outbox WHERE kind = 'settings_test'
  ) WHERE rank <= 2 ORDER BY id DESC`);
  const byTarget = new Map<string, { latest: TestRow; finished: TestRow | null }>();
  for (const row of rows) {
    const request = JSON.parse(row.payload) as TestRequest;
    const key = `${request.target}:${request.id}`;
    const existing = byTarget.get(key);
    const finished = row.sent_at === null ? null : row;
    if (!existing) byTarget.set(key, { latest: row, finished });
    else existing.finished ??= finished;
  }
  return (target: TestTarget, id: number | string) => byTarget.get(`${target}:${id}`);
}

export function testView(row: TestRow | null | undefined): TestView | null {
  if (!row) return null;
  if (row.sent_at === null) return { state: "running", startedAt: row.created_at, finishedAt: null, text: "Testing…" };
  return {
    state: row.state === "sent" ? "passed" : "failed", startedAt: row.created_at, finishedAt: row.sent_at,
    text: row.state === "sent" ? "The check passed."
      : row.last_error === "test_timeout" ? "The check timed out." : "The check failed.",
  };
}
