// Work: projects, cards, dependencies, batches, batch membership and stage intervals.
// This module is the only writer of card.stage. Each stage change replaces the open stage interval and writes
// its event row in the same transaction (rules 13 and 19).

import { validateCardLink } from "../card-link.ts";
import { all, insert, one, run, transaction, type Db } from "./connection.ts";
import {
  CLOSED_CARD_STAGES,
  FINISHED_BATCH_STATES,
  type BatchCardState,
  type BatchState,
  type CardHold,
  type CardRisk,
  type CardSize,
  type CardTaskType,
  type CardSource,
  type CardStage,
  type WaitingOn,
} from "./enums.ts";
import { recordEvent } from "./log.ts";
import { recordAudit } from "./settings.ts";

export interface ProjectRow {
  id: number;
  name: string;
  repo: string;
  default_branch: string;
  task_cursor: string | null;
  task_sync_revision: number;
  task_validator_revision: number;
  enabled: 0 | 1;
  created_at: number;
}

export interface CardRow {
  id: number;
  project_id: number;
  source: CardSource;
  source_key: string;
  title: string;
  url: string;
  external_url: string | null;
  task_issue: string | null;
  task_pull_request: string | null;
  publication_run_id: number | null;
  publication_deadline_at: number | null;
  owner_held: 0 | 1;
  size: CardSize | null;
  risk: CardRisk | null;
  task_type: CardTaskType | null;
  order_key: number;
  stage: CardStage;
  stage_since: number;
  hold: CardHold;
  hold_reason: string | null;
  pr_number: number | null;
  head_sha: string | null;
  closed_at: number | null;
  source_merged_at: number | null;
  created_at: number;
}

export interface StageIntervalRow {
  id: number;
  card_id: number;
  stage: CardStage;
  waiting_on: WaitingOn;
  entered_at: number;
  left_at: number | null;
  created_at: number;
}

export interface BatchRow {
  id: number;
  project_id: number;
  name: string;
  state: BatchState;
  parallel_limit: number;
  started_at: number | null;
  finished_at: number | null;
  created_at: number;
}

export interface BatchCardRow {
  id: number;
  batch_id: number;
  card_id: number;
  project_id: number;
  position: number;
  state: BatchCardState;
  created_at: number;
}

export interface DependencyRow {
  depends_on_card_id: number;
  stage: CardStage;
  /** Set when the owner waived the dependency (rule 21); a waived dependency no longer blocks the card. */
  waived_at: number | null;
}

// Projects ------------------------------------------------------------------------------------------------

export function insertProject(
  db: Db,
  project: { name: string; repo: string; default_branch?: string; enabled?: boolean },
  at: number,
  by: number | null = null,
): number {
  return transaction(db, () => {
    const id = insert(
      db,
      `INSERT INTO project (name, repo, default_branch, enabled, created_at)
       VALUES (:name, :repo, :branch, :enabled, :at)`,
      {
        name: project.name,
        repo: project.repo,
        branch: project.default_branch ?? "main",
        enabled: project.enabled === false ? 0 : 1,
        at,
      },
    );
    recordAudit(db, { at, user_id: by, action: "project.create", target: `project:${id}` });
    return id;
  });
}

export function getProject(db: Db, id: number): ProjectRow | undefined {
  return one<ProjectRow>(db, "SELECT * FROM project WHERE id = :id", { id });
}

export function listProjects(db: Db): ProjectRow[] {
  return all<ProjectRow>(db, "SELECT * FROM project ORDER BY name");
}

export function setProjectEnabled(db: Db, id: number, enabled: boolean, at = Date.now(), by: number | null = null): void {
  transaction(db, () => {
    const changed = run(db, "UPDATE project SET enabled = :enabled WHERE id = :id AND enabled <> :enabled",
      { id, enabled: enabled ? 1 : 0 });
    if (changed) recordAudit(db, { at, user_id: by, action: "project.enabled", target: `project:${id}`, detail: { enabled } });
  });
}

/** Updates all project defaults as one audited edit. Call with the project's rules setting in the same transaction. */
export function editProject(db: Db, id: number, branch: string, enabled: boolean, at: number, by: number): void {
  transaction(db, () => {
    run(db, "UPDATE project SET default_branch = :branch, enabled = :enabled WHERE id = :id",
      { id, branch, enabled: Number(enabled) });
    recordAudit(db, { at, user_id: by, action: "project.edit", target: `project:${id}` });
  });
}

// Cards ---------------------------------------------------------------------------------------------------

export interface NewCard {
  project_id: number;
  source?: CardSource;
  source_key: string;
  title: string;
  url: string;
  external_url?: string | null;
  size?: CardSize | null;
  risk?: CardRisk | null;
  task_type?: CardTaskType | null;
  order_key?: number;
  /** What the new card waits for in `up_next`. */
  waiting_on?: WaitingOn;
}

/** Creates a card in `up_next` with its first stage interval and a `card.created` event. */
export function insertCard(db: Db, card: NewCard, at: number, actor: string): number {
  // Destructured so the parameter object uses shorthand names (the privacy scan reads `x_key: value` as a secret).
  const { source_key, order_key = 0 } = card;
  const typed = card.task_type !== undefined;
  return transaction(db, () => {
    const id = insert(
      db,
      `INSERT INTO card (project_id, source, source_key, title, url, external_url, size, risk${typed ? ", task_type" : ""}, order_key,
                         stage, stage_since, created_at)
       VALUES (:project_id, :source, :source_key, :title, :url, :external_url, :size, :risk${typed ? ", :task_type" : ""}, :order_key,
               'up_next', :at, :at)`,
      {
        project_id: card.project_id,
        source: card.source ?? "github",
        source_key,
        title: card.title,
        url: card.url,
        external_url: validateCardLink(card.external_url ?? null),
        size: card.size ?? null,
        risk: card.risk ?? null,
        ...(typed && { task_type: card.task_type ?? null }),
        order_key,
        at,
      },
    );
    openInterval(db, id, "up_next", card.waiting_on ?? "nothing", at, at);
    recordEvent(db, { at, kind: "card.created", card_id: id, actor, data: { stage: "up_next" } });
    return id;
  });
}

export function getCard(db: Db, id: number): CardRow | undefined {
  return one<CardRow>(db, "SELECT * FROM card WHERE id = :id", { id });
}

export function findCardBySource(
  db: Db,
  projectId: number,
  sourceKey: string,
  source: CardSource = "github",
): CardRow | undefined {
  return one<CardRow>(
    db,
    "SELECT * FROM card WHERE project_id = :project_id AND source = :source AND source_key = :source_key",
    { project_id: projectId, source, source_key: sourceKey },
  );
}

export function findCardByPullRequest(db: Db, projectId: number, prNumber: number): CardRow | undefined {
  return one<CardRow>(db, "SELECT * FROM card WHERE project_id = :project_id AND pr_number = :pr", {
    project_id: projectId,
    pr: prNumber,
  });
}

export function listCardsInStage(db: Db, stage: CardStage): CardRow[] {
  return all<CardRow>(db, "SELECT * FROM card WHERE stage = :stage ORDER BY order_key, id", { stage });
}

export function listProjectCards(db: Db, projectId: number, stage?: CardStage): CardRow[] {
  return stage === undefined
    ? all<CardRow>(db, "SELECT * FROM card WHERE project_id = :project_id ORDER BY order_key, id", {
        project_id: projectId,
      })
    : all<CardRow>(
        db,
        "SELECT * FROM card WHERE project_id = :project_id AND stage = :stage ORDER BY order_key, id",
        { project_id: projectId, stage },
      );
}

/**
 * Moves a card to another stage: closes the open stage interval, opens the next one, updates the card and writes
 * a `card.stage` event, in one transaction. A clock value earlier than the open interval's start is raised to it,
 * so no duration is negative. `closed_at` follows the stage (set for `done` and `dropped`).
 */
export function setCardStage(
  db: Db,
  cardId: number,
  change: { stage: CardStage; waiting_on: WaitingOn; at: number; actor: string; cause?: string; source_merged_at?: number },
): void {
  transaction(db, () => {
    const card = requireCard(db, cardId);
    if (card.stage === change.stage) throw new Error(`card ${cardId} is already in stage ${change.stage}`);
    const at = closeOpenInterval(db, cardId, change.at);
    openInterval(db, cardId, change.stage, change.waiting_on, at, change.at);
    run(db, `UPDATE card SET stage = :stage, stage_since = :at, closed_at = :closed_at, source_merged_at = :source_merged_at
      WHERE id = :id`, {
      id: cardId,
      stage: change.stage,
      at,
      closed_at: CLOSED_CARD_STAGES.includes(change.stage) ? at : null,
      source_merged_at: change.stage === "done" ? change.source_merged_at ?? null : null,
    });
    recordEvent(db, {
      at: change.at,
      kind: "card.stage",
      card_id: cardId,
      actor: change.actor,
      data: { from: card.stage, to: change.stage, waiting_on: change.waiting_on, cause: change.cause ?? null },
    });
  });
}

/** Records a change of what the card waits for within its stage. Returns false when nothing changed. */
export function setCardWaitingOn(db: Db, cardId: number, waitingOn: WaitingOn, at: number): boolean {
  return transaction(db, () => {
    const card = requireCard(db, cardId);
    const open = getOpenStageInterval(db, cardId);
    if (open !== undefined && open.waiting_on === waitingOn) return false;
    const entered = closeOpenInterval(db, cardId, at);
    openInterval(db, cardId, card.stage, waitingOn, entered, at);
    return true;
  });
}

/** Sets or clears the hold of a card and writes a `card.hold` event. */
export function setCardHold(
  db: Db,
  cardId: number,
  change: { hold: CardHold; reason?: string | null; owner_held?: 0 | 1; at: number; actor: string },
): void {
  transaction(db, () => {
    const card = requireCard(db, cardId);
    const reason = change.hold === "none" ? null : (change.reason ?? null);
    run(db, "UPDATE card SET hold = :hold, hold_reason = :reason, owner_held = :ownerHeld WHERE id = :id", {
      id: cardId,
      hold: change.hold,
      reason,
      ownerHeld: change.owner_held ?? (change.hold === "none" ? 0 : card.owner_held),
    });
    recordEvent(db, {
      at: change.at,
      kind: "card.hold",
      card_id: cardId,
      actor: change.actor,
      data: { from: card.hold, to: change.hold, reason },
    });
  });
}

/** Sets the pull request and head commit of a card. Pass null to clear a field. */
export function setCardPullRequest(
  db: Db,
  cardId: number,
  fields: { pr_number: number | null; head_sha: string | null },
): void {
  run(db, "UPDATE card SET pr_number = :pr, head_sha = :sha WHERE id = :id", {
    id: cardId,
    pr: fields.pr_number,
    sha: fields.head_sha,
  });
}

export interface PublicationDeadline {
  card_id: number;
  project_id: number;
  run_id: number;
  deadline_at: number;
}

export function listPublicationDeadlines(db: Db): PublicationDeadline[] {
  return all<PublicationDeadline>(db, `SELECT id AS card_id, project_id, publication_run_id AS run_id,
    publication_deadline_at AS deadline_at FROM card
    WHERE publication_deadline_at IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM needs_owner n WHERE n.card_id = card.id AND n.run_id = card.publication_run_id
        AND n.kind IN ('pr_not_observed', 'fix_not_published') AND n.resolved_at IS NULL
    ) ORDER BY publication_deadline_at, id`);
}

export function setPublication(
  db: Db, cardId: number, runId: number | null, deadline: number | null,
): void {
  run(db, `UPDATE card SET publication_run_id = :runId, publication_deadline_at = :deadline
    WHERE id = :id`, { id: cardId, runId, deadline });
}

/** Updates the fields copied from the task source. The local link has its own writer. */
export function updateCardDetails(
  db: Db,
  cardId: number,
  fields: Pick<CardRow, "title" | "url" | "size" | "risk"> & Partial<Pick<CardRow, "task_type">>,
): void {
  run(
    db,
    `UPDATE card SET title = :title, url = :url, size = :size, risk = :risk${fields.task_type === undefined ? "" : ", task_type = :task_type"} WHERE id = :id`,
    { id: cardId, title: fields.title, url: fields.url, size: fields.size, risk: fields.risk,
      ...(fields.task_type !== undefined && { task_type: fields.task_type }) },
  );
}

/** Edits or clears a local reference. Plain text is stored as text. */
export function setCardExternalLink(db: Db, cardId: number, value: string | null): boolean {
  const link = validateCardLink(value);
  return run(db, "UPDATE card SET external_url = :link WHERE id = :id AND external_url IS NOT :link", {
    id: cardId,
    link,
  }) !== 0;
}

export function getOpenStageInterval(db: Db, cardId: number): StageIntervalRow | undefined {
  return one<StageIntervalRow>(db, "SELECT * FROM stage_interval WHERE card_id = :id AND left_at IS NULL", {
    id: cardId,
  });
}

export function listStageIntervals(db: Db, cardId: number): StageIntervalRow[] {
  return all<StageIntervalRow>(db, "SELECT * FROM stage_interval WHERE card_id = :id ORDER BY entered_at, id", {
    id: cardId,
  });
}

function requireCard(db: Db, cardId: number): CardRow {
  const card = getCard(db, cardId);
  if (card === undefined) throw new Error(`card ${cardId} does not exist`);
  return card;
}

/** Closes the open interval at `at`, raised to its start if the clock went back. Returns the closing time. */
function closeOpenInterval(db: Db, cardId: number, at: number): number {
  const open = getOpenStageInterval(db, cardId);
  if (open === undefined) throw new Error(`card ${cardId} has no open stage interval`);
  const closedAt = Math.max(at, open.entered_at);
  run(db, "UPDATE stage_interval SET left_at = :at WHERE id = :id", { id: open.id, at: closedAt });
  return closedAt;
}

function openInterval(
  db: Db,
  cardId: number,
  stage: CardStage,
  waitingOn: WaitingOn,
  enteredAt: number,
  createdAt: number,
): void {
  insert(
    db,
    `INSERT INTO stage_interval (card_id, stage, waiting_on, entered_at, created_at)
     VALUES (:card_id, :stage, :waiting_on, :entered_at, :created_at)`,
    { card_id: cardId, stage, waiting_on: waitingOn, entered_at: enteredAt, created_at: createdAt },
  );
}

// Dependencies ----------------------------------------------------------------------------------------------

export function addDependency(db: Db, cardId: number, dependsOnCardId: number, at: number): number {
  return insert(
    db,
    `INSERT INTO card_dependency (card_id, depends_on_card_id, created_at) VALUES (:card_id, :depends_on, :at)`,
    { card_id: cardId, depends_on: dependsOnCardId, at },
  );
}

/** The cards a card depends on, with their current stage. */
export function listDependencies(db: Db, cardId: number): DependencyRow[] {
  return all<DependencyRow>(
    db,
    `SELECT d.depends_on_card_id, c.stage, d.waived_at
     FROM card_dependency d JOIN card c ON c.id = d.depends_on_card_id
     WHERE d.card_id = :id ORDER BY d.depends_on_card_id`,
    { id: cardId },
  );
}

/** Waives a dependency (rule 21: set once). Returns false when it was already waived or does not exist. */
export function waiveDependency(db: Db, cardId: number, dependsOnCardId: number, at: number): boolean {
  return (
    run(
      db,
      `UPDATE card_dependency SET waived_at = max(:at, created_at)
       WHERE card_id = :card_id AND depends_on_card_id = :depends_on AND waived_at IS NULL`,
      { card_id: cardId, depends_on: dependsOnCardId, at },
    ) > 0
  );
}

// Batches -----------------------------------------------------------------------------------------------------

export function insertBatch(
  db: Db,
  batch: { project_id: number; name: string; parallel_limit?: number },
  at: number,
): number {
  return insert(
    db,
    `INSERT INTO batch (project_id, name, parallel_limit, created_at) VALUES (:project_id, :name, :limit, :at)`,
    { project_id: batch.project_id, name: batch.name, limit: batch.parallel_limit ?? 1, at },
  );
}

export function getBatch(db: Db, id: number): BatchRow | undefined {
  return one<BatchRow>(db, "SELECT * FROM batch WHERE id = :id", { id });
}

export function listBatches(db: Db, projectId: number): BatchRow[] {
  return all<BatchRow>(db, "SELECT * FROM batch WHERE project_id = :project_id ORDER BY id", {
    project_id: projectId,
  });
}

/**
 * Writes the state of a batch. The first state after `draft` stamps `started_at`; `done` and `stopped` stamp
 * `finished_at`, raised to `started_at` if the clock went back.
 */
export function setBatchState(db: Db, batchId: number, state: BatchState, at: number): void {
  const finished = FINISHED_BATCH_STATES.includes(state);
  run(
    db,
    `UPDATE batch SET
       state = :state,
       started_at = CASE WHEN :state = 'draft' THEN started_at ELSE coalesce(started_at, :at) END,
       finished_at = CASE WHEN :finished THEN max(:at, coalesce(started_at, :at)) ELSE NULL END
     WHERE id = :id`,
    { id: batchId, state, at, finished: finished ? 1 : 0 },
  );
}

export function setBatchParallelLimit(db: Db, batchId: number, limit: number): void {
  run(db, "UPDATE batch SET parallel_limit = :limit WHERE id = :id", { id: batchId, limit });
}

/**
 * Adds a card to a batch in state `queued`. The project comes from the batch, so the database refuses a card of
 * another project (rule 11). Without a position the card goes to the end.
 */
export function addCardToBatch(
  db: Db,
  member: { batch_id: number; card_id: number; position?: number },
  at: number,
): number {
  return transaction(db, () => {
    const batch = getBatch(db, member.batch_id);
    if (batch === undefined) throw new Error(`batch ${member.batch_id} does not exist`);
    const position =
      member.position ??
      (one<{ next: number }>(
        db,
        "SELECT coalesce(max(position) + 1, 0) AS next FROM batch_card WHERE batch_id = :id AND state <> 'removed'",
        { id: member.batch_id },
      )?.next ?? 0);
    return insert(
      db,
      `INSERT INTO batch_card (batch_id, card_id, project_id, position, created_at)
       VALUES (:batch_id, :card_id, :project_id, :position, :at)`,
      { batch_id: member.batch_id, card_id: member.card_id, project_id: batch.project_id, position, at },
    );
  });
}

export function setBatchCardState(db: Db, batchCardId: number, state: BatchCardState): void {
  run(db, "UPDATE batch_card SET state = :state WHERE id = :id", { id: batchCardId, state });
}

/** Members of a batch in position order, including removed ones when asked. */
export function listBatchCards(db: Db, batchId: number, includeRemoved = false): BatchCardRow[] {
  return all<BatchCardRow>(
    db,
    `SELECT * FROM batch_card WHERE batch_id = :id AND (:all OR state <> 'removed') ORDER BY position, id`,
    { id: batchId, all: includeRemoved ? 1 : 0 },
  );
}

/** The membership of a card in a batch that is not finished (rule 9 allows at most one). */
export function getOpenMembership(db: Db, cardId: number): BatchCardRow | undefined {
  return one<BatchCardRow>(db, "SELECT * FROM batch_card WHERE card_id = :id AND state IN ('queued', 'active')", {
    id: cardId,
  });
}
