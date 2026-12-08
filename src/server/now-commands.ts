import { FINDING_SEVERITIES, findCardByPullRequest, getCard, getNeedsOwner, getProject, insertBatch, recordEvent, recordOwnerAction, resolveNeedsOwner, type NeedsOwnerRow, type Db } from "../db/index.ts";
import { recordedDefectFollowup } from "../db/routing-evidence.ts";
import { apply, LINK_OPTIONS, type BatchCommand, type ConfirmedDefect, type DefectFollowup, type OwnerDecision, type Policy, type PullRequestSelection, type ReleaseHold } from "../engine/index.ts";
import { publicationReviewHead } from "../engine/want.ts";
import { needInfo, readBoardRows } from "./board-rows.ts";
import { isId, refuse } from "./command-error.ts";
import { notifyDependents } from "../loop/facts.ts";
import { decideDelivery, suppressWait } from "../loop/wait-deadlines.ts";
import { writeEngineChanges } from "../loop/changes.ts";

type Body = Record<string, unknown>;
type PolicyFor = (projectId?: number) => Policy;

export function decide(db: Db, id: number, body: Body, userId: number, at: number, policyFor: PolicyFor): void {
  if (typeof body.optionId !== "string") refuse(400, "Choose an option.", "optionId");
  if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 4000)) {
    refuse(422, "A note must be 4,000 characters or fewer.", "note");
  }
  const note = typeof body.note === "string" ? body.note.trim() : undefined;
  if (body.optionId === "send_back" && !note) refuse(422, "Enter a note for the worker.", "note");
  if (LINK_OPTIONS.includes(body.optionId)) refuse(422, "Open the link to take that action.", "optionId");
  const row = getNeedsOwner(db, id);
  if (!row) refuse(404, "No decision with that id.");
  if (row.kind === "wait_overdue") return decideWait(db, row, body.optionId, userId, at, policyFor);
  const pullRequest = readPullRequestSelection(body.pullRequest);
  const fact: OwnerDecision = { type: "OwnerDecision", need_id: id, option: body.optionId, pull_request: pullRequest, note, user_id: userId };
  applyCommand(db, fact, row.card_id ?? undefined, row.batch_id ?? undefined, userId, at, policyFor);
}

function decideWait(db: Db, need: NeedsOwnerRow, option: string, userId: number, at: number, policyFor: PolicyFor): void {
  if (need.resolved_at !== null) refuse(409, "The wait has already cleared.");
  const { options } = needInfo(need);
  if (!options.includes(option)) refuse(422, "That option is unavailable.", "optionId");
  switch (option) {
    case "release_hold":
      cardCommand(db, need.card_id!, { command: "release_hold" }, userId, at, policyFor);
      break;
    case "start_batch":
    case "resume_batch":
      batchCommand(db, need.batch_id!, { command: option === "start_batch" ? "start" : "resume" }, userId, at, policyFor);
      break;
    case "add_to_new_batch": {
      const card = need.card_id === null ? undefined : getCard(db, need.card_id);
      if (!card || !getProject(db, card.project_id)?.enabled) refuse(409, "Enable the project before adding the card to a batch.");
      // Reuse batch admission to reject ended cards, concurrent memberships and unsettled runs.
      const batch = insertBatch(db, { project_id: card.project_id, name: "New batch" }, at);
      batchCommand(db, batch, { command: "add", cardId: card.id }, userId, at, policyFor);
      break;
    }
    case "acknowledge":
    case "dismiss":
      suppressWait(db, need.id, option, at);
      break;
    default:
      if (!decideDelivery(db, need.id, option, at)) refuse(409, "The delivery state has changed.");
  }
  resolveNeedsOwner(db, need.id, { resolution: option, resolved_by: userId, at });
  recordOwnerAction(db, { user_id: userId, kind: "decide", card_id: need.card_id, needs_owner_id: need.id, at,
    detail: { option } });
  recordEvent(db, { at, kind: "need.resolved", card_id: need.card_id, actor: `user:${userId}`, data: { option } });
}

function readPullRequestSelection(value: unknown): PullRequestSelection | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) refuse(400, "Send a pull request number and head.", "pullRequest");
  const { number, headSha } = value as Record<string, unknown>;
  if ((number !== null && !isId(number)) ||
      (headSha !== null && (typeof headSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(headSha)))) {
    refuse(400, "Send a valid pull request number and head.", "pullRequest");
  }
  return { number, headSha };
}

export function batchCommand(db: Db, id: number, body: Body, userId: number, at: number, policyFor: PolicyFor): void {
  const command = body.command;
  switch (command) {
    case "start": case "pause": case "resume": case "stop":
      if (body.cardId !== undefined) refuse(400, "This command does not have a card.", "cardId");
      break;
    case "add": case "remove":
      if (!isId(body.cardId)) refuse(400, "Choose a card.", "cardId");
      break;
    default: refuse(400, "Unknown batch command.", "command");
  }
  const cardId = isId(body.cardId) ? body.cardId : undefined;
  const fact: BatchCommand = { type: "BatchCommand", batch_id: id, command, card_id: cardId };
  applyCommand(db, fact, cardId, id, userId, at, policyFor);
}

export function cardCommand(db: Db, id: number, body: Body, userId: number, at: number, policyFor: PolicyFor): void {
  if (body.command === "confirm_defect_followup") {
    const defects = readConfirmedDefects(body.defects);
    const existing = recordedDefectFollowup(db, id);
    if (existing === JSON.stringify(defects)) return;
    if (existing !== undefined) refuse(409, "Defect follow-up has already been confirmed for this card.");
    return applyCommand(db, { type: "DefectFollowup", card_id: id, user_id: userId, confirmed_at: at, defects }, id, undefined, userId, at, policyFor);
  }
  if (body.command !== "release_hold") refuse(400, "Unknown card command.", "command");
  applyCommand(db, { type: "ReleaseHold", card_id: id, user_id: userId }, id, undefined, userId, at, policyFor);
}

function readConfirmedDefects(input: unknown): ConfirmedDefect[] {
  if (!Array.isArray(input) || input.length > 100) refuse(422, "Send a list of up to 100 confirmed defects.", "defects");
  const ids = new Set<string>();
  const defects: ConfirmedDefect[] = input.map((value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) refuse(422, "Send a valid confirmed defect.", "defects");
    const { id, foundAt, severity } = value as Body;
    const knownSeverity = FINDING_SEVERITIES.find((item) => item === severity);
    if (typeof id !== "string" || !/^[a-zA-Z0-9][\w.:-]{0,119}$/.test(id) || ids.has(id) ||
        typeof foundAt !== "number" || !Number.isSafeInteger(foundAt) || knownSeverity === undefined) {
      refuse(422, "Each defect needs a distinct reference, discovery time and severity.", "defects");
    }
    ids.add(id);
    return { id, foundAt, severity: knownSeverity };
  });
  return defects.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function applyCommand(db: Db, fact: BatchCommand | OwnerDecision | ReleaseHold | DefectFollowup, cardId: number | undefined,
  batchId: number | undefined, userId: number, at: number, policyFor: PolicyFor): void {
  const view = readBoardRows(db).view(cardId, batchId);
  const policy = policyFor(view.card?.project_id ?? view.batch?.project_id);
  if (fact.type === "OwnerDecision" && fact.option === "review_current_head" && view.card !== null) {
    const pr = publicationReviewHead(view);
    if (pr !== null) view.pr_owner_card_id = findCardByPullRequest(db, view.card.project_id, pr.number)?.id ?? null;
  }
  const result = apply(view, fact, at, policy);
  if (result.reason !== "applied") {
    if (fact.type === "DefectFollowup" && result.reason === "invalid") refuse(422, "Defects must have been found during the follow-up window.", "defects");
    if (fact.type === "DefectFollowup" && result.reason === "wrong_state") refuse(409, "Confirm follow-up seven days after a verified source merge.");
    if (result.reason === "empty_batch") refuse(409, "Add cards to the batch first.");
    if (result.reason === "pull_request_changed" ||
        (result.reason === "resolved" && fact.type === "OwnerDecision" && fact.pull_request !== undefined)) {
      refuse(409, "The pull request changed since you looked. Refresh the card before deciding.", "pullRequest");
    }
    if (result.reason === "pull_request_head_unavailable") {
      refuse(422, "This option requires a known pull request head.", "pullRequest");
    }
    if (result.reason === "invalid_option") refuse(422, "That option is unavailable.", "optionId");
    if (result.reason === "batch_mismatch" || result.reason === "no_card") refuse(404, "No batch or card with that id.");
    refuse(409, "The current state no longer allows this command.");
  }
  const actor = `user:${userId}`;
  const decision = fact.type === "OwnerDecision";
  const kind = decision
    ? (result.changes.some((change) => change.type === "cancel_retry") ? "need.retry_requested"
      : result.changes.some((change) => change.type === "need_acknowledge") ? "need.acknowledged" : "need.resolved")
    : fact.type === "DefectFollowup" ? "card.defect_followup_confirmed"
      : fact.type === "ReleaseHold" ? "card.hold_released" : `batch.${fact.command}`;
  const detail = decision ? { option: fact.option, ...(fact.pull_request && { pullRequest: fact.pull_request }) }
    : fact.type === "DefectFollowup" ? { defects: fact.defects.length }
    : fact.type === "ReleaseHold" ? { reason: "Owner requested to resume the card within its existing limits." }
      : { batch_id: fact.batch_id };
  recordOwnerAction(db, { user_id: userId, kind, card_id: cardId,
    needs_owner_id: decision ? fact.need_id : null, at, detail });
  recordEvent(db, { at, kind, card_id: cardId, actor, data: detail });
  writeEngineChanges(db, result.changes, at, actor, policy);
  notifyDependents(db, result.changes, at, policyFor);
}
