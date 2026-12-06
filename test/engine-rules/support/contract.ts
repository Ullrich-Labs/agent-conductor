// Assumed TypeScript contract for the four pure engine functions described in docs/design/engine.md
// (sections 2, 3, 5, 6, 7, 8 and 9) and docs/design/data-model.md.
// Every ambiguity in the specification is recorded in ../AMBIGUITIES.md.

import type { RunKind } from "../../../src/db/index.ts";
import type {
  BatchContext, BatchMemberSnapshot, BatchSnapshot, CardSnapshot, CardView, NeedsOwnerSnapshot, Policy,
  RunSnapshot, RunWant, SlotSnapshot,
} from "../../../src/engine/contract-types.ts";
export type * from "../../../src/engine/contract-types.ts";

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
