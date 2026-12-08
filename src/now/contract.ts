import type { TriageResult } from "../engine/triage.ts";

// The Now-screen contract: docs/design/now-screen-data.md, sections 2, 3.1 and 7.
// Task 9 (the server snapshot) owns these shapes as well; a change here is a change to the contract.

export type Ms = number;
export type Id = number;

export interface NowSnapshot {
  boot: string;
  seq: number;
  serverTime: Ms;
  timezone: string;
  dayStart: Ms;
  viewer: {
    role: "viewer" | "operator" | "admin";
    access: string;
  };
  policy: PolicyView;
  status: LiveStatus;
  projects: Project[];
  batches: Batch[];
  needs: Need[];
  cards: Card[];
  lanes: LaneMeta[];
  servers: Server[];
  activity: ActivityItem[];
  notices: null;
  suggestion: null;
}

export interface PolicyView {
  gate: "off" | "core";
  merge: "owner" | "core";
  maxFixRounds: number;
  maxAttempts: Record<RunKind, number>;
}

export interface LiveStatus {
  runtimes: { name: string; state: "connected" | "degraded" | "down"; checkedAt: Ms }[];
  serversReachable: number;
  serversEnabled: number;
  slots: Record<SlotRole, { busy: number; total: number }>;
}

export interface Project { id: Id; name: string; repo: string; url: string }

export type Lane = "up_next" | "working" | "review_fix" | "gate_merge" | "done_today";
export type Stage = "up_next" | "working" | "review" | "fix" | "gate" | "merge" | "done" | "dropped";
export type Hold = "none" | "owner" | "blocked";
export type Tone = "normal" | "warn" | "bad";

export interface Card {
  id: Id;
  projectId: Id;
  key: string;
  title: string;
  url: string;
  externalUrl: string | null;
  size: "S" | "M" | "L" | null;
  risk: "low" | "medium" | "high" | null;
  lane: Lane;
  stage: Stage;
  stageSince: Ms;
  sortKey: string;
  hold: Hold;
  holdReason: string | null;
  tone: Tone;
  needIds: Id[];
  batch: { id: Id; position: number } | null;
  ready: boolean;
  waiting: Waiting;
  run: RunView | null;
  rounds: { review: number; fix: number; maxFix: number };
  openFindings: Partial<Record<Severity, number>>;
  pr: { number: number; url: string; headSha: string } | null;
  outcome: "merged" | "dropped" | null;
  doneAt: Ms | null;
  startToEndMs: number | null;
  line: string;
  detail: CardDetail;
}

export type WaitingOn = "agent" | "slot" | "dependency" | "owner" | "gate" | "merge" | "nothing";

export interface Waiting {
  on: WaitingOn;
  reason: WaitReason;
  since: Ms;
  text: string;
  deadlineAt?: Ms;
}

export type WaitReason =
  | "none"
  | "gate_pending" | "merge_pending" | "merge_train"
  | "fix_publication"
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

export interface RunView {
  id: Id;
  kind: RunKind;
  attempt: number;
  state: RunState;
  server: { id: Id; name: string } | null;
  runtime: string;
  model: string;
  effort: string;
  startedAt: Ms | null;
  endedAt: Ms | null;
  deadlineAt: Ms | null;
  lastActiveAt: Ms | null;
  nudges: number;
  cancelRequestedAt: Ms | null;
  errorClass: string | null;
  agentUrl: string | null;
  verdict: "approve" | "changes" | null;
  reviewedSha: string | null;
  reviewPublications?: ReviewPublicationStatus[];
  triage?: TriageAdvice;
  tokensIn: number | null;
  tokensOut: number | null;
  cost: number | null;
  typicalMs: null;
}

export type TriageAdvice = TriageResult & { headSha: string };

export interface ReviewPublicationStatus {
  kind: "summary" | "approval";
  text: string;
}

export type RunKind = "work" | "review" | "fix" | "gate" | "merge" | "triage";
export type RunState = "reserved" | "starting" | "running" | "unknown" | "succeeded" | "failed" | "cancelled";
export type Severity = "blocker" | "major" | "minor" | "nit";

export interface CardDetail {
  firstStartedAt: Ms | null;
  happening: string;
  next: { kind: RunKind | "owner"; label: string; typicalMs: null }[];
  nextText: string;
  runs: (RunView & { findings: Finding[] })[];
  intervals: {
    stage: Stage;
    waitingOn: Waiting["on"];
    enteredAt: Ms;
    leftAt: Ms | null;
    typicalMs: null;
  }[];
  dependencies: { cardId: Id; key: string; title: string; url: string; stage: Stage; done: boolean }[];
  actions: CardAction[];
  similar: null;
}

export interface Finding {
  id: Id;
  severity: Severity;
  title: string;
  location: string | null;
  fixedByRunId: Id | null;
}

export interface CardAction {
  kind: "open_issue" | "open_pr" | "open_agent" | "remove_from_batch" | "release_hold";
  label: string;
  href: string | null;
  enabled: boolean;
  disabledText: string | null;
}

export type NeedKind =
  | "gate_failed" | "merge_wait" | "merge_conflict" | "train_stalled"
  | "ready_to_merge" | "run_overdue" | "start_unclear" | "cancel_unclear" | "run_failed" | "host_unhealthy"
  | "wait_overdue"
  | "fix_not_published" | "pr_not_observed" | "review_head_churn" | "attempts_used" | "fix_rounds_used" | "pr_closed" | "blocked" | "cannot_place" | "batch_stuck"
  | "awaiting_pr" | "task_closed" | "task_issue_access" | "delivery_unclear" | "label_delivery_unclear"
  | "report_application_failed" | "processing_failed";

export interface Need {
  id: Id;
  kind: NeedKind;
  cardId: Id | null;
  batchId: Id | null;
  openedAt: Ms;
  title: string;
  summary: string;
  triage?: TriageAdvice;
  pullRequest?: { number: number | null; headSha: string | null };
  options: NeedOption[];
  stuck: { cardId: Id; key: string; waiting: Waiting }[] | null;
}

export interface NeedOption {
  id: string;
  label: string;
  recommended: boolean;
  kind: "decide" | "link";
  href: string | null;
  needsNote: boolean;
  enabled: boolean;
}

export interface Batch {
  id: Id;
  projectId: Id;
  name: string;
  state: "draft" | "running" | "paused" | "done" | "stopped";
  parallelLimit: number;
  startedAt: Ms | null;
  finishedAt: Ms | null;
  counts: { cards: number; queued: number; active: number; finished: number; removed: number;
            merged: number; dropped: number };
  openRuns: number;
  needIds: Id[];
  commands: BatchCommandView[];
  forecast: null;
}

export interface BatchCommandView {
  command: "start" | "pause" | "resume" | "stop";
  enabled: boolean;
  disabledText: string | null;
}

export type SlotRole = "worker" | "reviewer" | "gate";

export interface Server {
  id: Id;
  name: string;
  enabled: boolean;
  state: "ok" | "unreachable" | "disabled";
  roles: SlotRole[];
  slots: {
    id: Id;
    role: SlotRole;
    slotNo: number;
    run: { runId: Id; cardId: Id; cardKey: string; kind: RunKind; state: RunState } | null;
  }[];
  free: Record<SlotRole, number>;
  line: string;
  metrics: null;
}

export interface LaneMeta {
  lane: Lane;
  title: string;
  subtitle: string;
  count: number;
  backlog: number | null;
  medianStartToEndMs: number | null;
}

export interface ActivityItem { id: Id; at: Ms; cardId: Id | null; text: string }

export type StreamMessage =
  | { type: "change"; boot: string; seq: number; at: Ms; ops: Op[] }
  | { type: "beat"; boot: string; seq: number; serverTime: Ms }
  | { type: "reload"; boot: string };

export type Op =
  | { op: "card.put"; card: Card }          | { op: "card.drop"; id: Id }
  | { op: "need.put"; need: Need }          | { op: "need.drop"; id: Id }
  | { op: "batch.put"; batch: Batch }       | { op: "batch.drop"; id: Id }
  | { op: "server.put"; server: Server }    | { op: "server.drop"; id: Id }
  | { op: "lanes.put"; lanes: LaneMeta[] }
  | { op: "status.put"; status: LiveStatus }
  | { op: "policy.put"; policy: PolicyView }
  | { op: "projects.put"; projects: Project[] }
  | { op: "day.put"; dayStart: Ms }
  | { op: "activity.add"; item: ActivityItem };

/** Lanes in board order (section 2.3: always five). */
export const LANE_ORDER: readonly Lane[] = ["up_next", "working", "review_fix", "gate_merge", "done_today"];

/** Run states that count as open (data model: at most one per card). */
export const OPEN_RUN_STATES: readonly RunState[] = ["reserved", "starting", "running", "unknown"];
