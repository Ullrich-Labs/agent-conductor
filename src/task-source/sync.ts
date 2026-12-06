import { createHash } from "node:crypto";
import {
  CARD_RISKS, CARD_SIZES, findCardByPullRequest, findCardBySource, getProject, insertCard,
  listDependencies, listProjectCards, recordEvent, transaction, updateCardDetails, type CardRow, type Db,
} from "../db/index.ts";
import { updateCardTaskIssue, updateCardTaskPullRequest, updateProjectTaskCursor, type StoredTaskIssue } from "../db/task-source.ts";
import type { TaskCursor, TaskIssue, TaskPullRequest, TaskSource } from "./source.ts";

export type TaskFact =
  | { kind: "TaskChanged"; cardId: number; closed: boolean; dependencies: number[];
      sourceState: StoredTaskIssue["state"]; bodyChanged: boolean }
  | ({ kind: "PullRequestObserved"; cardId: number } & TaskPullRequest);

export interface RecordedTaskFact {
  eventId: number;
  fact: TaskFact;
}

export interface TaskSyncOptions {
  at: number;
  /** Start discovery without a watermark when doing a full reconciliation. */
  full?: boolean;
  /** The engine can apply each fact with its audit row in the same transaction. */
  applyFact?: (fact: TaskFact, eventId: number) => undefined;
}

export class StaleTaskSyncError extends Error {
  constructor() {
    super("The project changed during task sync");
    this.name = "StaleTaskSyncError";
  }
}

/** Fetches outside SQLite, then writes observations, facts and cursor in one synchronous transaction. */
export async function syncProjectTasks(
  db: Db,
  projectId: number,
  source: TaskSource,
  { at, full, applyFact }: TaskSyncOptions,
): Promise<RecordedTaskFact[]> {
  const project = getProject(db, projectId);
  if (project === undefined) throw new Error("Task sync project does not exist");
  if (!project.enabled) return [];

  const cards = listProjectCards(db, projectId);
  const cursor = full || project.task_cursor === null ? null : JSON.parse(project.task_cursor) as TaskCursor;
  const batch = await source.readChanges(project.repo, cursor, {
    issues: cards.flatMap((card) => {
      const number = Number(card.source_key);
      const state = storedIssue(card)?.state;
      return String(number) === card.source_key && Number.isSafeInteger(number) && number > 0 &&
        (state === undefined || state === "open") ? [number] : [];
    }),
    pullRequests: cards.flatMap((card) => card.pr_number === null || card.stage === "done" ? [] : [card.pr_number]),
  });

  return transaction(db, () => {
    const current = getProject(db, projectId);
    if (!current?.enabled || current.repo !== project.repo || current.task_sync_revision !== project.task_sync_revision) {
      throw new StaleTaskSyncError();
    }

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
    for (const number of batch.unavailable) {
      if (seen.has(number)) continue;
      const card = findCardBySource(db, projectId, String(number));
      if (card === undefined) continue;
      const before = storedIssue(card);
      if (before?.state === "unavailable") continue;
      updateCardTaskIssue(db, card.id, {
        id: before?.id ?? null, updatedAt: before?.updatedAt ?? null, bodyDigest: before?.bodyDigest ?? null,
        state: "unavailable",
      });
      report(issueFact(db, card.id, "unavailable", false));
    }
    for (const pull of batch.pullRequests) {
      const card = findCardByPullRequest(db, projectId, pull.number);
      if (card === undefined || card.stage === "done") continue;
      const observation = JSON.stringify([pull.number, pull.state, pull.headSha]);
      if (card.task_pull_request === observation) continue;
      updateCardTaskPullRequest(db, card.id, observation);
      report({ kind: "PullRequestObserved", cardId: card.id, ...pull });
    }

    if (issueWritten || facts.length > 0 || project.task_cursor !== JSON.stringify(batch.cursor)) {
      updateProjectTaskCursor(db, projectId, batch.cursor);
    }
    return facts;
  });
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
  if (before?.id === issue.id && before.updatedAt !== null && before.updatedAt > issue.updatedAt) return false;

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
  const changedRevision = changedIssue || before.updatedAt !== issue.updatedAt;
  if (changedRevision) {
    updateCardTaskIssue(db, cardId, { id: issue.id, updatedAt: issue.updatedAt, state: issue.state, bodyDigest });
  }
  if (changedDetails || changedIssue) report(issueFact(db, cardId, issue.state, bodyChanged));
  return changedDetails || changedRevision;
}

function issueFact(db: Db, cardId: number, sourceState: StoredTaskIssue["state"], bodyChanged: boolean): TaskFact {
  return { kind: "TaskChanged", cardId, closed: sourceState !== "open", sourceState, bodyChanged,
    dependencies: listDependencies(db, cardId).map((dependency) => dependency.depends_on_card_id) };
}

function labelValue<T extends string>(labels: readonly string[], prefix: string, allowed: readonly T[]): T | null {
  const values = allowed.filter((value) => labels.includes(`${prefix}:${value}`));
  return values.length === 1 ? values[0]! : null;
}
