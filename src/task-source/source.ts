export interface TaskCursor {
  /** Latest issue update seen, in UTC milliseconds. The source may replay recent observations. */
  since: number | null;
  /** Provider-owned conditional request metadata. Commit only with the observations. */
  validators: Readonly<Record<string, string>>;
}

export type TaskState = "open" | "closed";

export interface TaskIssue {
  id: number;
  number: number;
  updatedAt: number;
  state: TaskState;
  title: string;
  url: string;
  body?: string | null;
  labels?: readonly string[];
}

export interface TaskPullRequest {
  number: number;
  state: "open" | "closed" | "merged";
  headSha: string;
}

export interface TaskSourceBatch {
  cursor: TaskCursor;
  issues: readonly TaskIssue[];
  unavailable: readonly number[];
  pullRequests: readonly TaskPullRequest[];
}

export interface TaskTargets {
  issues: readonly number[];
  pullRequests: readonly number[];
}

export interface TaskSource {
  readChanges(repo: string, cursor: TaskCursor | null, targets: TaskTargets): Promise<TaskSourceBatch>;
  postComment(repo: string, issue: number, body: string): Promise<void>;
  setLabel(repo: string, issue: number, label: string, present: boolean): Promise<void>;
  setState(repo: string, issue: number, state: TaskState): Promise<void>;
}
