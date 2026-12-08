// apply(view, fact, now, policy): turns one fact about a card (or a batch) into a list of changes
// (engine.md sections 3 to 7). Every change of a stage, a hold or a run state comes out of here.
//
// The fact is played on a draft copy of the view; each step records its change. When the fact changed anything, a
// final pass derives what follows from the new state: a blocked entry for a dropped dependency, an entry for used
// up tries or fix rounds, the end of the membership and of the batch, the hold that mirrors the open entries
// (E16), and the stage move with its `waiting_on`. A fact that changes nothing returns no change and a reason.

import { hasReportedMerge } from "./gate.ts";
import type { ReportedRoutingSettings } from "../runtime/runtime.ts";
import { DEFECT_FOLLOWUP_MS, LINK_OPTIONS, NEED_OPTIONS } from "./policy.ts";
import {
  canReleaseHold,
  canonical,
  decisionHeadAvailable,
  decisionPullRequest,
  dependencyDone,
  exhaustion,
  isFinalStage,
  isOpen,
  isObservedHead,
  publicationReviewHead,
  publicationPullRequestNumber,
  needOfStage,
  openFindingsOf,
  openNeedsOf,
  openRunOf,
  unwaivedDropped,
  wantOf,
  triageTarget,
} from "./want.ts";
import { normalizeTriageResult } from "./triage.ts";
import type {
  ApplyResult,
  BatchCardState,
  BatchCommand,
  BatchInfo,
  BatchState,
  CardInfo,
  CardStage,
  Change,
  DependencyInfo,
  Fact,
  FindingInfo,
  FindingSeverity,
  Id,
  FixResult,
  Granted,
  MemberInfo,
  Ms,
  NeedInfo,
  NeedKind,
  NoChangeReason,
  OutboxKind,
  OwnerDecision,
  Policy,
  PipelineFact,
  ReviewResult,
  RunFields,
  RunInfo,
  RunKind,
  RunState,
  View,
  WorkResult,
} from "./types.ts";

const SEVERITIES: readonly FindingSeverity[] = ["blocker", "major", "minor", "nit"];
const RUN_SCOPED: readonly NeedKind[] = ["run_overdue", "start_unclear", "cancel_unclear"];
/** Decisions that remain actionable after a card ends. */
const KEEP_ON_END: readonly NeedKind[] = ["start_unclear", "cancel_unclear", "label_delivery_unclear", "report_application_failed", "merge_conflict"];
const STAGES: readonly CardStage[] = ["up_next", "working", "review", "fix", "gate", "merge", "done", "dropped"];

function isSha(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isClosed(state: RunState): boolean {
  return !isOpen(state);
}

/** A run as the draft knows it: a full run of the card, or an open run of the batch. */
type DraftRun = Pick<RunInfo, "id" | "card_id" | "kind" | "state" | "launch_key" | "deadline_at" | "cancel_requested_at"> &
  Partial<RunInfo>;

class Draft {
  readonly changes: Change[] = [];
  readonly now: Ms;
  readonly policy: Policy;
  readonly fact: Fact;
  coreMerge: boolean;
  readonly mergeIntentOpen: boolean;
  readonly mergeIntentCardId: Id | undefined;
  readonly card: CardInfo | null;
  readonly runs: RunInfo[];
  readonly findings: FindingInfo[];
  readonly needs: NeedInfo[];
  readonly dependencies: DependencyInfo[];
  membership: MemberInfo | null;
  readonly batch: (Omit<BatchInfo, "members" | "open_runs" | "needs"> & {
    members: MemberInfo[];
    open_runs: DraftRun[];
    needs: NeedInfo[];
  }) | null;
  readonly gateTriage: View["gate_triage"];
  readonly originalStage: CardStage | null;
  stage: CardStage | null;
  sourceMergedAt?: Ms;
  /** Another card of the project that already has the pull request number of the fact. */
  readonly prOwner: number | null;
  ownerHeld: boolean;
  holdReleased = false;
  private nextRef = -1;

  constructor(view: View, fact: Fact, now: Ms, policy: Policy) {
    this.now = now;
    this.policy = policy;
    this.fact = fact;
    this.card = view.card;
    this.coreMerge = view.core_merge === true || view.card?.stage === "gate";
    this.mergeIntentOpen = view.merge_intent_open === true;
    this.mergeIntentCardId = view.merge_intent_card_id;
    this.runs = view.runs as RunInfo[];
    this.findings = view.findings as FindingInfo[];
    this.needs = view.needs as NeedInfo[];
    this.dependencies = view.dependencies as DependencyInfo[];
    this.membership = view.membership;
    this.batch = view.batch as Draft["batch"];
    this.gateTriage = view.gate_triage;
    this.originalStage = view.card?.stage ?? null;
    this.stage = this.originalStage;
    this.prOwner = view.pr_owner_card_id ?? null;
    this.ownerHeld = this.card?.owner_held === 1;
  }

  view(): View {
    return {
      card: this.card === null ? null : { ...this.card, stage: this.stage! },
      runs: this.runs,
      findings: this.findings,
      needs: this.needs,
      dependencies: this.dependencies,
      membership: this.membership,
      batch: this.batch,
      pr_owner_card_id: this.prOwner,
      gate_triage: this.gateTriage,
      core_merge: this.coreMerge,
      merge_intent_open: this.mergeIntentOpen,
      merge_intent_card_id: this.mergeIntentCardId,
    };
  }

  /** Whether another card of the project already has this pull request number (database: one card per number). */
  prTaken(): boolean {
    return this.prOwner !== null && this.prOwner !== this.card?.id;
  }

  newRef(): number {
    return this.nextRef--;
  }

  // Runs ---------------------------------------------------------------------------------------------------------

  runningTimeout(kind: RunKind): Ms {
    if (kind === "triage") return 5 * 60_000;
    const running = this.policy.deadlines.running;
    return kind === "review" ? running.review : kind === "fix" ? running.fix : running.work;
  }

  runningDeadline(kind: RunKind): Ms {
    return this.now + this.runningTimeout(kind);
  }

  /** An owner's "wait" or "look again": a new deadline from now, recorded even if it equals the current one (E18). */
  extendDeadline(run: DraftRun, timeout: Ms): void {
    this.runSet(run, { deadline_at: this.now + timeout }, true);
  }

  runState(run: DraftRun, to: RunState, patch: RunFields = {}): void {
    this.changes.push({ type: "run_state", run_id: run.id, from: run.state, to, at: this.now, cause: this.fact.type, patch });
    Object.assign(run, patch);
    run.state = to;
    const mirror = this.batch?.open_runs.find((r) => r.id === run.id);
    if (mirror !== undefined && mirror !== run) {
      Object.assign(mirror, patch);
      mirror.state = to;
    }
    if (isClosed(to)) {
      run.deadline_at = null;
      run.slot_id = null;
      if (this.batch !== null) {
        const i = this.batch.open_runs.findIndex((r) => r.id === run.id);
        if (i >= 0) this.batch.open_runs.splice(i, 1);
      }
      if (run.card_id === this.card?.id) {
        for (const n of openNeedsOf(this.needs)) if (RUN_SCOPED.includes(n.kind)) this.resolveNeed(n, "run_closed", null);
      }
    } else if (to === "running") {
      this.resolveStartUnclear(run);
    }
  }

  /** Sets the fields that differ; records nothing when all are equal, unless `force` (then all are recorded). */
  runSet(run: DraftRun, patch: RunFields, force = false): void {
    const diff: RunFields = {};
    for (const [key, value] of Object.entries(patch) as [keyof RunFields, unknown][]) {
      const current = (run as Record<string, unknown>)[key] ?? null;
      if (force || JSON.stringify(current) !== JSON.stringify(value ?? null)) (diff as Record<string, unknown>)[key] = value;
    }
    if (Object.keys(diff).length === 0) return;
    this.changes.push({ type: "run_set", run_id: run.id, patch: diff });
    Object.assign(run, diff);
    const mirror = this.batch?.open_runs.find((r) => r.id === run.id);
    if (mirror !== undefined && mirror !== run) Object.assign(mirror, diff);
  }

  /**
   * After a passed deadline: a new one `timeout` after the later of now and the passed one. It is always later, so
   * the change is recorded whatever the clock says (E18), and the same fact again is superseded (E9).
   */
  renewDeadline(run: DraftRun, timeout: Ms): void {
    this.runSet(run, { deadline_at: this.laterDeadline(run, timeout) });
  }

  /** `timeout` after the later of now and the run's deadline; always after the deadline that passed. */
  laterDeadline(run: DraftRun, timeout: Ms): Ms {
    const current = run.deadline_at ?? this.now;
    const next = Math.max(this.now, current) + Math.max(timeout, 0);
    return next > current ? next : current + 1;
  }

  outbox(
    kind: OutboxKind,
    dedupeKey: string,
    payload: unknown,
    run: DraftRun | null,
    cardId: number | null,
    launch: string | null = null,
  ): void {
    this.changes.push({
      type: "outbox",
      kind,
      dedupe_key: dedupeKey,
      payload,
      run_id: run === null || run.id < 0 ? null : run.id,
      launch_key: launch,
      card_id: cardId,
      at: this.now,
    });
  }

  confirmRunning(run: DraftRun, externalRef: string | null, extra: RunFields = {}): void {
    if (run.cancel_requested_at !== null) {
      this.runState(run, "running", { ...extra, external_ref: externalRef, deadline_at: this.now + this.policy.deadlines.cancel });
      this.cancelRequest(run);
    } else {
      this.runState(run, "running", { ...extra, external_ref: externalRef, deadline_at: this.runningDeadline(run.kind) });
    }
  }

  /** Closes a run as failed. `entry`: open a `run_failed` entry unless a cancel was asked for (no automatic retry). */
  failRun(run: DraftRun, errorClass: string, entry: boolean, extra: RunFields = {}): void {
    const cancelling = run.cancel_requested_at !== null;
    this.runState(run, "failed", { ...extra, error_class: errorClass });
    if (entry && !cancelling && run.kind !== "triage") this.openNeed("run_failed", `run ${run.kind} failed: ${errorClass}`, runScope(run));
  }

  cancelUnclear(run: DraftRun): void {
    this.resolveStartUnclear(run);
    if (run.kind === "triage") {
      this.runSet(run, { error_class: "cancel_unconfirmed" });
      return;
    }
    const host = run.host_name ?? (run.host_id === null ? null : `host ${run.host_id}`);
    const target = host === null ? `${run.kind} run ${run.id}` : `${run.kind} run ${run.id} on ${host}`;
    this.openNeed("cancel_unclear", `Cancellation unconfirmed for ${target}. Its worker may still be running.`, runScope(run));
  }

  cancelReportedStart(run: DraftRun, externalRef: string | null): void {
    this.confirmRunning(run, externalRef);
    this.cancelUnclear(run);
  }

  resolveStartUnclear(run: DraftRun): void {
    if (run.card_id !== this.card?.id) return;
    for (const need of openNeedsOf(this.needs)) {
      if (need.kind === "start_unclear" && (need.run_id == null || need.run_id === run.id)) this.resolveNeed(need, "run_found", null);
    }
  }

  cancelRequest(run: DraftRun): void {
    const { launch_key } = run;
    this.outbox("cancel", `cancel:${launch_key}`, { launch_key, external_ref: run.external_ref ?? null },
      run, run.card_id);
  }

  /** A cancel request (section 4): a reserved run closes at once; a running one gets the request and a short deadline. */
  cancelRun(run: DraftRun): void {
    if (!isOpen(run.state) || run.cancel_requested_at !== null) return;
    if (run.state === "reserved") {
      this.runState(run, "cancelled");
    } else if (run.state === "running") {
      this.runSet(run, { cancel_requested_at: this.now, deadline_at: this.now + this.policy.deadlines.cancel });
      this.cancelRequest(run);
    } else {
      this.runSet(run, { cancel_requested_at: this.now,
        ...(run.kind === "triage" && { error_class: "start_unconfirmed" }) });
      if (run.start_report_received) this.cancelReportedStart(run, run.external_ref ?? null);
    }
  }

  // Entries ---------------------------------------------------------------------------------------------------------

  openNeed(kind: NeedKind, reason: string, scope: NeedScope = {}, at = this.now, choices = NEED_OPTIONS[kind]): boolean {
    if (this.card === null) return false;
    const exists = kind === "report_application_failed"
      ? this.needs.some((n) => n.kind === kind && n.run_id === scope.run_id)
      : openNeedsOf(this.needs).some((n) => n.kind === kind);
    if (exists) return false;
    // Nothing to merge without a pull request number: `finish` asks for one (awaiting_pr) instead.
    if (kind === "ready_to_merge" && this.card.pr_number === null) return false;
    const ref = this.newRef();
    const options = [...choices];
    this.needs.push({ id: ref, card_id: this.card.id, batch_id: null, kind, options, opened_at: at, resolved_at: null, resolution: null, ...scope });
    this.changes.push({ type: "need_open", ref, card_id: this.card.id, batch_id: null, kind, reason, options, ...scope, at });
    return true;
  }

  openBatchNeed(kind: NeedKind, reason: string): boolean {
    if (this.batch === null) return false;
    if (openNeedsOf(this.batch.needs).some((n) => n.kind === kind)) return false;
    const ref = this.newRef();
    const options = [...NEED_OPTIONS[kind]];
    this.batch.needs.push({ id: ref, card_id: null, batch_id: this.batch.id, kind, options, resolved_at: null, resolution: null });
    this.changes.push({ type: "need_open", ref, card_id: null, batch_id: this.batch.id, kind, reason, options, at: this.now });
    return true;
  }

  resolveNeed(need: NeedInfo, resolution: string, by: number | null, ownerDecision = false): void {
    if (need.resolved_at !== null) return;
    // An outstanding merge owns its alert. The owner can rearm its deadline with Check merge.
    if (need.kind === "merge_wait" && this.mergeIntentOpen && resolution !== "check_merge") return;
    if (need.id < 0) {
      // Opened in this same list: take the opening back instead.
      const i = this.changes.findIndex((c) => c.type === "need_open" && c.ref === need.id);
      if (i >= 0) this.changes.splice(i, 1);
      for (const list of [this.needs, this.batch?.needs ?? []]) {
        const j = list.indexOf(need);
        if (j >= 0) list.splice(j, 1);
      }
      return;
    }
    this.changes.push({ type: "need_resolve", need_id: need.id, resolution, resolved_by: by, at: this.now,
      ...(ownerDecision && { owner_decision: true }) });
    need.resolved_at = this.now;
    need.resolution = resolution;
  }

  resolveBatchNeeds(resolution: string, kinds?: readonly NeedKind[]): void {
    for (const n of openNeedsOf(this.batch?.needs ?? [])) {
      if (kinds === undefined || kinds.includes(n.kind)) this.resolveNeed(n, resolution, null);
    }
  }

  // Card --------------------------------------------------------------------------------------------------------------

  setPr(prNumber: number | null, headSha: string | null): void {
    const card = this.card!;
    if (card.pr_number === prNumber && card.head_sha === headSha) return;
    this.changes.push({ type: "card_pr", card_id: card.id, pr_number: prNumber, head_sha: headSha });
    card.pr_number = prNumber;
    card.head_sha = headSha;
    if (prNumber !== null) {
      // A known pull request settles the entries that waited for one: it now decides (E10).
      for (const n of openNeedsOf(this.needs)) {
        if (n.kind === "awaiting_pr" || n.kind === "task_closed") this.resolveNeed(n, "pr_found", null);
      }
    }
  }

  observePr(observation: string | null): void {
    const card = this.card!;
    if ((card.task_pull_request ?? null) === observation) return;
    this.changes.push({ type: "card_pr_observed", card_id: card.id, observation });
    card.task_pull_request = observation;
  }

  setPublication(runId: Id | null, deadline: Ms | null): void {
    const card = this.card!;
    if ((card.publication_run_id ?? null) === runId && (card.publication_deadline_at ?? null) === deadline) return;
    this.changes.push({ type: "card_publication", card_id: card.id, run_id: runId, deadline_at: deadline });
    card.publication_run_id = runId;
    card.publication_deadline_at = deadline;
  }

  waitForPublication(runId: Id): void {
    const last = this.needs.filter((need) => (need.kind === "fix_not_published" || need.kind === "pr_not_observed") && need.run_id === runId).at(-1)?.opened_at;
    this.setPublication(runId, Math.max(this.now, last ?? this.now) + Math.max(1, this.policy.deadlines.unknown));
  }

  markAddressed(run: RunInfo, result: FixResult): void {
    const addressed = new Set(result.addressed);
    for (const f of openFindingsOf(this)) {
      if (!addressed.has(f.id)) continue;
      this.changes.push({ type: "finding_fixed", finding_id: f.id, fix_run_id: run.id });
      f.fixed_by_run_id = run.id;
    }
  }

  acceptPublication(run: RunInfo, reason = "published"): void {
    this.runSet(run, { error_class: null });
    this.setPublication(null, null);
    for (const need of openNeedsOf(this.needs)) {
      if (need.kind === "fix_not_published" || need.kind === "pr_not_observed") this.resolveNeed(need, reason, null);
    }
    this.stage = "review";
  }

  /** The card ends (done or dropped): open runs get a cancel request, entries about its progress close. */
  end(stage: "done" | "dropped", resolution: string, sourceMergedAt?: Ms): void {
    this.stage = stage;
    if (stage === "done" && sourceMergedAt !== undefined && Number.isSafeInteger(sourceMergedAt) && sourceMergedAt >= 0 && sourceMergedAt <= this.now) {
      this.sourceMergedAt = sourceMergedAt;
    }
    this.setPublication(null, null);
    const open = openRunOf(this.runs);
    if (open !== undefined) this.cancelRun(open);
    for (const n of openNeedsOf(this.needs)) if (!KEEP_ON_END.includes(n.kind)) this.resolveNeed(n, resolution, null);
  }

  // Batch ---------------------------------------------------------------------------------------------------------------

  batchState(to: BatchState): void {
    const batch = this.batch!;
    this.changes.push({ type: "batch_state", batch_id: batch.id, from: batch.state, to, at: this.now });
    batch.state = to;
  }

  memberState(member: MemberInfo, to: BatchCardState): void {
    this.changes.push({ type: "member_state", member_id: member.id, batch_id: member.batch_id, card_id: member.card_id, from: member.state, to });
    member.state = to;
    for (const m of this.batch?.members ?? []) if (m.id === member.id) m.state = to;
    if (this.membership !== null && this.membership.id === member.id) {
      this.membership.state = to;
      if (to === "finished" || to === "removed") this.membership = null;
    }
  }

  /** A running or paused batch with no queued or active card left is done (E15, data model rule 20). */
  finishBatchIfEmpty(): void {
    const batch = this.batch;
    if (batch === null || (batch.state !== "running" && batch.state !== "paused")) return;
    if (batch.members.some((m) => m.state === "queued" || m.state === "active")) return;
    this.batchState("done");
    this.resolveBatchNeeds("batch_done");
  }

  // Final pass ------------------------------------------------------------------------------------------------------------

  /**
   * A dropped dependency the owner has not waived asks the owner, in every stage that waits for work (`up_next`,
   * `working`): dependencies hold back work only (E4).
   */
  checkDroppedDependencies(): void {
    if (this.card === null || this.stage === null) return;
    for (const need of openNeedsOf(this.needs)) {
      if (need.kind === "blocked" && need.dependency_ids?.length &&
          need.dependency_ids.every((id) => this.dependencies.some((dep) => dep.card_id === id && dependencyDone(dep)))) {
        this.resolveNeed(need, "dependencies_done", null);
      }
    }
    if (needOfStage(this.stage) !== "work") return;
    const dropped = unwaivedDropped(this.view());
    if (dropped.length > 0) this.openNeed("blocked", `dependency dropped: ${dropped.join(", ")}`, { dependency_ids: dropped });
  }

  /**
   * "Remove the dependency": waives exactly the dropped dependencies the entry names (`needs_owner.dependency_ids`,
   * rule 21), never by time. One dropped later, even in the same millisecond, is not covered and asks again.
   */
  waiveDropped(need: NeedInfo): void {
    const card = this.card;
    if (card === null) return;
    const named = new Set(need.dependency_ids ?? []);
    for (const dep of this.dependencies) {
      if (!named.has(dep.card_id) || dep.stage !== "dropped" || dep.waived === true) continue;
      this.changes.push({ type: "dependency_waive", card_id: card.id, depends_on_card_id: dep.card_id, at: this.now });
      dep.waived = true;
    }
  }

  finish(): void {
    const card = this.card;
    if (card === null) return;
    const stage = this.stage!;

    this.checkDroppedDependencies();
    const triage = openRunOf(this.runs);
    if (triage?.kind === "triage" && (!this.policy.gate_triage || !triageTarget(this.view()))) this.cancelRun(triage);

    // However the card entered `merge` (an approval, a replacement at the approved head, "continue with a new pull
    // request"), without a pull request number it waits for one: never a ready_to_merge it cannot act on.
    if (stage === "merge" && card.pr_number === null) {
      for (const n of openNeedsOf(this.needs)) if (n.kind === "ready_to_merge") this.resolveNeed(n, "pr_replaced", null);
      this.openNeed("awaiting_pr", "waiting for a pull request at the approved head");
    }

    // Tries or fix rounds used up: the owner decides before another run.
    const willHold = this.ownerHeld || (!this.holdReleased && card.hold === "blocked");
    const need = needOfStage(stage);
    if (
      !isFinalStage(stage) &&
      openRunOf(this.runs) === undefined &&
      openNeedsOf(this.needs).length === 0 &&
      !willHold &&
      card.publication_run_id == null &&
      (need === "work" || need === "review" || need === "fix")
    ) {
      const used = exhaustion(this.view(), need, this.policy);
      if (used !== null) {
        const lastTry = this.runs.reduce<RunInfo | undefined>((found, r) => (r.kind === need && r.id > (found?.id ?? 0) ? r : found), undefined);
        const reason = used === "review_head_churn" ? "The pull request head changed during three review starts or runs."
          : `${need}: ${used === "fix_rounds_used" ? "fix rounds" : "attempts"} used up.${
            lastTry?.error_class === "review_commit_mismatch" ? " The reviewer reported a different commit than the one it was sent." : ""
          } If you choose Hold, use Release hold on the card to resume within the existing limits.`;
        this.openNeed(used, reason,
          lastTry === undefined ? {} : runScope(lastTry));
      }
    }

    // The membership ends when the card ended and its runs have closed; the batch may end with it.
    if (isFinalStage(stage) && openRunOf(this.runs) === undefined && this.membership !== null) {
      const member = this.membership;
      if (member.state === "queued" || member.state === "active") {
        this.memberState(member, "finished");
        if (this.batch !== null && this.batch.id === member.batch_id) this.finishBatchIfEmpty();
      }
    }

    // The hold mirrors the open entries (E16); a "hold" decision leaves hold `blocked`.
    const open = openNeedsOf(this.needs);
    let hold = card.hold;
    let reason = card.hold_reason;
    if (open.length > 0) {
      hold = "owner";
      reason = [...new Set(open.map((n) => n.kind))].sort().join(", ");
    } else if (this.ownerHeld) {
      hold = "blocked";
      reason = "held by the owner";
    } else if (card.hold === "owner" || this.holdReleased) {
      hold = "none";
      reason = null;
    }
    const owner_held = this.ownerHeld ? 1 : 0;
    if (hold !== card.hold || reason !== card.hold_reason || owner_held !== (card.owner_held ?? 0)) {
      this.changes.push({ type: "card_hold", card_id: card.id, hold, reason, owner_held, at: this.now });
      card.hold = hold;
      card.hold_reason = reason;
      card.owner_held = owner_held;
    }

    // The stage move, or a new `waiting_on` within the stage.
    const on = wantOf(this.view(), this.policy).on;
    if (stage !== this.originalStage) {
      this.changes.push({ type: "card_stage", card_id: card.id, from: this.originalStage!, to: stage, waiting_on: on, at: this.now,
        cause: this.fact.type, ...(this.sourceMergedAt !== undefined && { source_merged_at: this.sourceMergedAt }) });
      card.stage = stage;
      card.waiting_on = on;
    } else if (on !== card.waiting_on) {
      this.changes.push({ type: "card_waiting", card_id: card.id, waiting_on: on, at: this.now });
      card.waiting_on = on;
    }
  }
}

/** Returns why the fact changes nothing, or null when the draft holds its changes. */
type Outcome = NoChangeReason | null;

/** What a new entry is about (see `NeedInfo`). */
type NeedScope = { run_id?: number; dependency_ids?: number[]; outbox_id?: number };

/** The run an entry is about (`needs_owner.run_id`); a run reserved in the same list has no id yet. */
function runScope(run: DraftRun): NeedScope {
  return run.id > 0 ? { run_id: run.id } : {};
}

function contradictsRecordedSettings(reported: ReportedRoutingSettings, prior: ReportedRoutingSettings): boolean {
  const [provider, model] = prior.model?.split("/", 2) ?? [];
  const comparedModel = reported.model?.includes("/") ? prior.model : model ?? prior.model;
  return [[reported.runtime, prior.runtime], [reported.provider, model ? provider : null], [reported.model, comparedModel],
    [reported.effort, prior.effort], [reported.speed, prior.speed]]
    .some(([actual, recorded]) => actual != null && recorded != null && actual !== recorded);
}

export function apply(view: View, fact: Fact, now: Ms, policy: Policy): ApplyResult {
  if (fact?.type === "RunSettingsObserved" || fact?.type === "RunSettingsConflicted") {
    const run = view.runs.find(({ id }) => id === fact.run_id);
    if (!run) return { changes: [], reason: "unknown_run" };
    if (!fact.external_ref || run.external_ref !== fact.external_ref || !run.effective_settings || run.state === "reserved") {
      return { changes: [], reason: "wrong_state" };
    }
    const effective: ReportedRoutingSettings = fact.effective;
    const validSetting = (value: unknown) => typeof value === "string" && /^[\w./-]{1,120}$/.test(value) &&
      value !== "default" && value !== "unknown";
    if (!effective || !validSetting(effective.runtime) || ![effective.model, effective.effort, effective.speed, effective.provider]
      .every((value) => value == null || validSetting(value))) {
      return { changes: [], reason: "invalid" };
    }
    const conflicting = fact.type === "RunSettingsConflicted" ? 1 : 0;
    const complete = effective.model != null && effective.effort != null && effective.speed != null &&
      (effective.runtime !== "cli-ssh" || effective.model.includes("/"));
    if (!complete) {
      if (!conflicting) return { changes: [], reason: "invalid" };
      if (!run.effective_settings.some((prior) => prior.conflicting === 0 && contradictsRecordedSettings(effective, prior))) {
        return { changes: [], reason: "unchanged" };
      }
    }
    if (run.effective_settings.some((prior) => prior.conflicting === conflicting && prior.runtime === effective.runtime && prior.model === effective.model &&
        prior.effort === effective.effort && prior.speed === effective.speed && (prior.provider ?? null) === (effective.provider ?? null))) {
      return { changes: [], reason: "duplicate" };
    }
    return { changes: [{ ...fact, type: "run_effective_settings", conflicting }], reason: "applied" };
  }
  if (fact?.type === "DefectFollowup") {
    const card = view.card;
    if (card === null || card.id !== fact.card_id) return { changes: [], reason: "no_card" };
    const closed = card.source_merged_at;
    if (card.stage !== "done" || closed == null || fact.confirmed_at < closed + DEFECT_FOLLOWUP_MS) {
      return { changes: [], reason: "wrong_state" };
    }
    const end = closed + DEFECT_FOLLOWUP_MS;
    if (!Number.isSafeInteger(fact.confirmed_at) || !Array.isArray(fact.defects) ||
      fact.defects.some((defect) => !Number.isSafeInteger(defect?.foundAt) || defect.foundAt < closed || defect.foundAt >= end)) {
      return { changes: [], reason: "invalid" };
    }
    return { changes: [{ ...fact, type: "defect_followup", window_start: closed, window_end: end }], reason: "applied" };
  }
  const d = new Draft(canonical(view), fact, now, policy);
  const outcome = handle(d, fact);
  if (outcome !== null) return { changes: [], reason: outcome };
  if (fact.type !== "RefreshWait" && d.changes.length === 0 && d.stage === d.originalStage && !d.holdReleased) return { changes: [], reason: "unchanged" };
  d.finish();
  return { changes: d.changes, reason: d.changes.length > 0 ? "applied" : "unchanged" };
}

function handle(d: Draft, fact: Fact): Outcome {
  if (typeof fact !== "object" || fact === null) return "invalid";
  switch (fact.type) {
    case "StartSending":
    case "StartConfirmed":
    case "ReportConfirmedStart":
    case "StartRefused":
    case "StartUnclear":
    case "LookupFound":
    case "LookupNotFound":
    case "RunObserved":
    case "CancelConfirmed":
    case "DeadlinePassed":
      return runFact(d, fact);
    case "RunReported":
      return report(d, fact);
    case "CorePipeline":
      return pipeline(d, fact);
    case "PullRequestObserved":
      return pullRequest(d, fact);
    case "PublicationDeadlinePassed": {
      const card = d.card;
      if (card === null) return "no_card";
      if (fact.card_id !== card.id) return "wrong_card";
      if (card.publication_run_id !== fact.run_id || card.publication_deadline_at !== fact.deadline_at) return "superseded";
      const run = d.runs.find((candidate) => candidate.id === fact.run_id);
      if (run?.state !== "succeeded" || !isSha(run.head_sha)) return "unknown_run";
      const work = run.kind === "work" && validWork(run.result) ? run.result : null;
      if ((work && d.stage !== "working") || (!work && (run.kind !== "fix" || d.stage !== "fix"))) return "wrong_state";
      const reason = work
        ? `Pull request #${work.pr_number} has not been verified to contain reported commit ${run.head_sha}.`
        : `The pull request has not been observed at reported fix commit ${run.head_sha}.`;
      d.openNeed(work ? "pr_not_observed" : "fix_not_published", reason, runScope(run), Math.max(d.now, fact.deadline_at));
      return null;
    }
    case "ReleaseHold": {
      const card = d.card;
      if (card === null) return "no_card";
      if (fact.card_id !== card.id) return "wrong_card";
      if (!isId(fact.user_id)) return "invalid";
      if (!canReleaseHold(card, openNeedsOf(d.needs).length > 0)) return "wrong_state";
      d.ownerHeld = false;
      d.holdReleased = true;
      if (card.publication_run_id != null && card.publication_deadline_at == null) {
        d.waitForPublication(card.publication_run_id);
      }
      return null;
    }
    case "TaskChanged":
      return taskChanged(d, fact);
    case "TaskIssueAccessChanged": {
      if (d.card === null) return "no_card";
      if (d.card.id !== fact.card_id) return "wrong_card";
      if (fact.status === "needs_owner") {
        if (!["not_found", "forbidden"].includes(fact.reason) || !isId(fact.observations)) return "invalid";
        if (isFinalStage(d.card.stage)) return "card_final";
        d.openNeed("task_issue_access", `Issue access failed: ${fact.reason} (${fact.observations} observations)`);
      } else if (fact.status === "restored" || fact.status === "removed") {
        for (const need of openNeedsOf(d.needs)) {
          if (need.kind === "task_issue_access") d.resolveNeed(need, fact.status, null);
        }
      } else {
        return "invalid";
      }
      return null;
    }
    case "ProcessingFailed": {
      if (!["report", "deadline", "schedule", "observation"].includes(fact.item)) return "invalid";
      const reason = `The engine could not process this ${fact.item}.`;
      if ("card_id" in fact) {
        if (d.card?.id !== fact.card_id) return "no_card";
        d.openNeed("processing_failed", reason);
      } else {
        if (d.batch?.id !== fact.batch_id) return "batch_mismatch";
        d.openBatchNeed("processing_failed", reason);
      }
      return null;
    }
    case "ReportApplicationFailed": {
      const run = d.runs.find((candidate) => candidate.id === fact.run_id);
      if (run === undefined) return "unknown_run";
      d.openNeed("report_application_failed", `The engine could not apply the report for run ${run.id} after repeated attempts.`, runScope(run));
      return null;
    }
    case "OutboxLookupExhausted": {
      if (d.card === null) return "no_card";
      if (fact.card_id !== d.card.id) return "wrong_card";
      if (!isId(fact.outbox_id) || !["comment", "label", "nudge", "cancel"].includes(fact.kind)) return "invalid";
      if (fact.kind === "cancel") {
        const run = openRunOf(d.runs);
        if (run === undefined || run.cancel_requested_at === null) return "no_cancel_requested";
        d.cancelUnclear(run);
      } else if (fact.kind === "label") {
        const label = fact.label;
        if (label === undefined) return "invalid";
        const target = `${label.repo}#${label.issue}`;
        const operation = label.present ? "add" : "remove";
        d.openNeed("label_delivery_unclear",
          `Confirm whether the label ${operation} for "${label.name}" on ${target} took effect. Wait until the request can no longer land.`,
          { outbox_id: fact.outbox_id });
      } else {
        d.openNeed("delivery_unclear", `Could not confirm delivery of ${fact.kind} (outbox item ${fact.outbox_id})`);
      }
      return null;
    }
    case "ReminderRefused": {
      const run = openRunOf(d.runs);
      if (run?.id !== fact.run_id || run.state !== "running" || run.cancel_requested_at !== null) return "wrong_state";
      if (!isId(fact.outbox_id)) return "invalid";
      const existing = openNeedsOf(d.needs).find((need) => need.kind === "run_overdue");
      if (existing) {
        if (!(existing.options ?? NEED_OPTIONS.run_overdue).includes("wait_longer")) return "duplicate";
        d.resolveNeed(existing, "reminder_refused", null);
      }
      const reason = fact.reason === "refused" ? "The runtime refused the reminder to submit a report."
        : fact.reason === "attempts_exhausted" ? "The reminder to submit a report failed after repeated attempts."
        : "The runtime could not confirm delivery of the reminder to submit a report.";
      d.openNeed("run_overdue", reason, runScope(run), d.now, ["cancel_retry", "cancel_hold"]);
      return null;
    }
    case "OwnerDecision":
      return decision(d, fact);
    case "BatchCommand":
      return batchCommand(d, fact);
    case "RefreshWait": {
      const card = d.card;
      if (card?.id !== fact.card_id) return "no_card";
      if (!isFinalStage(card.stage) && isObservedHead(card, card.head_sha, "closed")) {
        d.openNeed("pr_closed", `pull request ${card.pr_number} closed without a merge`);
      } else if (d.stage === "merge" && !d.coreMerge && d.policy.merge === "owner" && card.pr_number !== null) {
        d.openNeed("ready_to_merge", "review approved");
      }
      return null;
    }
    case "PlacementRestored":
      if (d.card?.id !== fact.card_id) return "no_card";
      for (const need of openNeedsOf(d.needs)) if (need.kind === "cannot_place") d.resolveNeed(need, "placement_restored", null);
      return null;
    case "HostChanged": {
      if (!isId(fact.host_id) || typeof fact.enabled !== "boolean") return "invalid";
      if (d.card === null) return "no_card";
      if (fact.enabled) for (const n of openNeedsOf(d.needs)) if (n.kind === "cannot_place") d.resolveNeed(n, "host_enabled", null);
      return null;
    }
    case "Granted":
      return granted(d, fact);
    case "CannotPlace": {
      if (d.card === null) return "no_card";
      if (fact.card_id !== d.card.id) return "wrong_card";
      const w = wantOf(d.view(), d.policy);
      // The want is impossible whatever the batch limit; a grant in the same pass may have filled the batch.
      if (w.need !== fact.kind || (w.blocked !== null && w.blocked !== "batch_limit")) return "not_wanted";
      d.openNeed("cannot_place", `${fact.kind}: ${fact.reason}`);
      return null;
    }
    case "BatchStuck": {
      const batch = d.batch;
      if (batch === null || batch.id !== fact.batch_id) return "batch_mismatch";
      if (batch.state !== "running") return "wrong_state";
      const cards = Array.isArray(fact.cards) ? fact.cards : [];
      const reason = cards.length === 0 ? "no card can move" : cards.map((c) => `card ${c.card_id}: ${c.reason}`).join("; ");
      d.openBatchNeed("batch_stuck", reason);
      return null;
    }
    default:
      return "invalid";
  }
}

type RunFact = Extract<
  Fact,
  { type: "StartSending" | "StartConfirmed" | "ReportConfirmedStart" | "StartRefused" | "StartUnclear" | "LookupFound" | "LookupNotFound" | "RunObserved" | "CancelConfirmed" | "DeadlinePassed" }
>;

const OBSERVED = ["active", "idle", "errored", "gone"];
const START_REFUSALS = ["transient", "permanent", "resume_unavailable"];

function runFact(d: Draft, fact: RunFact): Outcome {
  if (d.card === null) return "no_card";
  const run = d.runs.find((r) => r.id === fact.run_id);
  if (run === undefined) return "unknown_run";
  if (isClosed(run.state)) return "late";
  const policy = d.policy;
  switch (fact.type) {
    case "StartSending":
      if (run.state !== "reserved") return run.state === "starting" ? "duplicate" : "wrong_state";
      if (run.kind === "review" && (run.base_sha !== d.card.head_sha || !isObservedHead(d.card, run.base_sha) ||
          ((d.coreMerge || d.policy.merge === "core") && run.review_pr_number !== d.card.pr_number))) {
        d.runState(run, "cancelled", { error_class: "stale_commit" });
        return null;
      }
      if (run.kind === "triage" && (!policy.gate_triage || triageTarget(d.view())?.run_id !== run.id || d.batch?.state !== "running")) {
        d.runState(run, "cancelled", { error_class: "superseded" });
        return null;
      }
      d.runState(run, "starting", { deadline_at: d.now + policy.deadlines.starting });
      return null;
    case "StartConfirmed":
      if (!isText(fact.external_ref)) return "invalid";
      if (run.state === "reserved") return "not_sent";
      if (run.state === "running") return rememberHandle(d, run, fact.external_ref);
      d.confirmRunning(run, fact.external_ref);
      return null;
    case "ReportConfirmedStart":
      if (!run.start_report_received || run.cancel_requested_at === null || (run.state !== "starting" && run.state !== "unknown")) {
        return "wrong_state";
      }
      d.cancelReportedStart(run, run.external_ref ?? (isText(fact.external_ref) ? fact.external_ref : null));
      return null;
    case "StartRefused":
      if (!START_REFUSALS.includes(fact.error_class)) return "invalid";
      if (run.state === "reserved") return "not_sent";
      if (run.state !== "starting" || run.start_report_received) return "wrong_state";
      d.failRun(run, `refused_${fact.error_class}`, fact.error_class !== "transient");
      return null;
    case "StartUnclear":
      if (run.state === "reserved") return "not_sent";
      if (run.state === "unknown") return "duplicate";
      if (run.state !== "starting") return "wrong_state";
      d.runState(run, "unknown", { deadline_at: d.now + policy.deadlines.unknown });
      return null;
    case "LookupFound":
      if (!isText(fact.external_ref) || !OBSERVED.includes(fact.status)) return "invalid";
      if (run.state === "reserved") return "not_sent";
      if (run.state === "running") return rememberHandle(d, run, fact.external_ref);
      if (run.cancel_requested_at !== null) d.confirmRunning(run, fact.external_ref);
      else if (fact.status === "errored") d.failRun(run, "errored", true, { external_ref: fact.external_ref });
      else if (fact.status === "gone") d.failRun(run, "gone", false, { external_ref: fact.external_ref });
      else d.confirmRunning(run, fact.external_ref);
      return null;
    case "LookupNotFound":
      if (run.state === "reserved") return "not_sent";
      if (run.state !== "unknown" || run.start_report_received) return "wrong_state";
      if (fact.refusal !== undefined && !START_REFUSALS.includes(fact.refusal)) return "invalid";
      d.failRun(run, fact.refusal === undefined ? "not_found" : `refused_${fact.refusal}`,
        fact.refusal !== undefined && fact.refusal !== "transient");
      return null;
    case "RunObserved": {
      if (!isText(fact.observation_id) || !OBSERVED.includes(fact.status)) return "invalid";
      // Twice is once, also when a newer observation came in between (E9).
      if (fact.observation_id === run.last_observation_id || (run.observation_ids ?? []).includes(fact.observation_id)) {
        return "duplicate";
      }
      if (run.state === "reserved") return "not_sent";
      const external_ref = run.external_ref ?? (isText(fact.external_ref) ? fact.external_ref : null);
      const obs = { last_observation_id: fact.observation_id, external_ref };
      if (run.cancel_requested_at !== null || fact.status === "active") {
        if (run.state === "running") d.runSet(run, obs);
        else d.confirmRunning(run, external_ref, obs);
      } else if (fact.status === "errored") d.failRun(run, "errored", true, obs);
      else if (fact.status === "gone") d.failRun(run, "gone", false, obs);
      else if (run.kind !== "triage" && run.nudges < policy.max_nudges) {
        // An idle agent of a run still starting or unclear is running too, and gets the same reminder.
        if (run.state !== "running") d.confirmRunning(run, external_ref, obs);
        else d.runSet(run, { external_ref });
        // Idle without a report: one reminder per idle observation, up to max_nudges.
        d.changes.push({ type: "run_nudge", run_id: run.id, observation_id: fact.observation_id });
        run.nudges += 1;
        run.last_observation_id = fact.observation_id;
        const { launch_key } = run;
        d.outbox("send", `nudge:${launch_key}:${run.nudges}`, { launch_key, external_ref: run.external_ref, message: "report" },
          run, run.card_id);
      } else {
        d.failRun(run, "no_report", true, obs);
      }
      return null;
    }
    case "CancelConfirmed":
      if (run.cancel_requested_at === null) return "no_cancel_requested";
      d.runState(run, "cancelled");
      return null;
    case "DeadlinePassed":
      if (run.deadline_at !== fact.deadline_at) return "superseded";
      switch (run.state) {
        case "reserved":
          // Nothing was sent, so closing is safe; the card wants again.
          d.runState(run, "cancelled", { error_class: "not_sent" });
          break;
        case "starting":
          // Strictly after the passed deadline, so the same fact again is superseded (E9).
          d.runState(run, "unknown", { deadline_at: d.laterDeadline(run, policy.deadlines.unknown) });
          if (run.kind === "triage") d.cancelRun(run);
          else d.openNeed("start_unclear", `${run.kind}: start unclear`);
          break;
        case "unknown":
          // Reconcile the original launch key. An advisory run can wait for cleanup without a card hold.
          if (run.kind === "triage") d.cancelRun(run);
          else d.openNeed("start_unclear", `${run.kind}: start unclear`);
          d.renewDeadline(run, policy.deadlines.unknown);
          break;
        default:
          if (run.cancel_requested_at !== null) {
            d.cancelUnclear(run);
            if (run.kind === "triage") d.changes.push({ type: "cancel_retry", run_id: run.id });
            d.renewDeadline(run, policy.deadlines.cancel);
          } else if (run.kind === "triage") {
            d.cancelRun(run);
          } else {
            d.openNeed("run_overdue", `${run.kind}: over time`, runScope(run));
            d.renewDeadline(run, d.runningTimeout(run.kind));
          }
      }
      return null;
  }
}

/** An observation may have advanced the run before the start reply supplied its handle. */
function rememberHandle(d: Draft, run: DraftRun, external_ref: string): Outcome {
  if (run.external_ref != null) return "duplicate";
  d.runSet(run, { external_ref });
  return null;
}

function validWork(r: unknown): r is WorkResult {
  const x = r as WorkResult;
  return typeof r === "object" && r !== null && isId(x.pr_number) && isSha(x.head_sha) && typeof x.summary === "string";
}

function validReview(r: unknown): r is ReviewResult {
  const x = r as ReviewResult;
  return (
    typeof r === "object" &&
    r !== null &&
    (x.verdict === "approve" || x.verdict === "changes") &&
    isSha(x.reviewed_sha) &&
    Array.isArray(x.findings) &&
    x.findings.every(
      (f) =>
        typeof f === "object" &&
        f !== null &&
        SEVERITIES.includes(f.severity) &&
        isText(f.title) &&
        (f.location === undefined || f.location === null || typeof f.location === "string"),
    )
  );
}

function validFix(r: unknown): r is FixResult {
  const x = r as FixResult;
  return typeof r === "object" && r !== null && isSha(x.head_sha) && Array.isArray(x.addressed) && x.addressed.every(isId);
}

function report(d: Draft, fact: Extract<Fact, { type: "RunReported" }>): Outcome {
  const card = d.card;
  if (card === null) return "no_card";
  if (fact.card_id !== card.id) return "wrong_card";
  const run = d.runs.find((r) => r.launch_key === fact.launch_key);
  if (run === undefined) return "unknown_launch_key";
  if (isClosed(run.state)) return "late";
  if (run.state === "reserved") return "not_sent";
  if (run.cancel_requested_at !== null) return "wrong_state";
  const result = fact.result;
  const handle = run.external_ref == null && isText(fact.external_ref) ? { external_ref: fact.external_ref } : {};
  if (run.kind === "triage") {
    d.runState(run, "succeeded", { ...handle, result: normalizeTriageResult(result), head_sha: run.base_sha });
    return null;
  }
  if (typeof result === "object" && result !== null && "status" in result && result.status === "blocked" &&
    "reason" in result && isText(result.reason) && (run.kind === "work" || run.kind === "review" || run.kind === "fix")) {
    d.failRun(run, "agent_blocked", true, { ...handle, result });
    return null;
  }
  // A succeeded run whose report does not move the card gets an error class (NOT_COUNTED in want.ts): it is a try
  // of the current step, not its end, so it does not reset the count of tries (E14).
  if (run.kind === "work") {
    if (!validWork(result)) return "invalid";
    const moves = d.stage === "working";
    if (moves && d.prTaken()) {
      // Another card already has this pull request: the database holds one card per number. The owner decides.
      d.failRun(run, "pr_conflict", true, { ...handle, result, head_sha: result.head_sha });
      return null;
    }
    const published = moves && card.pr_number === result.pr_number &&
      (isObservedHead(card, result.head_sha) || isObservedHead(card, result.head_sha, "closed"));
    d.runState(run, "succeeded", { ...handle, result, head_sha: result.head_sha,
      error_class: published ? null : moves ? "work_unverified" : "stage_moved" });
    if (published) d.acceptPublication(run);
    else if (moves) {
      d.setPr(null, null);
      d.observePr(null);
      d.waitForPublication(run.id);
    }
  } else if (run.kind === "review") {
    if (!validReview(result)) return "invalid";
    if (result.reviewed_sha !== run.base_sha) {
      d.failRun(run, "review_commit_mismatch", false, { ...handle, result, head_sha: result.reviewed_sha });
      return null;
    }
    const stale = d.stage === "review" && run.base_sha !== card.head_sha;
    const coreApproval = d.coreMerge || (d.policy.gate === "core" && d.policy.merge === "core");
    const reviewPr = run.review_pr_number;
    const matchesPr = !coreApproval || (reviewPr != null && reviewPr === card.pr_number);
    const counts = d.stage === "review" && !stale && matchesPr && isObservedHead(card, run.base_sha);
    const notCounted = stale ? "stale_commit" : "stage_moved";
    d.runState(run, "succeeded", { ...handle, result, head_sha: result.reviewed_sha, ...(counts ? {} : { error_class: notCounted }) });
    if (counts) {
      if (!fact.findings_recorded) {
        for (const f of result.findings) {
          d.changes.push({ type: "finding_add", run_id: run.id, severity: f.severity, title: f.title, location: f.location ?? null, at: d.now });
        }
      }
      if (d.policy.review_publication) {
        const payload = { pull: card.pr_number };
        d.outbox("review_summary", `review-summary:${run.launch_key}`, payload, run, card.id);
        if (result.verdict === "approve" && d.policy.review_publication === "summary_and_approval") {
          d.outbox("review_approval", `review-approval:${run.launch_key}`, payload, run, card.id);
        }
      }
      if (result.verdict === "approve") {
        if (coreApproval && reviewPr != null) {
          d.coreMerge = true;
          d.stage = "gate";
          d.changes.push({ type: "gate_review", card_id: card.id, review_run_id: run.id,
            pr_number: reviewPr, head_sha: result.reviewed_sha });
        } else {
          d.stage = "merge";
          d.openNeed("ready_to_merge", "review approved");
        }
      } else {
        d.stage = "fix";
      }
    }
  } else if (run.kind === "fix") {
    if (!validFix(result)) return "invalid";
    const inFix = d.stage === "fix";
    const newHead = inFix && result.head_sha !== run.base_sha;
    const published = newHead && result.head_sha === card.head_sha &&
      (isObservedHead(card, result.head_sha) || isObservedHead(card, result.head_sha, "closed"));
    const error_class = published ? null : newHead ? "fix_unverified" : inFix ? "same_head" : "stage_moved";
    d.runState(run, "succeeded", { ...handle, result, head_sha: result.head_sha, error_class });
    if (published) {
      d.markAddressed(run, result);
      d.acceptPublication(run);
    }
    else if (newHead) d.waitForPublication(run.id);
  } else {
    return "invalid";
  }
  return null;
}

function openMergeEvidenceNeed(d: Draft, choices: readonly string[]): void {
  d.openNeed("merge_conflict", `GitHub reports pull request #${d.card!.pr_number} merged without confirmation of a gated merge.`,
    {}, d.now, choices);
}

function openMergeRetryNeed(d: Draft): void {
  const next = d.policy.merge === "core" ? "Check again to start a fresh review."
    : "Restore the GitHub admission ports before checking again.";
  d.openNeed("merge_wait", `Repeated GitHub delivery failures used the automatic merge retries. ${next}`);
}

function pipeline(d: Draft, fact: PipelineFact): Outcome {
  if (d.card?.id !== fact.card_id) return "no_card";
  const resolve = (kind: NeedKind) => {
    for (const n of openNeedsOf(d.needs)) if (n.kind === kind) d.resolveNeed(n, fact.state, null);
  };
  const final = isFinalStage(d.stage!);
  const canRecordMerge = !final || (d.stage === "dropped" && d.mergeIntentOpen);
  if (fact.state === "external" || fact.state === "external_notice") {
    if (fact.state === "external" && canRecordMerge) {
      resolve("merge_conflict");
      d.end("done", "merged", fact.merged_at);
    }
    d.openNeed("merge_conflict", fact.reason, {}, d.now, ["acknowledge"]);
    return null;
  }
  if (fact.state === "gate_recovered") {
    resolve("gate_failed");
    return null;
  }
  if (fact.state === "train_resolved") {
    resolve("train_stalled");
    return null;
  }
  if (fact.state === "merge_resolved") {
    const wait = openNeedsOf(d.needs).find((need) => need.kind === "merge_wait");
    // The retry budget alert also uses merge_wait and survives settlement of the confirmation wait.
    if (wait?.options.length === 1 && wait.options[0] === "check_merge") d.resolveNeed(wait, fact.state, null);
    return null;
  }
  if (fact.state === "waiting" && (!final || d.mergeIntentOpen)) {
    d.openNeed("merge_wait", fact.reason, {}, d.now, ["check_merge"]);
    return null;
  }
  if (!final && fact.state === "retry_exhausted") {
    openMergeRetryNeed(d);
    return null;
  }
  if (!final && fact.state === "evidence_missing" && d.coreMerge && hasReportedMerge(d.card)) {
    openMergeEvidenceNeed(d, ["check_merge", "drop"]);
    return null;
  }
  if (fact.state === "merged" && canRecordMerge) {
    d.end("done", "merged", fact.merged_at);
    return null;
  }
  if (final) return "card_final";
  if (fact.state === "stalled") {
    d.openNeed("train_stalled", fact.reason);
    return null;
  }
  if (d.stage !== "gate" && d.stage !== "merge") return "wrong_state";
  switch (fact.state) {
    case "passed":
      d.stage = "merge";
      break;
    case "changed":
      resolve("gate_failed");
      resolve("merge_wait");
      if (fact.review === "confirm_head") d.observePr(null);
      d.stage = fact.review ? "review" : "gate";
      break;
    case "candidate_ready":
      resolve("merge_wait");
      break;
    case "failed":
      d.openNeed("gate_failed", fact.reason);
      break;
  }
  return null;
}

function pullRequest(d: Draft, fact: Extract<Fact, { type: "PullRequestObserved" }>): Outcome {
  const card = d.card;
  if (card === null) return "no_card";
  if (fact.card_id !== card.id) return "wrong_card";
  if (!isId(fact.number) || (fact.state === "missing" ? fact.head_sha !== null
    : !isSha(fact.head_sha) || !["open", "merged", "closed"].includes(fact.state))) return "invalid";
  if (isFinalStage(card.stage)) return "card_final";
  const observation = JSON.stringify([fact.number, fact.state, fact.head_sha]);
  if (fact.state === "merged" && d.coreMerge) {
    // Reconcile a pending delivery through its intent. Otherwise retain the task report for exact inspection.
    if (d.mergeIntentOpen || card.task_pull_request === observation) return "unchanged";
    if (card.pr_number !== fact.number) return "invalid";
    d.setPr(fact.number, fact.head_sha);
    d.observePr(observation);
    if (d.stage === "gate" || d.stage === "merge") {
      pipeline(d, { type: "CorePipeline", card_id: card.id, state: "changed", review: "current_head" });
    }
    openMergeEvidenceNeed(d, NEED_OPTIONS.merge_conflict);
    return null;
  }
  if (fact.state === "missing") {
    if (card.pr_number !== fact.number && publicationPullRequestNumber(d.view()) !== fact.number) return "invalid";
    d.observePr(observation);
    return null;
  }
  // Another card of the project already has this number: storing it would break the database's one card per
  // number. Nothing changes; the task source must settle which card the pull request belongs to.
  if (d.prTaken()) return "pr_conflict";
  if (card.pr_number !== null && card.pr_number !== fact.number) return "invalid";
  if (d.stage === "working" && card.publication_run_id != null) {
    const run = d.runs.find((candidate) => candidate.id === card.publication_run_id);
    if (run === undefined || !validWork(run.result) || run.result.pr_number !== fact.number) return "invalid";
    d.observePr(observation);
    if (run.result.head_sha !== fact.head_sha && run.result.head_sha !== fact.contains_sha) return null;
    d.acceptPublication(run);
  }
  const headChanged = card.head_sha !== fact.head_sha;
  d.setPr(fact.number, fact.head_sha);
  d.observePr(observation);
  if (d.stage === "fix" && card.publication_run_id != null) {
    const run = d.runs.find((candidate) => candidate.id === card.publication_run_id);
    if (fact.state === "merged" && fact.fix_ancestry_pending && run !== undefined && validFix(run.result)) return null;
    if (run !== undefined && validFix(run.result) && run.result.head_sha !== run.base_sha && fact.head_sha !== run.base_sha &&
      (run.result.head_sha === fact.head_sha || (run.result.head_sha === fact.contains_sha &&
        run.base_sha !== null && run.base_sha === fact.fix_base_sha))) {
      d.markAddressed(run, run.result);
      d.acceptPublication(run);
    }
  }
  if (fact.state === "merged") {
    d.end("done", "merged", fact.merged_at);
    return null;
  }
  if (headChanged && (d.stage === "merge" || d.stage === "gate")) {
    // A new head voids the approval, also when the pull request is closed at it (E17).
    for (const n of openNeedsOf(d.needs)) {
      if (n.kind === "ready_to_merge" || n.kind === "gate_failed" || n.kind === "merge_wait") {
        d.resolveNeed(n, "head_changed", null);
      }
    }
    d.stage = "review";
  }
  if (fact.state === "open") {
    for (const n of openNeedsOf(d.needs)) if (n.kind === "pr_closed") d.resolveNeed(n, "pr_reopened", null);
    // A replacement pull request at the approved head (after "continue with a new pull request"): ready again.
    if (d.stage === "merge" && !d.coreMerge) d.openNeed("ready_to_merge", "review approved");
  } else {
    d.openNeed("pr_closed", `pull request ${fact.number} closed without a merge`);
  }
  return null;
}

function taskChanged(d: Draft, fact: Extract<Fact, { type: "TaskChanged" }>): Outcome {
  const card = d.card;
  if (card === null) return "no_card";
  if (fact.card_id !== card.id) return "wrong_card";
  if (typeof fact.closed !== "boolean") return "invalid";
  const deps = fact.dependencies ?? [];
  if (!Array.isArray(deps) || !deps.every((x) => typeof x === "object" && x !== null && isId(x.card_id) && STAGES.includes(x.stage))) {
    return "invalid";
  }
  if (isFinalStage(card.stage)) return "card_final";
  for (const dep of [...deps].sort((a, b) => a.card_id - b.card_id)) {
    if (dep.card_id === card.id) continue;
    const known = d.dependencies.find((x) => x.card_id === dep.card_id);
    if (known !== undefined) {
      known.stage = dep.stage;
    } else if (dep.cycle === true) {
      d.openNeed("blocked", `dependency on card ${dep.card_id} would form a cycle`);
    } else {
      d.changes.push({ type: "dependency_add", card_id: card.id, depends_on_card_id: dep.card_id, at: d.now });
      d.dependencies.push({ card_id: dep.card_id, stage: dep.stage });
    }
  }
  if (fact.closed && card.pr_number === null) {
    // Without a known pull request: a card with no work in flight is dropped. One with work in flight asks the owner
    // (a pull request may exist that the task source has not seen yet); a "wait" decision is not asked again.
    const inFlight = d.stage !== "up_next" || openRunOf(d.runs) !== undefined;
    if (!inFlight) d.end("dropped", "task_closed");
    else if (!d.needs.some((n) => n.kind === "task_closed" && n.resolution === "wait_for_pr")) {
      d.openNeed("task_closed", "task closed before a pull request was seen");
    }
  }
  d.checkDroppedDependencies();
  return null;
}

function decision(d: Draft, fact: OwnerDecision): Outcome {
  const need = d.needs.find((n) => n.id === fact.need_id) ?? d.batch?.needs.find((n) => n.id === fact.need_id);
  if (need === undefined) return "unknown_need";
  if (need.resolved_at !== null) return "resolved";
  if (typeof fact.option !== "string" || !need.options.includes(fact.option)) return "invalid_option";
  if (LINK_OPTIONS.includes(fact.option)) return "link_option";
  if (need.card_id !== null && d.card === null) return "no_card";
  const view = d.view();
  const displayed = decisionPullRequest(view, need.kind, fact.option);
  if (displayed !== undefined && (fact.pull_request?.number !== displayed.number ||
      fact.pull_request.headSha !== displayed.headSha)) return "pull_request_changed";
  if (!decisionHeadAvailable(view, need.kind, fact.option)) return "pull_request_head_unavailable";
  const by = fact.user_id ?? null;
  const open = openRunOf(d.runs);
  const option = fact.option;
  if (need.kind === "start_unclear" && option === "confirm_missing" && open?.start_report_received) return "invalid_option";
  if (need.kind === "cancel_unclear") {
    if (open === undefined || open.cancel_requested_at === null || (need.run_id != null && need.run_id !== open.id)) {
      return "no_cancel_requested";
    }
    if (option === "look_again") {
      d.extendDeadline(open, d.policy.deadlines.cancel);
      d.changes.push({ type: "cancel_retry", run_id: open.id });
    } else {
      if (!isId(by)) return "invalid";
      d.resolveNeed(need, option, by, true);
      d.runState(open, "cancelled");
    }
    return null;
  }
  if (need.kind === "task_issue_access") {
    if (option !== "acknowledge" || !isId(by)) return "invalid_option";
    if (need.acknowledged_at != null) return "resolved";
    // Keep the entry open for scheduling until the task source confirms recovery.
    d.changes.push({ type: "need_acknowledge", need_id: need.id, at: d.now });
    return null;
  }
  d.resolveNeed(need, option, by, true);
  switch (need.kind) {
    case "batch_stuck":
      if (option === "stop_batch" && d.batch !== null) {
        return batchCommand(d, { type: "BatchCommand", batch_id: d.batch.id, command: "stop" });
      }
      break;
    case "pr_not_observed":
    case "fix_not_published": {
      const card = d.card;
      const runId = card?.publication_run_id;
      const work = need.kind === "pr_not_observed";
      if (card === null || runId == null || need.run_id !== runId || d.stage !== (work ? "working" : "fix")) return "wrong_state";
      if (option === "check_publication") d.waitForPublication(runId);
      if (option === "rerun_fix" || option === "rerun_work") {
        d.setPublication(null, null);
        if (work) d.observePr(null);
      }
      if (option === "hold") {
        d.ownerHeld = true;
        d.setPublication(runId, null);
      }
      if (option === "review_current_head") {
        const run = d.runs.find((candidate) => candidate.id === runId);
        const current = publicationReviewHead(d.view());
        if (!isId(by) || run === undefined || current === null || d.prTaken()) return "invalid_option";
        d.setPr(current.number, current.headSha);
        // An amended head gets a new review with the previous findings still open.
        d.acceptPublication(run, option);
      }
      break;
    }
    case "merge_conflict":
      if ((option === "acknowledge" || option === "check_merge") && d.coreMerge &&
          !isFinalStage(d.stage!) && hasReportedMerge(d.card!)) {
        openMergeEvidenceNeed(d, ["check_merge", "drop"]);
      }
      break;
    case "gate_failed":
    case "merge_wait":
    case "train_stalled":
      if (need.kind === "merge_wait" && option === "check_merge" && need.options.includes("hold") && d.policy.merge !== "core") {
        openMergeRetryNeed(d);
        break;
      }
      if (option === "retry_gate" || option === "check_merge" || option === "check_train" ||
          (need.kind === "gate_failed" && option === "hold")) {
        d.changes.push({ type: "core_retry", card_id: d.card!.id, kind: need.kind, at: d.now });
      }
      if (option === "hold") d.ownerHeld = true;
      break;
    case "ready_to_merge": {
      // send_back: the note becomes a finding of the latest review, and the card goes to fix.
      const review = [...d.runs].reverse().find((r) => r.kind === "review" && r.id > 0) ?? [...d.runs].reverse().find((r) => r.id > 0);
      if (review !== undefined) {
        const title = isText(fact.note) ? fact.note.trim() : "Sent back by the owner";
        d.changes.push({ type: "finding_add", run_id: review.id, severity: "major", title, location: null, at: d.now });
      }
      if (d.stage === "merge") d.stage = "fix";
      break;
    }
    case "run_overdue":
      if (open !== undefined && open.state === "running" && open.cancel_requested_at === null) {
        if (option === "wait_longer") d.extendDeadline(open, d.runningTimeout(open.kind));
        else d.cancelRun(open);
      }
      if (option === "cancel_hold") d.ownerHeld = true;
      break;
    case "start_unclear":
      if (option === "look_again" && open?.state === "unknown") d.extendDeadline(open, d.policy.deadlines.unknown);
      if (option === "confirm_missing" && (open?.state === "unknown" || open?.state === "starting")) d.failRun(open, "not_found", false);
      if (option === "hold") d.ownerHeld = true;
      break;
    case "pr_closed":
      // A new pull request from the same branch replaces the closed one: the number is freed, head and stage stay
      // (E13 allows no move back to `working`). In `merge`, and whenever the card reaches `merge` later, the final
      // pass replaces ready_to_merge with awaiting_pr until the task source reports the pull request it finds for
      // the card's head (engine.md section 5).
      if (option === "continue_new_pr" && d.card !== null && !isFinalStage(d.stage!)) {
        if (d.coreMerge) {
          if (d.stage === "gate" || d.stage === "merge") d.stage = "review";
          for (const n of openNeedsOf(d.needs)) {
            if (n.kind === "gate_failed" || (n.kind === "merge_wait" && !d.mergeIntentOpen)) {
              d.resolveNeed(n, "pr_replaced", null);
            }
          }
        }
        d.setPr(null, d.card.head_sha);
      }
      break;
    case "blocked":
      if (option === "remove_dependency") d.waiveDropped(need);
      break;
    default:
      if (option === "hold") d.ownerHeld = true;
  }
  if (option === "drop" && d.card !== null && !isFinalStage(d.stage!)) d.end("dropped", "dropped");
  return null;
}

function batchCommand(d: Draft, fact: BatchCommand): Outcome {
  const batch = d.batch;
  if (batch === null || batch.id !== fact.batch_id) return "batch_mismatch";
  const finished = batch.state === "done" || batch.state === "stopped";
  const unfinished = () => batch.members.filter((m) => m.state === "queued" || m.state === "active");
  switch (fact.command) {
    case "start":
      if (batch.state === "running") return "unchanged";
      if (batch.state !== "draft") return finished ? "batch_finished" : "wrong_state";
      if (unfinished().length === 0) return "empty_batch";
      d.batchState("running");
      return null;
    case "pause":
      if (batch.state === "paused") return "unchanged";
      if (batch.state !== "running") return finished ? "batch_finished" : "wrong_state";
      d.batchState("paused");
      d.resolveBatchNeeds("paused");
      return null;
    case "resume":
      if (batch.state === "running") return "unchanged";
      if (batch.state !== "paused") return finished ? "batch_finished" : "wrong_state";
      d.batchState("running");
      return null;
    case "stop":
      if (finished) return "batch_finished";
      if (batch.state === "draft") return "wrong_state";
      for (const m of unfinished()) d.memberState(m, "removed");
      for (const r of [...batch.open_runs]) d.cancelRun(r);
      d.batchState("stopped");
      d.resolveBatchNeeds("stopped");
      return null;
    case "add": {
      const card = d.card;
      if (!isId(fact.card_id)) return "invalid";
      if (card === null || card.id !== fact.card_id) return "no_card";
      if (finished) return "batch_finished";
      if (isFinalStage(card.stage)) return "card_final";
      if (card.project_id !== batch.project_id) return "other_project";
      if (d.membership !== null) return d.membership.batch_id === batch.id ? "already_member" : "in_other_batch";
      if (unfinished().some((m) => m.card_id === card.id)) return "already_member";
      // A run still open (a stopped batch's run awaiting its cancel) would count against this batch's limit (E6).
      if (openRunOf(d.runs) !== undefined) return "card_has_open_run";
      const position = batch.members.reduce((max, m) => Math.max(max, m.position + 1), 0);
      d.changes.push({ type: "member_add", batch_id: batch.id, card_id: card.id, position, at: d.now });
      const member: MemberInfo = { id: d.newRef(), batch_id: batch.id, card_id: card.id, position, state: "queued" };
      batch.members.push(member);
      d.membership = { ...member };
      d.resolveBatchNeeds("batch_changed", ["batch_stuck"]);
      return null;
    }
    case "remove": {
      // A batch command: the batch's members and open runs decide; the card, when in the view, must match.
      const card = d.card;
      if (!isId(fact.card_id)) return "invalid";
      if (card !== null && card.id !== fact.card_id) return "no_card";
      const member = unfinished().find((m) => m.card_id === fact.card_id);
      if (member === undefined) return "not_member";
      if ((card !== null && openRunOf(d.runs) !== undefined) || batch.open_runs.some((r) => r.card_id === fact.card_id)) return "open_run";
      d.memberState(member, "removed");
      if (d.membership?.id === member.id) d.membership = null;
      d.finishBatchIfEmpty();
      d.resolveBatchNeeds("batch_changed", ["batch_stuck"]);
      return null;
    }
    default:
      return "invalid";
  }
}

function granted(d: Draft, fact: Granted): Outcome {
  const card = d.card;
  if (card === null) return "no_card";
  if (fact.card_id !== card.id) return "wrong_card";
  if (isFinalStage(card.stage)) return "card_final";
  if (d.runs.some((r) => r.launch_key === fact.launch_key)) return "duplicate";
  if (!isId(fact.host_id) || !isId(fact.slot_id) || !isText(fact.runtime) || !isText(fact.model) || !isText(fact.effort)) {
    return "invalid";
  }
  const w = wantOf(d.view(), d.policy);
  const plan = w.run;
  if (w.need !== fact.kind || w.blocked !== null || plan === null || w.batch_id !== fact.batch_id) return "not_wanted";
  if (plan.attempt !== fact.attempt || plan.launch_key !== fact.launch_key || plan.parent_run_id !== fact.parent_run_id ||
      plan.gate_attempt_id !== fact.gate_attempt_id) {
    return "not_wanted";
  }
  if (fact.kind === "review" && plan.exclude_host_id === fact.host_id) return "not_wanted";
  if (fact.agent_ref !== null && (fact.agent_ref !== plan.agent_ref || fact.host_id !== plan.agent_host_id)) return "not_wanted";

  const { launch_key } = fact;
  const deadline = d.now + d.policy.deadlines.reserved;
  const reviewPr = fact.kind === "review" ? card.pr_number : null;
  d.changes.push({
    type: "run_reserve",
    card_id: card.id,
    kind: fact.kind,
    attempt: fact.attempt,
    launch_key,
    parent_run_id: fact.parent_run_id,
    host_id: fact.host_id,
    slot_id: fact.slot_id,
    runtime: fact.runtime,
    model: fact.model,
    effort: fact.effort,
    base_sha: plan.base_sha,
    review_pr_number: reviewPr,
    ...(plan.gate_attempt_id !== undefined && { gate_attempt_id: plan.gate_attempt_id }),
    deadline_at: deadline,
    at: d.now,
  });
  const run: RunInfo = {
    id: d.newRef(),
    card_id: card.id,
    kind: fact.kind,
    attempt: fact.attempt,
    parent_run_id: fact.parent_run_id,
    host_id: fact.host_id,
    slot_id: fact.slot_id,
    launch_key,
    external_ref: null,
    state: "reserved",
    base_sha: plan.base_sha,
    review_pr_number: reviewPr,
    head_sha: null,
    deadline_at: deadline,
    cancel_requested_at: null,
    nudges: 0,
    last_observation_id: null,
    result: null,
    error_class: null,
  };
  d.runs.push(run);
  d.batch?.open_runs.push(run);
  const payload = {
    launch_key,
    card_id: card.id,
    kind: fact.kind,
    attempt: fact.attempt,
    host_id: fact.host_id,
    runtime: fact.runtime,
    model: fact.model,
    effort: fact.effort,
    parent_run_id: fact.parent_run_id,
    agent_ref: fact.agent_ref,
    base_sha: plan.base_sha,
    findings: plan.findings,
  };
  const sendToAgent = fact.agent_ref !== null;
  d.outbox(sendToAgent ? "send" : "launch", `${sendToAgent ? "send" : "launch"}:${launch_key}`, payload, null, card.id,
    launch_key);
  if (fact.kind === "work" && d.stage === "up_next") d.stage = "working";
  if (d.membership !== null && d.membership.state === "queued") d.memberState(d.membership, "active");
  d.resolveBatchNeeds("granted", ["batch_stuck"]);
  return null;
}
