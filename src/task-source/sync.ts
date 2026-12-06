import { createHash } from "node:crypto";
import {
  CARD_RISKS, CARD_SIZES, findCardByPullRequest, findCardBySource, getCard, getProject, getRun, insertCard,
  listDependencies, listProjectCards, recordEvent, transaction, updateCardDetails, type CardRow, type Db,
} from "../db/index.ts";
import { updateCardTaskIssue, updateCardTaskPullRequest, updateProjectTaskCursor, type StoredTaskIssue } from "../db/task-source.ts";
import type { TaskCursor, TaskIssue, TaskIssueUnavailable, TaskPullRequest, TaskSource, TaskState } from "./source.ts";

const MISSING_OBSERVATIONS = 3;
const MISSING_MINIMUM_MS = 5 * 60_000;

type IssueFactState = TaskState | "unavailable";
type AccessFailure = Extract<TaskIssueUnavailable["reason"], "not_found" | "forbidden">;

export type TaskFact =
  | { kind: "TaskChanged"; cardId: number; closed: boolean; dependencies: number[];
      sourceState: IssueFactState; bodyChanged: boolean }
  | { kind: "TaskIssueAccessChanged"; cardId: number; status: "needs_owner"; reason: AccessFailure;
      observations: number; firstSeenAt: number }
  | { kind: "TaskIssueAccessChanged"; cardId: number; status: "restored" | "removed" }
  | ({ kind: "PullRequestObserved"; cardId: number; containsSha?: string; fixBaseSha?: string; fixAncestryPending?: true } & TaskPullRequest)
  | { kind: "PullRequestObserved"; cardId: number; number: number; state: "missing"; headSha: null };

export interface RecordedTaskFact {
  eventId: number;
  fact: TaskFact;
}

export interface TaskSyncOptions {
  at: number;
  /** Start discovery without a watermark when doing a full reconciliation. */
  full?: boolean;
  /** Check write ownership inside the transaction, after the provider read. */
  beforeWrite?: () => void;
  /** The engine can apply each fact with its audit row in the same transaction. */
  applyFact?: (fact: TaskFact, eventId: number) => undefined;
}

export class StaleTaskSyncError extends Error {
  constructor() {
    super("The project changed during task sync");
    this.name = "StaleTaskSyncError";
  }
}

/** Fetches outside SQLite. Compare backoff survives a rollback of the observations and their cursor. */
export async function syncProjectTasks(
  db: Db,
  projectId: number,
  source: Pick<TaskSource, "readChanges">,
  { at, full, beforeWrite, applyFact }: TaskSyncOptions,
): Promise<RecordedTaskFact[]> {
  const project = getProject(db, projectId);
  if (project === undefined) throw new Error("Task sync project does not exist");
  if (!project.enabled) return [];

  const cards = listProjectCards(db, projectId);
  const pending = cards.flatMap((card) => {
    if ((card.stage !== "working" && card.stage !== "fix") || card.publication_run_id === null) return [];
    const run = getRun(db, card.publication_run_id);
    const result = JSON.parse(run?.result ?? "null") as { pr_number?: number; head_sha?: string } | null;
    const number = card.stage === "fix" ? card.pr_number : result?.pr_number;
    return typeof number === "number" && Number.isSafeInteger(number) && number > 0 && typeof result?.head_sha === "string"
      ? [{ cardId: card.id, runId: card.publication_run_id, stage: card.stage, number, commit: result.head_sha,
          base: card.stage === "fix" ? run?.base_sha ?? undefined : undefined }] : [];
  });
  const storedCursor = project.task_cursor === null ? null : JSON.parse(project.task_cursor) as TaskCursor;
  const cursor = full ? { since: null, validators: {}, compareRetryAt: storedCursor?.compareRetryAt } : storedCursor;
  const batch = await source.readChanges(project.repo, cursor, {
    issues: cards.flatMap((card) => {
      const number = Number(card.source_key);
      const observation = storedIssue(card);
      return String(number) === card.source_key && Number.isSafeInteger(number) && number > 0 &&
        (observation?.removed === undefined && observation?.state !== "closed") ? [number] : [];
    }),
    pullRequests: cards.flatMap((card) => card.pr_number === null || card.stage === "done" ? [] : [card.pr_number]),
    reportedPullRequests: pending.map(({ number, commit, base }) => ({ number, commit, ...(base && { base }) })),
    headCommits: cards.flatMap((card) => awaitsPullRequest(card) ? [card.head_sha!] : []),
  });

  let expectedRevision = project.task_sync_revision;
  const verifyRevision = () => {
    beforeWrite?.();
    const current = getProject(db, projectId);
    if (!current?.enabled || current.repo !== project.repo || current.task_sync_revision !== expectedRevision) {
      throw new StaleTaskSyncError();
    }
  };
  if (Object.entries(batch.cursor.compareRetryAt ?? {}).some(([key, retryAt]) => retryAt > (storedCursor?.compareRetryAt?.[key] ?? 0))) {
    expectedRevision = transaction(db, () => {
      verifyRevision();
      updateProjectTaskCursor(db, projectId, { since: null, validators: {}, ...storedCursor,
        compareRetryAt: { ...storedCursor?.compareRetryAt, ...batch.cursor.compareRetryAt } });
      return getProject(db, projectId)!.task_sync_revision;
    });
  }

  return transaction(db, () => {
    verifyRevision();

    const facts: RecordedTaskFact[] = [];
    const report = (fact: TaskFact) => {
      const eventId = recordEvent(db, { at, kind: fact.kind, card_id: fact.cardId, actor: "github", data: fact });
      if (applyFact?.(fact, eventId) !== undefined) throw new TypeError("Task facts must be applied synchronously");
      facts.push({ fact, eventId });
    };

    let issueWritten = false;
    for (const issue of batch.issues) {
      if (syncIssue(db, projectId, issue, at, report)) issueWritten = true;
    }
    const seen = new Set(batch.issues.map((issue) => issue.number));
    for (const access of batch.unavailable) {
      if (seen.has(access.number)) continue;
      const card = findCardBySource(db, projectId, String(access.number));
      if (card !== undefined && syncIssueAccess(db, card, access.reason, at, report)) issueWritten = true;
    }
    const observeMissing = (card: CardRow, number: number) => {
      const observation = JSON.stringify([number, "missing", null]);
      if (card.task_pull_request === observation) return;
      if (applyFact === undefined) updateCardTaskPullRequest(db, card.id, observation);
      report({ kind: "PullRequestObserved", cardId: card.id, number, state: "missing", headSha: null });
    };
    const observePull = (card: CardRow, pull: TaskPullRequest) => {
      const observation = JSON.stringify([pull.number, pull.state, pull.headSha]);
      if (card.task_pull_request === observation && (applyFact === undefined || card.head_sha === pull.headSha)) return;
      if (applyFact === undefined) updateCardTaskPullRequest(db, card.id, observation);
      report({ kind: "PullRequestObserved", cardId: card.id, ...pull });
    };
    for (const pull of batch.pullRequests) {
      const card = findCardByPullRequest(db, projectId, pull.number);
      if (card === undefined || card.stage === "done") continue;
      // Apply the enriched observation first, including when the pull request is already merged.
      const waiting = pending.find((target) => target.cardId === card.id && target.runId === card.publication_run_id);
      if (waiting && batch.reportedPullRequests?.some(({ number, commit, pull: observed }) =>
        number === pull.number && commit === waiting.commit && observed?.headSha === pull.headSha && observed.state === pull.state)) continue;
      observePull(card, pull);
    }
    for (const number of batch.missingPullRequests ?? []) {
      const card = findCardByPullRequest(db, projectId, number);
      if (card !== undefined && card.stage !== "done" && card.stage !== "dropped") observeMissing(card, number);
    }
    for (const target of pending) {
      const card = getCard(db, target.cardId);
      if (card?.publication_run_id !== target.runId || card.stage !== target.stage) continue;
      const observed = batch.reportedPullRequests?.find(({ number, commit }) => number === target.number && commit === target.commit);
      if (observed === undefined) continue;
      if (observed.pull === null) {
        if (target.stage === "working") observeMissing(card, target.number);
        continue;
      }
      const { pull } = observed;
      if (pull.number !== target.number) continue;
      const observation = JSON.stringify([pull.number, pull.state, pull.headSha]);
      if (card.task_pull_request !== observation || observed.containsCommit || pull.headSha === target.commit ||
        (target.stage === "fix" && pull.state === "merged")) {
        if (applyFact === undefined) updateCardTaskPullRequest(db, card.id, observation);
        report({ kind: "PullRequestObserved", cardId: card.id, ...pull,
          ...(observed.containsCommit ? { containsSha: target.commit } : {}),
          ...(target.stage === "fix" && observed.ancestryPending && { fixAncestryPending: true as const }),
          ...(observed.descendsFromBase && observed.base === target.base && target.base && { fixBaseSha: target.base }) });
      }
    }
    // A replacement pull request attaches to the card whose head it contains; the engine stores its number.
    for (const { commit, ...pull } of batch.replacements ?? []) {
      for (const card of listProjectCards(db, projectId)) {
        if (awaitsPullRequest(card) && card.head_sha === commit) observePull(card, pull);
      }
    }

    if (issueWritten || facts.length > 0 || project.task_cursor !== JSON.stringify(batch.cursor)) {
      updateProjectTaskCursor(db, projectId, batch.cursor);
    }
    return facts;
  });
}

/** A card with a head commit but no pull request, past `up_next` and not ended: its pull request was replaced. */
function awaitsPullRequest(card: CardRow): boolean {
  return (card.stage !== "working" || card.publication_run_id === null) && card.pr_number === null && card.head_sha !== null && !["up_next", "done", "dropped"].includes(card.stage);
}

function storedIssue(card: CardRow): StoredTaskIssue | null {
  return card.task_issue === null ? null : JSON.parse(card.task_issue) as StoredTaskIssue;
}

function syncIssue(
  db: Db, projectId: number, issue: TaskIssue, at: number, report: (fact: TaskFact) => void,
): boolean {
  const sourceKey = String(issue.number);
  const card = findCardBySource(db, projectId, sourceKey);
  const before = card === undefined ? null : storedIssue(card);
  if (card !== undefined && before?.id === issue.id && before.updatedAt !== null && before.updatedAt > issue.updatedAt) {
    // Even a stale snapshot confirms access. Keep the newer metadata and clear only the access failure.
    const { missing, ...known } = before;
    if (missing === undefined) return false;
    updateCardTaskIssue(db, card.id, known);
    if (missing.reported) report({ kind: "TaskIssueAccessChanged", cardId: card.id, status: "restored" });
    return true;
  }

  const bodyDigest = issue.body === undefined ? before?.bodyDigest ?? null
    : issue.body === null ? null : createHash("sha256").update(issue.body).digest("hex");
  const labels = issue.labels?.map((label) => label.trim().toLowerCase());
  const details = {
    title: issue.title,
    url: issue.url,
    size: labels === undefined ? card?.size ?? null : labelValue(labels, "size", CARD_SIZES),
    risk: labels === undefined ? card?.risk ?? null : labelValue(labels, "risk", CARD_RISKS),
  };

  const changedDetails = card === undefined || card.title !== details.title || card.url !== details.url ||
    card.size !== details.size || card.risk !== details.risk;
  const cardId = card?.id ?? insertCard(db, { project_id: projectId, source_key: sourceKey, ...details }, at, "github");
  if (changedDetails && card !== undefined) updateCardDetails(db, cardId, details);
  const bodyChanged = bodyDigest !== (before?.bodyDigest ?? null);
  const changedIssue = before?.id !== issue.id || before.state !== issue.state || bodyChanged;
  const changedRevision = changedIssue || before.updatedAt !== issue.updatedAt || before.missing !== undefined;
  if (changedRevision) {
    updateCardTaskIssue(db, cardId, { id: issue.id, updatedAt: issue.updatedAt, state: issue.state, bodyDigest });
  }
  if (before?.missing?.reported) report({ kind: "TaskIssueAccessChanged", cardId, status: "restored" });
  if (changedDetails || changedIssue) report(issueFact(db, cardId, issue.state, bodyChanged));
  return changedDetails || changedRevision;
}

function syncIssueAccess(
  db: Db, card: CardRow, reason: TaskIssueUnavailable["reason"], at: number, report: (fact: TaskFact) => void,
): boolean {
  const before = storedIssue(card);
  if (before?.removed !== undefined) return false;
  const observation = before ?? { id: null, updatedAt: null, state: null, bodyDigest: null };

  if (reason === "gone" || reason === "transferred") {
    const { missing, ...previous } = observation;
    updateCardTaskIssue(db, card.id, { ...previous, state: "unavailable", removed: reason });
    if (missing?.reported) report({ kind: "TaskIssueAccessChanged", cardId: card.id, status: "removed" });
    if (previous.state !== "unavailable") report(issueFact(db, card.id, "unavailable", false));
    return true;
  }

  const pending = observation.missing;
  if (pending !== undefined && (pending.reported || at <= pending.lastSeenAt)) return false;
  const firstSeenAt = pending?.firstSeenAt ?? at;
  const observations = (pending?.observations ?? 0) + 1;
  const reported = observations >= MISSING_OBSERVATIONS && at - firstSeenAt >= MISSING_MINIMUM_MS;
  updateCardTaskIssue(db, card.id, {
    ...observation, missing: { firstSeenAt, lastSeenAt: at, observations, reported },
  });
  if (reported) {
    report({ kind: "TaskIssueAccessChanged", cardId: card.id, status: "needs_owner", reason, observations, firstSeenAt });
  }
  return true;
}

function issueFact(db: Db, cardId: number, sourceState: IssueFactState, bodyChanged: boolean): TaskFact {
  return { kind: "TaskChanged", cardId, closed: sourceState !== "open", sourceState, bodyChanged,
    dependencies: listDependencies(db, cardId).map((dependency) => dependency.depends_on_card_id) };
}

function labelValue<T extends string>(labels: readonly string[], prefix: string, allowed: readonly T[]): T | null {
  const values = allowed.filter((value) => labels.includes(`${prefix}:${value}`));
  return values.length === 1 ? values[0]! : null;
}
