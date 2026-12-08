// Enumerations of the data model. Each list matches a CHECK constraint in the migrations (rule 18);
// test/db-enums.test.ts keeps both in step.

export const CARD_STAGES = ["up_next", "working", "review", "fix", "gate", "merge", "done", "dropped"] as const;
export type CardStage = (typeof CARD_STAGES)[number];
export const CLOSED_CARD_STAGES: readonly CardStage[] = ["done", "dropped"];

export const CARD_HOLDS = ["none", "owner", "blocked"] as const;
export type CardHold = (typeof CARD_HOLDS)[number];

export const CARD_SOURCES = ["github"] as const;
export type CardSource = (typeof CARD_SOURCES)[number];

export const CARD_SIZES = ["xs", "s", "m", "l", "xl"] as const;
export type CardSize = (typeof CARD_SIZES)[number];

export const CARD_RISKS = ["low", "medium", "high"] as const;
export type CardRisk = (typeof CARD_RISKS)[number];

export const CARD_TASK_TYPES = ["bug", "feature", "refactor", "docs", "test", "chore"] as const;
export type CardTaskType = (typeof CARD_TASK_TYPES)[number];

export const BATCH_STATES = ["draft", "running", "paused", "done", "stopped"] as const;
export type BatchState = (typeof BATCH_STATES)[number];
export const FINISHED_BATCH_STATES: readonly BatchState[] = ["done", "stopped"];

export const BATCH_CARD_STATES = ["queued", "active", "finished", "removed"] as const;
export type BatchCardState = (typeof BATCH_CARD_STATES)[number];

export const RUN_KINDS = ["work", "review", "fix", "gate", "merge", "triage"] as const;
export type RunKind = (typeof RUN_KINDS)[number];
/** Run kinds that hold a server slot while open (rule 7). */
export const SLOT_RUN_KINDS: readonly RunKind[] = ["work", "review", "fix", "gate"];

export const RUN_STATES = ["reserved", "starting", "running", "unknown", "succeeded", "failed", "cancelled"] as const;
export type RunState = (typeof RUN_STATES)[number];
export const OPEN_RUN_STATES: readonly RunState[] = ["reserved", "starting", "running", "unknown"];
export const CLOSED_RUN_STATES: readonly RunState[] = ["succeeded", "failed", "cancelled"];

export const WAITING_ON = ["agent", "slot", "dependency", "owner", "gate", "merge", "nothing"] as const;
export type WaitingOn = (typeof WAITING_ON)[number];

export const FINDING_SEVERITIES = ["blocker", "major", "minor", "nit"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const HOST_STATES = ["unknown", "online", "offline"] as const;
export type HostState = (typeof HOST_STATES)[number];

export const SLOT_ROLES = ["worker", "reviewer", "gate"] as const;
export type SlotRole = (typeof SLOT_ROLES)[number];

export const OUTBOX_KINDS = [
  "launch", "send", "cancel", "alert", "comment", "label", "merge", "settings_test", "review_summary", "review_approval",
] as const;
export type OutboxKind = (typeof OUTBOX_KINDS)[number];

export const OUTBOX_STATES = ["pending", "sending", "sent", "unknown", "failed", "cancelled"] as const;
export type OutboxState = (typeof OUTBOX_STATES)[number];

export function isOpenRunState(state: RunState): boolean {
  return OPEN_RUN_STATES.includes(state);
}
