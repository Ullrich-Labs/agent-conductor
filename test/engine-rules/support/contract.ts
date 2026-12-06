// Assumed TypeScript contract for the four pure engine functions described in docs/design/engine.md
// (sections 2, 3, 5, 6, 7, 8 and 9) and docs/design/data-model.md.
// Every ambiguity in the specification is recorded in ../AMBIGUITIES.md.

import type {
  BatchCardState,
  BatchState,
  CardHold,
  CardStage,
  FindingSeverity,
  HostState,
  OutboxKind,
  RunKind,
  RunState,
  SlotRole,
  WaitingOn,
} from "../../../src/db/index.ts";

export type ActiveRunKind = "work" | "review" | "fix";
export type ReviewVerdict = "approve" | "changes";
export type StartRefusedErrorClass = "transient" | "permanent";
export type ObservedRunStatus = "active" | "idle" | "errored" | "gone";
export type ObservedPrState = "open" | "merged" | "closed" | "missing";

export type NeedsOwnerKind =
  | "ready_to_merge"
  | "run_overdue"
  | "start_unclear"
  | "cancel_unclear"
  | "fix_not_published"
  | "pr_not_observed"
  | "review_head_churn"
  | "run_failed"
  | "attempts_used"
  | "fix_rounds_used"
  | "pr_closed"
  | "blocked"
  | "cannot_place"
  | "batch_stuck";

export type OwnerDecisionOption =
  | "merge_on_github"
  | "send_back"
  | "wait_longer"
  | "cancel_and_retry"
  | "cancel_and_hold"
  | "check_publication"
  | "rerun_fix"
  | "rerun_work"
  | "review_current_head"
  | "retry_review"
  | "look_again"
  | "confirm_gone"
  | "hold"
  | "treat_as_gone"
  | "retry"
  | "drop"
  | "one_more_attempt"
  | "one_more_round"
  | "continue_new_pr"
  | "remove_dependency"
  | "change_rules";

// Policy (section 8) ----------------------------------------------------------------------------------------

export interface RoutingTarget {
  readonly runtime: string;
  readonly model: string;
  readonly effort: string;
}

export interface Policy {
  readonly installationId: string;
  readonly deadlinesMs: {
    readonly reserved: number;
    readonly starting: number;
    readonly unknown: number;
    readonly cancel: number;
    readonly running: {
      readonly work: number;
      readonly review: number;
      readonly fix: number;
    };
  };
  readonly maxAttempts: number;
  readonly maxNudges: number;
  readonly maxFixRounds: number;
  readonly gateEnabled: boolean;
  readonly mergeMode: "owner" | "core";
  readonly reviewerOnOtherServer: boolean;
  readonly routing: {
    readonly work: RoutingTarget;
    readonly review: RoutingTarget;
    readonly fix: RoutingTarget;
  };
}

const MINUTE = 60_000;

export const DEFAULT_POLICY: Policy = {
  installationId: "inst-test",
  deadlinesMs: {
    reserved: 2 * MINUTE,
    starting: 2 * MINUTE,
    unknown: 10 * MINUTE,
    cancel: 5 * MINUTE,
    running: {
      work: 120 * MINUTE,
      review: 45 * MINUTE,
      fix: 60 * MINUTE,
    },
  },
  maxAttempts: 2,
  maxNudges: 1,
  maxFixRounds: 3,
  gateEnabled: false,
  mergeMode: "owner",
  reviewerOnOtherServer: true,
  routing: {
    work: { runtime: "rt-default", model: "model-work", effort: "high" },
    review: { runtime: "rt-default", model: "model-review", effort: "high" },
    fix: { runtime: "rt-default", model: "model-fix", effort: "medium" },
  },
};

export function makePolicy(overrides: Partial<Policy> = {}): Policy {
  return {
    ...DEFAULT_POLICY,
    ...overrides,
    deadlinesMs: {
      ...DEFAULT_POLICY.deadlinesMs,
      ...overrides.deadlinesMs,
      running: {
        ...DEFAULT_POLICY.deadlinesMs.running,
        ...overrides.deadlinesMs?.running,
      },
    },
    routing: {
      ...DEFAULT_POLICY.routing,
      ...overrides.routing,
    },
  };
}

// Views and scheduler snapshots (sections 2, 5, 6, 7) -------------------------------------------------------

export interface CardSnapshot {
  readonly id: number;
  readonly projectId: number;
  readonly stage: CardStage;
  readonly hold: CardHold;
  readonly holdReason: string | null;
  readonly prNumber: number | null;
  readonly headSha: string | null;
  readonly observedPr?: readonly [number, ObservedPrState, string | null] | null;
  readonly publication?: { readonly runId: number; readonly deadlineAt: number | null } | null;
  readonly ownerHeld?: 0 | 1;
  readonly orderKey: number;
  readonly closedAt: number | null;
}

export interface RunSnapshot {
  readonly id: number;
  readonly cardId: number;
  readonly kind: RunKind;
  readonly attempt: number;
  readonly parentRunId: number | null;
  readonly hostId: number | null;
  readonly slotId: number | null;
  readonly runtime: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly launchKey: string;
  readonly externalRef: string | null;
  readonly state: RunState;
  readonly baseSha: string | null;
  readonly headSha: string | null;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  readonly deadlineAt: number | null;
  readonly cancelRequestedAt: number | null;
  readonly nudges: number;
  readonly lastObservationId: string | null;
  readonly errorClass: string | null;
  readonly result?: unknown;
}

export interface FindingSnapshot {
  readonly id: number;
  readonly runId: number;
  readonly severity: FindingSeverity;
  readonly title: string;
  readonly location: string | null;
  readonly fixedByRunId: number | null;
}

export interface NeedsOwnerSnapshot {
  readonly runId?: number | null;
  readonly id: number;
  readonly cardId: number | null;
  readonly batchId: number | null;
  readonly kind: NeedsOwnerKind;
  readonly reason: string;
  readonly recommendedAction: OwnerDecisionOption | null;
  readonly options: readonly OwnerDecisionOption[];
  readonly openedAt: number;
  readonly resolvedAt: number | null;
}

export interface DependencySnapshot {
  readonly dependsOnCardId: number;
  readonly stage: CardStage;
}

export interface BatchMemberSnapshot {
  readonly batchCardId: number;
  readonly batchId: number;
  readonly cardId: number;
  readonly position: number;
  readonly state: BatchCardState;
  readonly hasOpenRun: boolean;
}

export interface BatchContext {
  readonly id: number;
  readonly projectId: number;
  readonly state: BatchState;
  readonly parallelLimit: number;
  readonly members: readonly BatchMemberSnapshot[];
  readonly openNeedsOwner: readonly NeedsOwnerSnapshot[];
}

export interface HostSnapshot {
  readonly id: number;
  readonly name: string;
  readonly enabled: boolean;
  readonly state: HostState;
}

export interface CardView {
  readonly card: CardSnapshot | null;
  readonly runs: readonly RunSnapshot[];
  readonly findings: readonly FindingSnapshot[];
  readonly openNeedsOwner: readonly NeedsOwnerSnapshot[];
  readonly dependencies: readonly DependencySnapshot[];
  readonly dependencyGraph?: ReadonlyMap<number, readonly number[]>;
  readonly membership: BatchMemberSnapshot | null;
  readonly batch: BatchContext | null;
  readonly host?: HostSnapshot | null;
  /** Extra attempts granted by owner decisions for the current step (per kind). */
  readonly extraAttempts?: Partial<Record<ActiveRunKind, number>>;
  /** Extra fix rounds granted by owner decisions. */
  readonly extraFixRounds?: number;
}

export interface SlotSnapshot {
  readonly slotId: number;
  readonly hostId: number;
  readonly hostName: string;
  readonly hostEnabled: boolean;
  readonly hostState: HostState;
  readonly role: SlotRole;
  readonly slotNo: number;
  readonly retiredAt: number | null;
  readonly leasedByRunId: number | null;
}

export interface BatchSnapshot {
  readonly id: number;
  readonly projectId: number;
  readonly state: BatchState;
  readonly parallelLimit: number;
  readonly openRunCount: number;
  readonly unfinishedCardCount: number;
  readonly hasOpenNeedsOwner: boolean;
  readonly members: readonly BatchMemberSnapshot[];
}

export interface DueRun {
  readonly runId: number;
  readonly cardId: number;
  readonly state: RunState;
  readonly deadlineAt: number | null;
}

// Wants (sections 2, 5, 6) ----------------------------------------------------------------------------------

export interface RunWant {
  readonly kind: "run";
  readonly cardId: number;
  readonly runKind: ActiveRunKind;
  readonly batchId: number | null;
  readonly batchState: BatchState | null;
  readonly cardHold: CardHold;
  readonly position: number;
  readonly orderKey: number;
  readonly attempt: number;
  readonly parentRunId: number | null;
  readonly excludedHostId: number | null;
  readonly preferredHostId: number | null;
  readonly agentAlive: boolean;
  readonly dependenciesDone: boolean;
  readonly waitingOn: WaitingOn;
}

export interface OwnerWant {
  readonly kind: "owner";
  readonly cardId: number;
  readonly batchId: number | null;
  readonly waitingOn: WaitingOn;
  readonly reason: string;
}

export interface NothingWant {
  readonly kind: "nothing";
  readonly cardId: number;
  readonly batchId: number | null;
  readonly waitingOn: WaitingOn;
  readonly reason: string;
}

export type Want = RunWant | OwnerWant | NothingWant;

// Facts (section 3) -----------------------------------------------------------------------------------------

export interface WorkReport {
  readonly kind: "work";
  readonly prNumber: number | null;
  readonly headSha: string | null;
  readonly summary: string;
}

export interface ReportFindingInput {
  readonly severity: FindingSeverity;
  readonly title: string;
  readonly location: string | null;
}

export interface ReviewReport {
  readonly kind: "review";
  readonly verdict: ReviewVerdict;
  readonly reviewedSha: string;
  readonly findings: readonly ReportFindingInput[];
}

export interface FixReport {
  readonly kind: "fix";
  readonly headSha: string;
  readonly addressedFindingIds: readonly number[];
}

export type RunReportPayload = WorkReport | ReviewReport | FixReport;

export interface StartSendingFact {
  readonly kind: "StartSending";
  readonly runId: number;
}

export interface StartConfirmedFact {
  readonly kind: "StartConfirmed";
  readonly runId: number;
  readonly externalRef: string;
}

export interface StartRefusedFact {
  readonly kind: "StartRefused";
  readonly runId: number;
  readonly errorClass: StartRefusedErrorClass;
  readonly reason?: string;
}

export interface StartUnclearFact {
  readonly kind: "StartUnclear";
  readonly runId: number;
  readonly reason?: string;
}

export interface LookupFoundFact {
  readonly kind: "LookupFound";
  readonly runId: number;
  readonly externalRef: string;
  readonly status: ObservedRunStatus;
}

export interface LookupNotFoundFact {
  readonly kind: "LookupNotFound";
  readonly runId: number;
}

export interface RunReportedFact {
  readonly kind: "RunReported";
  readonly launchKey: string;
  readonly result: RunReportPayload;
}

export interface RunObservedFact {
  readonly kind: "RunObserved";
  readonly runId: number;
  readonly status: ObservedRunStatus;
  readonly observationId?: string;
}

export interface CancelConfirmedFact {
  readonly kind: "CancelConfirmed";
  readonly runId: number;
}

export interface DeadlinePassedFact {
  readonly kind: "DeadlinePassed";
  readonly runId: number;
  readonly cardId: number;
  readonly deadlineAt: number;
}

export interface PullRequestObservedFact {
  readonly containsSha?: string;
  readonly kind: "PullRequestObserved";
  readonly cardId: number;
  readonly prNumber: number;
  readonly state: ObservedPrState;
  readonly headSha: string | null;
}

export interface TaskChangedFact {
  readonly kind: "TaskChanged";
  readonly cardId: number;
  readonly closed: boolean;
  readonly dependencies?: readonly number[];
}

export interface OwnerDecisionFact {
  readonly kind: "OwnerDecision";
  readonly needsOwnerId: number;
  readonly option: OwnerDecisionOption;
  readonly pullRequest?: { readonly number: number | null; readonly headSha: string | null };
  readonly note?: string;
  readonly dependencyCardId?: number;
  readonly userId?: number | null;
}

export type BatchCommandAction =
  | { readonly action: "start" }
  | { readonly action: "pause" }
  | { readonly action: "resume" }
  | { readonly action: "stop" }
  | { readonly action: "add_card"; readonly cardId: number; readonly position?: number }
  | { readonly action: "remove_card"; readonly cardId: number };

export type BatchCommandFact = {
  readonly kind: "BatchCommand";
  readonly batchId: number;
} & BatchCommandAction;

export interface HostChangedFact {
  readonly kind: "HostChanged";
  readonly hostId: number;
  readonly enabled: boolean;
}

export interface GrantedFact {
  readonly kind: "Granted";
  readonly cardId: number;
  readonly runKind: ActiveRunKind;
  readonly slotId: number;
  readonly hostId: number;
  readonly parentRunId: number | null;
  readonly attempt: number;
  readonly launchKey: string;
  readonly runtime: string;
  readonly model: string;
  readonly effort: string;
}

export interface CannotPlaceFact {
  readonly kind: "CannotPlace";
  readonly cardId: number;
  readonly runKind: ActiveRunKind;
  readonly reason: string;
}

export interface BatchStuckFact {
  readonly kind: "BatchStuck";
  readonly batchId: number;
  readonly reasons: readonly { readonly cardId: number; readonly reason: string }[];
}

export type Fact =
  | StartSendingFact
  | StartConfirmedFact
  | StartRefusedFact
  | StartUnclearFact
  | LookupFoundFact
  | LookupNotFoundFact
  | RunReportedFact
  | RunObservedFact
  | CancelConfirmedFact
  | DeadlinePassedFact
  | PullRequestObservedFact
  | { readonly kind: "PublicationDeadlinePassed"; readonly cardId: number; readonly runId: number; readonly deadlineAt: number }
  | { readonly kind: "ReleaseHold"; readonly cardId: number; readonly userId: number }
  | TaskChangedFact
  | OwnerDecisionFact
  | BatchCommandFact
  | HostChangedFact
  | GrantedFact
  | CannotPlaceFact
  | BatchStuckFact;

// Changes returned by apply (section 2) ---------------------------------------------------------------------

export interface ReserveRunChange {
  readonly kind: "reserve_run";
  readonly cardId: number;
  readonly runKind: ActiveRunKind;
  readonly attempt: number;
  readonly parentRunId: number | null;
  readonly hostId: number;
  readonly slotId: number;
  readonly runtime: string;
  readonly model: string;
  readonly effort: string;
  readonly launchKey: string;
  readonly baseSha: string | null;
  readonly deadlineAt: number;
  readonly cause: string;
}

export interface TransitionRunChange {
  readonly kind: "transition_run";
  readonly runId: number;
  readonly toState: RunState;
  readonly at: number;
  readonly cause: string;
  readonly externalRef?: string | null;
  readonly headSha?: string | null;
  readonly deadlineAt?: number | null;
  readonly result?: unknown;
  readonly errorClass?: string | null;
}

export interface UpdateRunChange {
  readonly kind: "update_run";
  readonly runId: number;
  readonly deadlineAt?: number | null;
  readonly cancelRequestedAt?: number | null;
  readonly externalRef?: string | null;
  readonly nudgeObservationId?: string | null;
  readonly errorClass?: string | null;
}

export interface MoveCardStageChange {
  readonly kind: "move_card_stage";
  readonly cardId: number;
  readonly toStage: CardStage;
  readonly waitingOn: WaitingOn;
  readonly at: number;
  readonly cause: string;
}

export interface SetCardHoldChange {
  readonly kind: "set_card_hold";
  readonly ownerHeld?: 0 | 1;
  readonly cardId: number;
  readonly hold: CardHold;
  readonly reason: string | null;
  readonly at: number;
}

export interface SetCardPullRequestChange {
  readonly kind: "set_card_pull_request";
  readonly cardId: number;
  readonly prNumber: number | null;
  readonly headSha: string | null;
}

export interface SetCardDependenciesChange {
  readonly kind: "set_card_dependencies";
  readonly cardId: number;
  readonly add?: readonly number[];
  readonly remove?: readonly number[];
}

export interface AddFindingChange {
  readonly kind: "add_finding";
  readonly runId: number;
  readonly severity: FindingSeverity;
  readonly title: string;
  readonly location: string | null;
}

export interface MarkFindingFixedChange {
  readonly kind: "mark_finding_fixed";
  readonly findingId: number;
  readonly fixedByRunId: number;
}

export interface OpenNeedsOwnerChange {
  readonly runId?: number | null;
  readonly kind: "open_needs_owner";
  readonly cardId: number | null;
  readonly batchId: number | null;
  readonly entryKind: NeedsOwnerKind;
  readonly reason: string;
  readonly recommendedAction: OwnerDecisionOption;
  readonly options: readonly OwnerDecisionOption[];
  readonly at: number;
}

export interface ResolveNeedsOwnerChange {
  readonly kind: "resolve_needs_owner";
  readonly needsOwnerId: number;
  readonly resolution: string;
  readonly resolvedBy: number | null;
  readonly at: number;
}

export interface EnqueueOutboxChange {
  readonly kind: "enqueue_outbox";
  readonly outboxKind: OutboxKind;
  readonly dedupeKey: string;
  readonly payload: unknown;
  readonly runId: number | null;
  readonly cardId: number | null;
  readonly nextAttemptAt: number | null;
}

export interface SetBatchStateChange {
  readonly kind: "set_batch_state";
  readonly batchId: number;
  readonly state: BatchState;
  readonly at: number;
}

export interface SetBatchCardStateChange {
  readonly kind: "set_batch_card_state";
  readonly batchCardId: number;
  readonly batchId: number;
  readonly cardId: number;
  readonly state: BatchCardState;
}

export interface AddBatchCardChange {
  readonly kind: "add_batch_card";
  readonly batchId: number;
  readonly cardId: number;
  readonly position?: number;
}

export interface SetHostEnabledChange {
  readonly kind: "set_host_enabled";
  readonly hostId: number;
  readonly enabled: boolean;
  readonly at: number;
}

export interface RecordExtraAllowanceChange {
  readonly kind: "record_extra_allowance";
  readonly cardId: number;
  readonly allowance: "attempt" | "fix_round";
  readonly runKind?: ActiveRunKind;
}

export type Change =
  | ReserveRunChange
  | TransitionRunChange
  | UpdateRunChange
  | MoveCardStageChange
  | SetCardHoldChange
  | SetCardPullRequestChange
  | { readonly kind: "observe_pull_request"; readonly cardId: number; readonly observedPr: NonNullable<CardSnapshot["observedPr"]> | null }
  | { readonly kind: "set_publication"; readonly cardId: number; readonly publication: CardSnapshot["publication"] }
  | SetCardDependenciesChange
  | AddFindingChange
  | MarkFindingFixedChange
  | OpenNeedsOwnerChange
  | ResolveNeedsOwnerChange
  | EnqueueOutboxChange
  | SetBatchStateChange
  | SetBatchCardStateChange
  | AddBatchCardChange
  | SetHostEnabledChange
  | RecordExtraAllowanceChange;

export interface ApplyResult {
  readonly changes: readonly Change[];
  readonly reason?: string;
}

export interface AssignResult {
  readonly grants: readonly GrantedFact[];
  readonly cannotPlace: readonly CannotPlaceFact[];
  readonly batchStuck: readonly BatchStuckFact[];
}

// Helper builders for concise tests -------------------------------------------------------------------------

export function makeLaunchKey(installationId: string, cardId: number, kind: RunKind, attempt: number): string {
  return `${installationId}:card-${cardId}:${kind}:${attempt}`;
}

export function makeCard(overrides: Partial<CardSnapshot> = {}): CardSnapshot {
  return {
    id: 1,
    projectId: 1,
    stage: "up_next",
    hold: "none",
    holdReason: null,
    prNumber: null,
    headSha: null,
    orderKey: 10,
    closedAt: null,
    observedPr: overrides.prNumber != null && overrides.headSha != null ? [overrides.prNumber, "open", overrides.headSha] : null,
    ...overrides,
  };
}

export function makeRun(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  const id = overrides.id ?? 1;
  const cardId = overrides.cardId ?? 1;
  const kind = overrides.kind ?? "work";
  const attempt = overrides.attempt ?? 1;
  const state = overrides.state ?? "running";
  const open = state === "reserved" || state === "starting" || state === "running" || state === "unknown";
  return {
    id,
    cardId,
    kind,
    attempt,
    parentRunId: null,
    hostId: 1,
    slotId: open ? 1 : null,
    runtime: "rt-default",
    model: "model-work",
    effort: "high",
    launchKey: makeLaunchKey(DEFAULT_POLICY.installationId, cardId, kind, attempt),
    externalRef: state === "running" ? `ext-${id}` : null,
    state,
    baseSha: "base-0",
    headSha: null,
    startedAt: state === "reserved" ? null : 1_000,
    endedAt: open ? null : 2_000,
    deadlineAt: open ? 10_000 : null,
    cancelRequestedAt: null,
    nudges: 0,
    lastObservationId: null,
    errorClass: null,
    ...overrides,
  };
}

export function makeSlot(overrides: Partial<SlotSnapshot> = {}): SlotSnapshot {
  return {
    slotId: 1,
    hostId: 1,
    hostName: "alpha",
    hostEnabled: true,
    hostState: "online",
    role: "worker",
    slotNo: 1,
    retiredAt: null,
    leasedByRunId: null,
    ...overrides,
  };
}

export function makeBatch(overrides: Partial<BatchSnapshot> = {}): BatchSnapshot {
  return {
    id: 1,
    projectId: 1,
    state: "running",
    parallelLimit: 2,
    openRunCount: 0,
    unfinishedCardCount: 1,
    hasOpenNeedsOwner: false,
    members: [],
    ...overrides,
  };
}

export function makeNeedsOwner(overrides: Partial<NeedsOwnerSnapshot> = {}): NeedsOwnerSnapshot {
  return {
    id: 1,
    cardId: 1,
    batchId: null,
    kind: "run_failed",
    reason: "agent errored",
    recommendedAction: "retry",
    options: ["retry", "hold", "drop"],
    openedAt: 1_000,
    resolvedAt: null,
    ...overrides,
  };
}

export function makeView(overrides: Partial<CardView> = {}): CardView {
  const card = overrides.card === undefined ? makeCard() : overrides.card;
  const cardId = card?.id ?? 1;
  const membership: BatchMemberSnapshot | null =
    overrides.membership === undefined
      ? card === null
        ? null
        : {
            batchCardId: 1,
            batchId: 1,
            cardId,
            position: 0,
            state: "queued",
            hasOpenRun: false,
          }
      : overrides.membership;
  const batch: BatchContext | null =
    overrides.batch === undefined
      ? membership === null
        ? null
        : {
            id: membership.batchId,
            projectId: card?.projectId ?? 1,
            state: "running",
            parallelLimit: 2,
            members: [membership],
            openNeedsOwner: [],
          }
      : overrides.batch;
  return {
    card,
    runs: [],
    findings: [],
    openNeedsOwner: [],
    dependencies: [],
    membership,
    batch,
    ...overrides,
  };
}

export function makeRunWant(overrides: Partial<RunWant> = {}): RunWant {
  return {
    kind: "run",
    cardId: 1,
    runKind: "work",
    batchId: 1,
    batchState: "running",
    cardHold: "none",
    position: 0,
    orderKey: 10,
    attempt: 1,
    parentRunId: null,
    excludedHostId: null,
    preferredHostId: null,
    agentAlive: false,
    dependenciesDone: true,
    waitingOn: "slot",
    ...overrides,
  };
}
