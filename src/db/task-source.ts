import { json, one, run, type Db } from "./connection.ts";

export interface StoredTaskIssueAccess {
  firstSeenAt: number;
  lastSeenAt: number;
  observations: number;
  reported: boolean;
}

export interface StoredTaskIssue {
  id: number | null;
  updatedAt: number | null;
  state: "open" | "closed" | "unavailable" | null;
  removed?: "gone" | "transferred";
  missing?: StoredTaskIssueAccess;
  bodyDigest: string | null;
}

export function updateProjectTaskCursor(db: Db, projectId: number, cursor: unknown): void {
  run(db, `UPDATE project SET task_cursor = :cursor, task_sync_revision = task_sync_revision + 1 WHERE id = :id`, {
    id: projectId,
    cursor: json(cursor),
  });
}

/** Allocate a project-local sequence before starting a request. */
export function capturePullObservation(db: Db, projectId: number): number {
  return one<{ pull_observation_sequence: number }>(db, `UPDATE project
    SET pull_observation_sequence = pull_observation_sequence + 1 WHERE id = :projectId
    RETURNING pull_observation_sequence`, { projectId })!.pull_observation_sequence;
}

interface PullObservation {
  project_id: number;
  pr_number: number | null;
  head_sha: string | null;
  task_pull_request: string | null;
}

/** Apply inside the caller's transaction. Even an unchanged observation displaces older requests. */
export function applyPullObservation<T>(db: Db, cardId: number, sequence: number, source: "task" | "core",
  apply: () => T): { value: T } | undefined {
  const before = one<PullObservation>(db, `UPDATE card SET pull_observation_sequence = :sequence
    WHERE id = :cardId AND pull_observation_sequence < :sequence
    RETURNING project_id, pr_number, head_sha, task_pull_request`, { cardId, sequence });
  if (!before) return;
  const value = apply();
  if (source === "core") {
    // A poll in flight still has its own payload and can apply it if its capture was newer.
    run(db, `UPDATE project SET task_validator_revision = task_validator_revision + 1,
      task_cursor = json_set(json_remove(task_cursor, '$.validatedPullRequests'), '$.validators', json('{}'))
      WHERE id = :project_id AND EXISTS (SELECT 1 FROM card WHERE id = :cardId
        AND (pr_number IS NOT :pr_number OR head_sha IS NOT :head_sha
          OR task_pull_request IS NOT :task_pull_request))`, { ...before, cardId });
  }
  return { value };
}

/** An observation made outside the polling lane supersedes any poll that is already in flight. */
export function invalidateProjectTaskPoll(db: Db, projectId: number): void {
  run(db, "UPDATE project SET task_sync_revision = task_sync_revision + 1 WHERE id = :id", { id: projectId });
}

export function updateCardTaskIssue(db: Db, cardId: number, issue: StoredTaskIssue): void {
  run(db, "UPDATE card SET task_issue = :issue WHERE id = :id", { id: cardId, issue: json(issue) });
}

export function updateCardTaskPullRequest(db: Db, cardId: number, observation: string | null): void {
  run(db, "UPDATE card SET task_pull_request = :observation WHERE id = :id", { id: cardId, observation });
}
