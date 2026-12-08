// Shapes of the engine core (docs/design/engine.md): the card view, facts, changes, wants, the scheduler's input
// and output, and the policy. Plain data only. Field names follow the database columns of docs/design/data-model.md
// so a loader can fill a view from rows without renaming.

import type {
  BatchCardState,
  BatchState,
  CardHold,
  CardStage,
  FindingSeverity,
  OutboxKind,
  RunKind,
  RunState,
  SlotRole,
  WaitingOn,
} from "../db/enums.ts";
import type { ReportedRoutingSettings, RuntimeRoutingSettings } from "../runtime/runtime.ts";

export type { BatchCardState, BatchState, CardHold, CardStage, FindingSeverity, OutboxKind, RunKind, RunState, SlotRole, WaitingOn };

export type Ms = number;
export type Id = number;

/** The run kinds slice 1 starts: work, review and fix. */
export type AgentKind = "work" | "review" | "fix";
export type DispatchKind = AgentKind | "triage";

// Policy ----------------------------------------------------------------------------------------------------

export interface Route {
  runtime: string;
  model: string;
  effort: string;
}

/** Settings the engine reads (engine.md section 8). Durations are milliseconds. */
export interface Policy {
  /** The installation's own id (setting `installation_id`), part of every launch key. */
  installation_id: string;
  deadlines: {
    reserved: Ms;
    starting: Ms;
    unknown: Ms;
    cancel: Ms;
    running: Record<AgentKind, Ms>;
  };
  /** Tries of one kind in the current step: since the card's last succeeded run that moved it (see engine-notes.md). */
  max_attempts: Record<AgentKind, number>;
  max_nudges: number;
  max_fix_rounds: number;
  gate: "off" | "core";
  merge: "owner" | "core";
  review_publication?: "summary" | "summary_and_approval";
  gate_triage?: boolean;
  routing: Record<AgentKind, Route>;
  /** A review never runs on the server of the card's latest work or fix run (scheduler rule 5). */
  reviewer_other_server: boolean;
}

// "Needs you" ------------------------------------------------------------------------------------------------

export type NeedKind =
  | "wait_overdue"
  | "ready_to_merge"
  | "gate_failed"
  | "merge_wait"
  | "merge_conflict"
  | "train_stalled"
  | "run_overdue"
  | "start_unclear"
  | "cancel_unclear"
  | "host_unhealthy"
  | "fix_not_published"
  | "pr_not_observed"
  | "review_head_churn"
  | "run_failed"
  | "attempts_used"
  | "fix_rounds_used"
  | "pr_closed"
  | "blocked"
  | "cannot_place"
  | "batch_stuck"
  | "awaiting_pr"
  | "task_closed"
  | "task_issue_access"
  | "delivery_unclear"
  | "label_delivery_unclear"
  | "report_application_failed"
  | "processing_failed";

// The card view ------------------------------------------------------------------------------------------------

export interface CardInfo {
  id: Id;
  project_id: Id;
  stage: CardStage;
  hold: CardHold;
  hold_reason: string | null;
  pr_number: number | null;
  head_sha: string | null;
  source_merged_at?: Ms | null;
  /** Task source observation encoded as [PR number, state, head]. */
  task_pull_request?: string | null;
  publication_run_id?: Id | null;
  publication_deadline_at?: Ms | null;
  /** Explicit owner hold, retained while a needs-you entry takes precedence. */
  owner_held?: 0 | 1;
  order_key: number;
  /** `waiting_on` of the card's open stage interval. */
  waiting_on: WaitingOn | null;
}

export interface RunInfo {
  id: Id;
  card_id: Id;
  kind: RunKind;
  attempt: number;
  parent_run_id: Id | null;
  host_id: Id | null;
  host_name?: string;
  /** The slot of the run's open lease, or null. */
  slot_id: Id | null;
  launch_key: string;
  external_ref: string | null;
  state: RunState;
  base_sha: string | null;
  review_pr_number?: number | null;
  head_sha: string | null;
  deadline_at: Ms | null;
  cancel_requested_at: Ms | null;
  /** A valid persisted report proves the run started. */
  start_report_received?: boolean;
  /** A permanently refused fix was an outbox send to its parent thread. */
  start_was_send?: boolean;
  nudges: number;
  last_observation_id: string | null;
  /**
   * Ids of every `RunObserved` already consumed for this run, `last_observation_id` among them: the rows of
   * `run_observation` (data-model.md rule 23, `listRunObservations`). The database stores one whenever a change
   * sets `last_observation_id`. A replayed observation changes nothing even after a newer one (E9). Absent: only
   * `last_observation_id` is known.
   */
  observation_ids?: readonly string[];
  /** Loaded for settings facts when the run has a routing context. */
  effective_settings?: readonly (ReportedRoutingSettings & { conflicting: 0 | 1 })[];
  /** What the agent reported (parsed `run.result`). */
  result: unknown;
  error_class: string | null;
}

export interface FindingInfo {
  id: Id;
  run_id: Id;
  severity: FindingSeverity;
  title: string;
  location: string | null;
  fixed_by_run_id: Id | null;
}

export interface NeedInfo {
  id: Id;
  card_id: Id | null;
  batch_id: Id | null;
  kind: NeedKind;
  /** Option ids, recommended first. */
  options: readonly string[];
  reason?: string;
  opened_at?: Ms;
  acknowledged_at?: Ms | null;
  resolved_at: Ms | null;
  resolution: string | null;
  /**
   * `needs_owner.run_id` (data-model.md rule 22): the run the entry is about. An owner grant ("retry", "one more",
   * "cancel and retry") counts for that run's kind, in that run's step only (E14). Null or absent: for every kind
   * and step.
   */
  run_id?: Id | null;
  /**
   * `needs_owner.dependency_ids` (data-model.md rule 21): for a `blocked` entry, the dropped dependencies it asks
   * about. "Remove the dependency" waives exactly these; one dropped later asks again. Absent: none.
   */
  dependency_ids?: readonly Id[] | null;
}

export interface DependencyInfo {
  /** The card depended on. */
  card_id: Id;
  stage: CardStage;
  awaiting_merge_ack?: boolean;
  /** `card_dependency.waived_at` is set (data-model.md rule 21): the owner removed it, it blocks nothing. */
  waived?: boolean;
}

export interface MemberInfo {
  /** The `batch_card` row. */
  id: Id;
  batch_id: Id;
  card_id: Id;
  position: number;
  state: BatchCardState;
}

/** An open run of a card that is queued or active in a batch. */
export interface BatchRunInfo {
  id: Id;
  card_id: Id;
  kind: RunKind;
  state: RunState;
  launch_key: string;
  deadline_at: Ms | null;
  cancel_requested_at: Ms | null;
  start_report_received?: boolean;
}

export interface BatchInfo {
  id: Id;
  project_id: Id;
  state: BatchState;
  parallel_limit: number;
  /** Memberships that are not removed. */
  members: readonly MemberInfo[];
  /** Open runs of the cards queued or active in the batch: the runs the parallel limit counts. */
  open_runs: readonly BatchRunInfo[];
  /** Entries of the batch itself (open and resolved). */
  needs: readonly NeedInfo[];
}

/**
 * Everything `apply` and `want` see. For a card fact: the card, all its runs, the findings of those runs, all its
 * "needs you" entries (open and resolved), the cards it depends on, its open membership and that batch. For a
 * batch fact (`BatchCommand`, `BatchStuck`): the batch, and for add or remove also the card.
 */
export interface View {
  card: CardInfo | null;
  runs: readonly RunInfo[];
  findings: readonly FindingInfo[];
  needs: readonly NeedInfo[];
  dependencies: readonly DependencyInfo[];
  /** The card's membership that is queued or active (data model rule 9: at most one). */
  membership: MemberInfo | null;
  /** The batch of that membership; for a batch fact, the batch the fact names. */
  batch: BatchInfo | null;
  /**
   * For `PullRequestObserved` and `RunReported`: another card of the same project that already stores the pull
   * request number the fact names (`number`, or the `pr_number` of a work report). The loop looks it up in the
   * same transaction before calling `apply`. Null or absent: no other card has it.
   */
  pr_owner_card_id?: Id | null;
  /** The current failed gate attempt, when it has a triage evidence packet. */
  gate_triage?: { gate_attempt_id: Id; pr_number: Id; head_sha: string; run_id: Id | null };
  core_merge?: boolean;
  /** Production queue preparation makes followers inherit the front card's wait. */
  queue_preparing?: boolean;
  merge_intent_open?: boolean;
  /** The card whose outstanding merge intent holds the project's merge train. */
  merge_intent_card_id?: Id;
}

// Facts ------------------------------------------------------------------------------------------------------------

export interface WorkResult {
  pr_number: number;
  head_sha: string;
  summary: string;
}

export interface ReportedFinding {
  severity: FindingSeverity;
  title: string;
  location?: string | null;
}

export interface ReviewResult {
  verdict: "approve" | "changes";
  reviewed_sha: string;
  findings: ReportedFinding[];
}

export interface FixResult {
  head_sha: string;
  /** Ids of the findings the fix addressed. */
  addressed: Id[];
}

export type RunResult = WorkResult | ReviewResult | FixResult;

/** The runtime boundary turns provisional absence into an unresolved lookup. `gone` is confirmed. */
export type ObservedStatus = "active" | "idle" | "errored" | "gone";

export interface StartSending { type: "StartSending"; run_id: Id }
export interface StartConfirmed { type: "StartConfirmed"; run_id: Id; external_ref: string }
export interface StartRefused { type: "StartRefused"; run_id: Id; error_class: "transient" | "permanent" | "resume_unavailable" }
export interface StartUnclear { type: "StartUnclear"; run_id: Id }
export interface LookupFound { type: "LookupFound"; run_id: Id; external_ref: string; status: ObservedStatus }
export interface LookupNotFound {
  type: "LookupNotFound";
  run_id: Id;
  /** A definitive refusal arrived after the start deadline. Preserve its retry classification. */
  refusal?: StartRefused["error_class"];
}
export interface RunReported {
  type: "RunReported";
  card_id: Id;
  launch_key: string;
  result: unknown;
  external_ref?: string;
  /** Set by report intake after recording the review findings with the result. */
  findings_recorded?: true;
}
export interface RunObserved { type: "RunObserved"; run_id: Id; observation_id: string; status: ObservedStatus; external_ref?: string }
export type RunSettingsFact = { run_id: Id; external_ref: string } & (
  | { type: "RunSettingsObserved"; effective: RuntimeRoutingSettings }
  | { type: "RunSettingsConflicted"; effective: ReportedRoutingSettings }
);
export interface OutboxLookupExhausted {
  type: "OutboxLookupExhausted";
  card_id: Id;
  outbox_id: Id;
  kind: "comment" | "nudge" | "cancel" | "label";
  label?: { repo: string; issue: number; name: string; present: boolean };
}
export interface ReminderRefused {
  type: "ReminderRefused";
  run_id: Id;
  outbox_id: Id;
  reason: "refused" | "attempts_exhausted" | "delivery_unclear";
}
export interface CancelConfirmed { type: "CancelConfirmed"; run_id: Id }
export interface DeadlinePassed { type: "DeadlinePassed"; run_id: Id; deadline_at: Ms }
export type PullRequestObserved = { type: "PullRequestObserved"; card_id: Id; number: number } & (
  | { state: "open" | "merged" | "closed"; head_sha: string; contains_sha?: string; fix_base_sha?: string; fix_ancestry_pending?: true; merged_at?: Ms }
  | { state: "missing"; head_sha: null }
);
export interface PublicationDeadlinePassed {
  type: "PublicationDeadlinePassed"; card_id: Id; run_id: Id; deadline_at: Ms;
}
export interface ReleaseHold { type: "ReleaseHold"; card_id: Id; user_id: Id }
export interface ConfirmedDefect { id: string; severity: FindingSeverity; foundAt: Ms }
export interface DefectFollowup {
  type: "DefectFollowup";
  card_id: Id;
  user_id: Id;
  confirmed_at: Ms;
  defects: ConfirmedDefect[];
}

export interface TaskChanged {
  type: "TaskChanged";
  card_id: Id;
  closed: boolean;
  /**
   * New dependencies, with the stage of the card depended on. `cycle` is set by the task source when the
   * dependency would close a cycle in the dependency graph; such a dependency is not stored.
   */
  dependencies?: { card_id: Id; stage: CardStage; cycle?: boolean }[];
}
export interface PullRequestSelection {
  number: number | null;
  headSha: string | null;
}

export interface OwnerDecision {
  type: "OwnerDecision";
  need_id: Id;
  option: string;
  pull_request?: PullRequestSelection;
  note?: string | null;
  user_id: Id | null;
}
export type TaskIssueAccessChanged = { type: "TaskIssueAccessChanged"; card_id: Id } & (
  | { status: "needs_owner"; reason: "not_found" | "forbidden"; observations: number; first_seen_at: Ms }
  | { status: "restored" | "removed" }
);
export interface BatchCommand {
  type: "BatchCommand";
  batch_id: Id;
  command: "start" | "pause" | "resume" | "stop" | "add" | "remove";
  /** For add and remove. */
  card_id?: Id;
}
export interface HostChanged { type: "HostChanged"; host_id: Id; enabled: boolean }
export interface Granted {
  type: "Granted";
  card_id: Id;
  batch_id: Id;
  kind: DispatchKind;
  gate_attempt_id?: Id;
  attempt: number;
  launch_key: string;
  parent_run_id: Id | null;
  host_id: Id;
  slot_id: Id;
  /** The existing agent a fix is sent to, or null for a new agent. */
  agent_ref: string | null;
  runtime: string;
  model: string;
  effort: string;
}
export interface CannotPlace {
  type: "CannotPlace";
  card_id: Id;
  kind: AgentKind;
  reason: "no_slot_of_role" | "only_excluded_server";
}
export interface BatchStuck {
  type: "BatchStuck";
  batch_id: Id;
  cards: { card_id: Id; reason: WaitReason }[];
}

export type ProcessingFailed = {
  type: "ProcessingFailed";
  item: "report" | "deadline" | "schedule" | "observation";
} & ({ card_id: Id } | { batch_id: Id });

export type PipelineEvent =
  | { state: "passed" | "candidate_ready" | "merge_resolved" | "train_resolved" | "gate_recovered" }
  | { state: "merged"; merged_at?: Ms }
  | { state: "changed"; review?: "current_head" | "confirm_head"; witnessed_head_sha?: string }
  | { state: "evidence_missing" | "retry_exhausted" }
  | { state: "failed" | "waiting" | "stalled" | "external" | "external_notice"; reason: string; merged_at?: Ms };

export type PipelineFact = { type: "CorePipeline"; card_id: Id } & PipelineEvent;

export type Fact =
  | PipelineFact
  | ProcessingFailed
  | { type: "ReportApplicationFailed"; run_id: Id }
  | { type: "ReportConfirmedStart"; run_id: Id; external_ref?: string }
  | StartSending
  | StartConfirmed
  | StartRefused
  | StartUnclear
  | LookupFound
  | LookupNotFound
  | RunReported
  | RunObserved
  | RunSettingsFact
  | CancelConfirmed
  | OutboxLookupExhausted
  | ReminderRefused
  | DeadlinePassed
  | PullRequestObserved
  | PublicationDeadlinePassed
  | ReleaseHold
  | DefectFollowup
  | TaskChanged
  | TaskIssueAccessChanged
  | OwnerDecision
  | BatchCommand
  | HostChanged
  | { type: "PlacementRestored" | "RefreshWait"; card_id: Id }
  | Granted
  | CannotPlace
  | BatchStuck;

export type FactType = Fact["type"];

// Changes ----------------------------------------------------------------------------------------------------------

/** Run fields `apply` may set besides the state. A closed run's deadline is cleared by the writer. */
export interface RunFields {
  external_ref?: string | null;
  head_sha?: string | null;
  deadline_at?: Ms | null;
  cancel_requested_at?: Ms | null;
  last_observation_id?: string | null;
  result?: unknown;
  error_class?: string | null;
}

/**
 * The closed list of changes `apply` returns, applied in order by the loop in one transaction. The loop writes the
 * log rows of each change (run transitions, card events) and, for every `need_open`, the cause event and the alert
 * outbox row (`alert:needs_owner:<id>`).
 */
export type Change =
  | (Omit<DefectFollowup, "type"> & { type: "defect_followup"; window_start: Ms; window_end: Ms })
  | {
      /** A new run in `reserved`, its slot lease and nothing else; the start request is a separate `outbox`. */
      type: "run_reserve";
      card_id: Id;
      kind: DispatchKind;
      gate_attempt_id?: Id;
      attempt: number;
      launch_key: string;
      parent_run_id: Id | null;
      host_id: Id;
      slot_id: Id;
      runtime: string;
      model: string;
      effort: string;
      base_sha: string | null;
      review_pr_number?: number | null;
      deadline_at: Ms;
      at: Ms;
    }
  | {
      /** Closing (succeeded, failed, cancelled) sets the end time, clears the deadline and releases the lease. */
      type: "run_state";
      run_id: Id;
      from: RunState;
      to: RunState;
      at: Ms;
      cause: string;
      patch: RunFields;
    }
  | { type: "run_set"; run_id: Id; patch: RunFields }
  | (Omit<RunSettingsFact, "type" | "effective"> & { type: "run_effective_settings"; effective: ReportedRoutingSettings; conflicting: 0 | 1 })
  | { type: "run_nudge"; run_id: Id; observation_id: string }
  | { type: "cancel_retry"; run_id: Id }
  | { type: "card_stage"; card_id: Id; from: CardStage; to: CardStage; waiting_on: WaitingOn; at: Ms; cause: string; source_merged_at?: Ms }
  | { type: "card_waiting"; card_id: Id; waiting_on: WaitingOn; at: Ms }
  | { type: "card_hold"; card_id: Id; hold: CardHold; reason: string | null; owner_held?: 0 | 1; at: Ms }
  | { type: "gate_review"; card_id: Id; review_run_id: Id; pr_number: number; head_sha: string }
  | { type: "core_retry"; card_id: Id; kind: "gate_failed" | "merge_wait" | "train_stalled"; at: Ms }
  | { type: "card_pr"; card_id: Id; pr_number: number | null; head_sha: string | null }
  | { type: "card_pr_observed"; card_id: Id; observation: string | null }
  | { type: "card_publication"; card_id: Id; run_id: Id | null; deadline_at: Ms | null }
  | { type: "dependency_add"; card_id: Id; depends_on_card_id: Id; at: Ms }
  /** Sets `card_dependency.waived_at` (rule 21): the owner removed a dropped dependency. */
  | { type: "dependency_waive"; card_id: Id; depends_on_card_id: Id; at: Ms }
  | { type: "finding_add"; run_id: Id; severity: FindingSeverity; title: string; location: string | null; at: Ms }
  | { type: "finding_fixed"; finding_id: Id; fix_run_id: Id }
  | {
      type: "need_open";
      /** A local, negative id for this entry within the list. */
      ref: number;
      card_id: Id | null;
      batch_id: Id | null;
      kind: NeedKind;
      reason: string;
      options: string[];
      /** `needs_owner.run_id`: the run the entry is about (see `NeedInfo`). */
      run_id?: Id;
      /** `needs_owner.dependency_ids`: the dropped dependencies a `blocked` entry asks about (see `NeedInfo`). */
      dependency_ids?: Id[];
      outbox_id?: Id;
      at: Ms;
    }
  | { type: "need_acknowledge"; need_id: Id; at: Ms }
  | { type: "need_resolve"; need_id: Id; resolution: string; resolved_by: Id | null; at: Ms; owner_decision?: true }
  | {
      type: "outbox";
      kind: OutboxKind;
      dedupe_key: string;
      payload: unknown;
      /** The run, or null when the run is reserved in the same list; then `launch_key` names it. */
      run_id: Id | null;
      launch_key: string | null;
      card_id: Id | null;
      at: Ms;
    }
  | { type: "batch_state"; batch_id: Id; from: BatchState; to: BatchState; at: Ms }
  | { type: "member_add"; batch_id: Id; card_id: Id; position: number; at: Ms }
  | { type: "member_state"; member_id: Id; batch_id: Id; card_id: Id; from: BatchCardState; to: BatchCardState };

export type ChangeType = Change["type"];

/** Why a fact changed nothing. */
export type NoChangeReason =
  | "unchanged"
  | "duplicate"
  | "late"
  | "superseded"
  | "unknown_run"
  | "unknown_launch_key"
  | "wrong_card"
  | "not_sent"
  | "wrong_state"
  | "invalid"
  | "card_final"
  | "no_card"
  | "unknown_need"
  | "resolved"
  | "invalid_option"
  | "pull_request_changed"
  | "pull_request_head_unavailable"
  | "link_option"
  | "batch_mismatch"
  | "batch_finished"
  | "empty_batch"
  | "already_member"
  | "in_other_batch"
  | "not_member"
  | "open_run"
  | "other_project"
  | "not_wanted"
  | "no_cancel_requested"
  | "card_has_open_run"
  | "pr_conflict";

export interface ApplyResult {
  changes: Change[];
  /** `applied` when `changes` is not empty; otherwise why nothing changed. */
  reason: "applied" | NoChangeReason;
}

// Wants -------------------------------------------------------------------------------------------------------------

/** Why a card waits; the list of docs/design/now-screen-data.md section 2.1. */
export type WaitReason =
  | "none"
  | "fix_publication"
  | "gate_pending"
  | "merge_pending"
  | "merge_train"
  | "work_publication"
  | "pr_unobserved"
  | "agent_working"
  | "run_starting"
  | "run_unclear"
  | "cancel_pending"
  | "not_in_batch"
  | "batch_draft"
  | "batch_paused"
  | "batch_limit"
  | "no_free_slot"
  | "reviewer_server_excluded"
  | "fix_server_busy"
  | "dependency_open"
  | "owner_decision"
  | "held";

/** The run a want asks for. */
export interface RunPlan {
  kind: DispatchKind;
  gate_attempt_id?: Id;
  attempt: number;
  launch_key: string;
  parent_run_id: Id | null;
  base_sha: string | null;
  /** A fix goes to the worker's agent on this server, if the server is enabled and has worker slots. */
  agent_host_id: Id | null;
  agent_ref: string | null;
  /** A review must not run on this server. */
  exclude_host_id: Id | null;
  /** A retry prefers another server than the one of the failed or cancelled try before it (section 4). */
  avoid_host_id?: Id | null;
  /** Open findings a fix gets. */
  findings: Id[];
}

export interface Want {
  card_id: Id | null;
  batch_id: Id | null;
  position: number | null;
  order_key: number;
  /** What the card needs next. */
  need: DispatchKind | "owner" | "nothing";
  /** Why it waits, or null when only the scheduler stands between the card and a run. */
  blocked: WaitReason | null;
  /** `stage_interval.waiting_on` for this want. */
  on: WaitingOn;
  /** Set when `need` is a run kind. */
  run: RunPlan | null;
}

// Scheduler -------------------------------------------------------------------------------------------------------

/** A slot that is not retired. */
export interface SlotInfo {
  id: Id;
  host_id: Id;
  host_name: string;
  host_enabled: boolean;
  role: SlotRole;
  /** The run holding its open lease, or null when free. */
  run_id: Id | null;
}

export interface BatchLoad {
  id: Id;
  state: BatchState;
  parallel_limit: number;
  /** Open runs of the cards queued or active in the batch, any kind, any open state. */
  open_runs: number;
  /** Memberships that are queued or active. */
  unfinished: number;
  /** Open entries on the batch itself or on any of its queued or active cards. */
  open_needs: number;
}

export interface AssignResult {
  grants: Granted[];
  impossible: CannotPlace[];
  stuck: BatchStuck[];
  /** Why each want that got no grant waits (for `waiting_on` and the screens). */
  waits: { card_id: Id; reason: WaitReason; on: WaitingOn }[];
}

/** What `due` needs of an open run. */
export interface DueRun {
  id: Id;
  state: RunState;
  deadline_at: Ms | null;
}
