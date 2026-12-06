import { json, run, type Db } from "./connection.ts";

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
