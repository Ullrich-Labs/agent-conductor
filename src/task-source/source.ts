export interface TaskCursor {
  /** Latest issue update seen, in UTC milliseconds. The source may replay recent observations. */
  since: number | null;
  /** Provider-owned conditional request metadata. Commit only with the observations. */
  validators: Readonly<Record<string, string>>;
  /** The PR payload paired with each cached PR validator, keyed by the same URL. */
  validatedPullRequests?: Readonly<Record<string, TaskPullRequest>>;
  /** Attached pull requests that returned missing on the last committed poll. */
  missingPullRequests?: readonly number[];
  pullRequestMissesAt?: number;
  issuePage?: {
    first: string; anchor: string; forward?: string; boundary: { createdAt: number; numbers: number[] };
    latest: number | null; malformed: boolean; startedAt: number;
  };
  nextIssue?: number;
  /** Retry times for failed ancestry comparisons of this repository. */
  compareRetryAt?: Readonly<Record<string, number>>;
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
  mergedAt?: number;
}

export interface PullRequestApproval {
  repo: string;
  pull: number;
  commit: string;
  marker: string;
}

export type ApprovalPublication = { state: "sent" }
  | { state: "skipped"; pull?: TaskPullRequest; reason?: "reviewer_is_author" };

export interface PullRequestReviewer {
  /** Check the live head and reporter identity before submitting an approval pinned to commit. */
  postApproval(approval: PullRequestApproval, canSubmit: () => boolean, signal?: AbortSignal): Promise<ApprovalPublication>;
  findApproval(approval: PullRequestApproval, signal?: AbortSignal): Promise<number | null>;
}

export interface TaskIssueUnavailable {
  number: number;
  reason: "not_found" | "forbidden" | "gone" | "transferred";
}

/** An open pull request whose commits include `commit`: the replacement for a card's closed pull request. */
export interface TaskPullRequestForCommit extends TaskPullRequest {
  commit: string;
}

export interface ReportedPullRequest {
  number: number;
  commit: string;
  base?: string;
}
export interface ObservedReportedPullRequest extends ReportedPullRequest {
  pull: TaskPullRequest | null;
  containsCommit: boolean;
  descendsFromBase?: boolean;
  ancestryPending?: boolean;
}
export interface TaskSourceBatch {
  cursor: TaskCursor;
  issues: readonly TaskIssue[];
  unavailable: readonly TaskIssueUnavailable[];
  pullRequests: readonly TaskPullRequest[];
  missingPullRequests?: readonly number[];
  /** For `TaskTargets.headCommits`: the open pull request found for each commit, if any. */
  replacements?: readonly TaskPullRequestForCommit[];
  reportedPullRequests?: readonly ObservedReportedPullRequest[];
}

export interface TaskTargets {
  issues: readonly number[];
  pullRequests: readonly number[];
  reportedPullRequests?: readonly ReportedPullRequest[];
  /** Head commits of cards that have a head but no pull request (after "continue with a new pull request"). */
  headCommits?: readonly string[];
}

/** A summary can confirm the head before its closed or merged status is known. */
export type TaskPullHead = TaskPullRequest | { number: number; headSha: string; state: null };

/** Capture before requesting a PR or a page of PRs, then publish each head as soon as it is parsed. */
export type CaptureTaskPull = (number?: number) => (pull: TaskPullHead) => void;

export interface TaskSource {
  /** True when a source can attempt to read, even if no work is returned by a poll. */
  isConfigured?(): boolean;
  readonly separatePolls?: true;
  readChanges(repo: string, cursor: TaskCursor | null, targets: TaskTargets, signal?: AbortSignal,
    remainingMs?: () => number, poll?: TaskPoll, capturePull?: CaptureTaskPull): Promise<TaskSourceBatch>;
  /** A marker identifies one outbox action. Use the same marker for lookup and every delivery attempt. */
  findComment(repo: string, issue: number, marker: string, signal?: AbortSignal): Promise<number | null>;
  postComment(repo: string, issue: number, body: string, marker: string, signal?: AbortSignal): Promise<void>;
  /** Call beforePost immediately before the first request that can write to GitHub. */
  postReviewSummary?(repo: string, issue: number, body: string, marker: string, beforePost: () => void, signal?: AbortSignal): Promise<void>;
  setLabel(repo: string, issue: number, label: string, present: boolean, signal?: AbortSignal): Promise<void>;
  setState(repo: string, issue: number, state: TaskState, signal?: AbortSignal): Promise<void>;
}

export interface TaskPoll {
  lane: "pulls" | "issues";
  intervalMs: number;
}
