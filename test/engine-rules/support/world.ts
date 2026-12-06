// In-memory world model, state folder, rule checkers (E1..E19), and seeded random step driver
// for the independent engine rule tests.

import assert from "node:assert/strict";
import { apply, assign, due, want } from "./adapter.ts";
import {
  isOpenRunState,
  SLOT_RUN_KINDS,
  type BatchCardState,
  type BatchState,
  type CardStage,
  type OutboxKind,
  type RunState,
  type SlotRole,
} from "../../../src/db/index.ts";
import {
  DEFAULT_POLICY,
  type ActiveRunKind,
  type ApplyResult,
  type AssignResult,
  type BatchContext,
  type BatchMemberSnapshot,
  type BatchSnapshot,
  type CardSnapshot,
  type CardView,
  type Change,
  type DependencySnapshot,
  type DueRun,
  type Fact,
  type FindingSnapshot,
  type GrantedFact,
  type HostSnapshot,
  type NeedsOwnerSnapshot,
  type OwnerDecisionOption,
  type Policy,
  type RunSnapshot,
  type RunWant,
  type SlotSnapshot,
  type Want,
} from "./contract.ts";
import type { Rng } from "./prng.ts";

export interface LeaseRecord {
  readonly slotId: number;
  readonly runId: number;
  released: boolean;
}

export interface BatchRecord {
  id: number;
  projectId: number;
  state: BatchState;
  parallelLimit: number;
}

export interface BatchCardRecord {
  batchCardId: number;
  batchId: number;
  cardId: number;
  position: number;
  state: BatchCardState;
}

export interface OutboxRecord {
  readonly outboxKind: OutboxKind;
  readonly dedupeKey: string;
  readonly payload: unknown;
  readonly runId: number | null;
  readonly cardId: number | null;
  readonly nextAttemptAt: number | null;
}

export interface World {
  cards: Map<number, CardSnapshot>;
  runs: Map<number, RunSnapshot>;
  findings: Map<number, FindingSnapshot>;
  needsOwner: Map<number, NeedsOwnerSnapshot>;
  dependencies: Map<number, number[]>;
  batches: Map<number, BatchRecord>;
  batchCards: Map<number, BatchCardRecord>;
  hosts: Map<number, HostSnapshot>;
  slots: Map<number, SlotSnapshot>;
  leases: LeaseRecord[];
  outbox: OutboxRecord[];
  extraAttempts: Map<number, Partial<Record<ActiveRunKind, number>>>;
  extraFixRounds: Map<number, number>;
  /** Records whether an owner ever granted an extra attempt or round for a card (for E14). */
  ownerGrantedExtra: Set<number>;
  nextRunId: number;
  nextFindingId: number;
  nextNeedsOwnerId: number;
  nextBatchCardId: number;
  nextSeq: number;
}

export interface WorldSetup {
  readonly cardCount: number;
  readonly hosts: readonly { readonly name: string; readonly enabled?: boolean; readonly workerSlots: number; readonly reviewerSlots: number }[];
  readonly batches: readonly { readonly parallelLimit: number; readonly state: BatchState; readonly cardIds: readonly number[] }[];
  readonly dependencies?: readonly (readonly [number, number])[];
}

export function createWorld(setup: WorldSetup): World {
  const world: World = {
    cards: new Map(),
    runs: new Map(),
    findings: new Map(),
    needsOwner: new Map(),
    dependencies: new Map(),
    batches: new Map(),
    batchCards: new Map(),
    hosts: new Map(),
    slots: new Map(),
    leases: [],
    outbox: [],
    extraAttempts: new Map(),
    extraFixRounds: new Map(),
    ownerGrantedExtra: new Set(),
    nextRunId: 1,
    nextFindingId: 1,
    nextNeedsOwnerId: 1,
    nextBatchCardId: 1,
    nextSeq: 1,
  };

  for (let cardId = 1; cardId <= setup.cardCount; cardId++) {
    world.cards.set(cardId, {
      id: cardId,
      projectId: 1,
      stage: "up_next",
      hold: "none",
      holdReason: null,
      prNumber: null,
      headSha: null,
      orderKey: cardId * 10,
      closedAt: null,
    });
    world.dependencies.set(cardId, []);
  }

  for (const [cardId, dependsOn] of setup.dependencies ?? []) {
    const list = world.dependencies.get(cardId) ?? [];
    if (!list.includes(dependsOn)) list.push(dependsOn);
    world.dependencies.set(cardId, list);
  }

  let nextSlotId = 1;
  setup.hosts.forEach((hostDef, index) => {
    const hostId = index + 1;
    const enabled = hostDef.enabled ?? true;
    world.hosts.set(hostId, { id: hostId, name: hostDef.name, enabled, state: "online" });
    for (let s = 1; s <= hostDef.workerSlots; s++) {
      world.slots.set(nextSlotId, {
        slotId: nextSlotId,
        hostId,
        hostName: hostDef.name,
        hostEnabled: enabled,
        hostState: "online",
        role: "worker",
        slotNo: s,
        retiredAt: null,
        leasedByRunId: null,
      });
      nextSlotId++;
    }
    for (let s = 1; s <= hostDef.reviewerSlots; s++) {
      world.slots.set(nextSlotId, {
        slotId: nextSlotId,
        hostId,
        hostName: hostDef.name,
        hostEnabled: enabled,
        hostState: "online",
        role: "reviewer",
        slotNo: s,
        retiredAt: null,
        leasedByRunId: null,
      });
      nextSlotId++;
    }
  });

  setup.batches.forEach((batchDef, index) => {
    const batchId = index + 1;
    world.batches.set(batchId, {
      id: batchId,
      projectId: 1,
      state: batchDef.state,
      parallelLimit: batchDef.parallelLimit,
    });
    batchDef.cardIds.forEach((cardId, position) => {
      const batchCardId = world.nextBatchCardId++;
      world.batchCards.set(batchCardId, {
        batchCardId,
        batchId,
        cardId,
        position,
        state: "queued",
      });
    });
  });

  return world;
}

export function cloneWorld(world: World): World {
  return {
    cards: new Map([...world.cards.entries()].map(([k, v]) => [k, { ...v }])),
    runs: new Map([...world.runs.entries()].map(([k, v]) => [k, { ...v }])),
    findings: new Map([...world.findings.entries()].map(([k, v]) => [k, { ...v }])),
    needsOwner: new Map([...world.needsOwner.entries()].map(([k, v]) => [k, { ...v, options: [...v.options] }])),
    dependencies: new Map([...world.dependencies.entries()].map(([k, v]) => [k, [...v]])),
    batches: new Map([...world.batches.entries()].map(([k, v]) => [k, { ...v }])),
    batchCards: new Map([...world.batchCards.entries()].map(([k, v]) => [k, { ...v }])),
    hosts: new Map([...world.hosts.entries()].map(([k, v]) => [k, { ...v }])),
    slots: new Map([...world.slots.entries()].map(([k, v]) => [k, { ...v }])),
    leases: world.leases.map((l) => ({ ...l })),
    outbox: world.outbox.map((o) => ({ ...o })),
    extraAttempts: new Map([...world.extraAttempts.entries()].map(([k, v]) => [k, { ...v }])),
    extraFixRounds: new Map(world.extraFixRounds),
    ownerGrantedExtra: new Set(world.ownerGrantedExtra),
    nextRunId: world.nextRunId,
    nextFindingId: world.nextFindingId,
    nextNeedsOwnerId: world.nextNeedsOwnerId,
    nextBatchCardId: world.nextBatchCardId,
    nextSeq: world.nextSeq,
  };
}

// Queries over World ----------------------------------------------------------------------------------------

export function openRunsForCard(world: World, cardId: number): RunSnapshot[] {
  return [...world.runs.values()].filter((r) => r.cardId === cardId && isOpenRunState(r.state));
}

export function openMembershipForCard(world: World, cardId: number): BatchCardRecord | null {
  for (const bc of world.batchCards.values()) {
    if (bc.cardId === cardId && (bc.state === "queued" || bc.state === "active")) return bc;
  }
  return null;
}

export function openNeedsOwnerForCard(world: World, cardId: number): NeedsOwnerSnapshot[] {
  return [...world.needsOwner.values()].filter((e) => e.cardId === cardId && e.resolvedAt === null);
}

export function resolvedNeedsOwnerForCard(world: World, cardId: number): NeedsOwnerSnapshot[] {
  return [...world.needsOwner.values()].filter((e) => e.cardId === cardId && e.resolvedAt !== null);
}

export function resolvedNeedsOwnerForBatch(world: World, batchId: number): NeedsOwnerSnapshot[] {
  return [...world.needsOwner.values()].filter((e) => e.batchId === batchId && e.resolvedAt !== null);
}

export function openNeedsOwnerForBatch(world: World, batchId: number): NeedsOwnerSnapshot[] {
  return [...world.needsOwner.values()].filter((e) => e.batchId === batchId && e.resolvedAt === null);
}

export function openRunsForBatch(world: World, batchId: number): RunSnapshot[] {
  const memberCards = new Set(
    [...world.batchCards.values()]
      .filter((bc) => bc.batchId === batchId && bc.state !== "removed")
      .map((bc) => bc.cardId),
  );
  return [...world.runs.values()].filter((r) => memberCards.has(r.cardId) && isOpenRunState(r.state));
}

export function latestWorkOrFixHostId(runs: readonly RunSnapshot[]): number | null {
  const eligible = runs
    .filter((r) => (r.kind === "work" || r.kind === "fix") && r.state === "succeeded" && r.hostId !== null)
    .sort((a, b) => a.id - b.id);
  const last = eligible.at(-1);
  if (last !== undefined) return last.hostId;
  // Fallback if only an active/non-refused work/fix exists with a host.
  const anyStarted = runs
    .filter((r) => (r.kind === "work" || r.kind === "fix") && r.hostId !== null && r.startedAt !== null)
    .sort((a, b) => a.id - b.id);
  return anyStarted.at(-1)?.hostId ?? null;
}

export function buildBatchContext(world: World, batchId: number): BatchContext {
  const batch = world.batches.get(batchId);
  if (batch === undefined) throw new Error(`batch ${batchId} does not exist`);
  const members: BatchMemberSnapshot[] = [...world.batchCards.values()]
    .filter((bc) => bc.batchId === batchId)
    .sort((a, b) => a.position - b.position || a.batchCardId - b.batchCardId)
    .map((bc) => ({
      batchCardId: bc.batchCardId,
      batchId: bc.batchId,
      cardId: bc.cardId,
      position: bc.position,
      state: bc.state,
      hasOpenRun: openRunsForCard(world, bc.cardId).length > 0,
    }));
  return {
    id: batch.id,
    projectId: batch.projectId,
    state: batch.state,
    parallelLimit: batch.parallelLimit,
    members,
    openNeedsOwner: openNeedsOwnerForBatch(world, batchId),
    resolvedNeedsOwner: resolvedNeedsOwnerForBatch(world, batchId).sort((a, b) => a.id - b.id),
    openRuns: openRunsForBatch(world, batchId).sort((a, b) => a.id - b.id),
  };
}

export function buildCardView(world: World, cardId: number): CardView {
  const card = world.cards.get(cardId);
  if (card === undefined) throw new Error(`card ${cardId} does not exist`);
  const runs = [...world.runs.values()].filter((r) => r.cardId === cardId).sort((a, b) => a.id - b.id);
  const runIds = new Set(runs.map((r) => r.id));
  const findings = [...world.findings.values()]
    .filter((f) => runIds.has(f.runId))
    .sort((a, b) => a.id - b.id);
  const openNeedsOwner = openNeedsOwnerForCard(world, cardId).sort((a, b) => a.id - b.id);
  const depIds = world.dependencies.get(cardId) ?? [];
  const dependencies: DependencySnapshot[] = depIds
    .map((depId) => {
      const target = world.cards.get(depId);
      return { dependsOnCardId: depId, stage: target?.stage ?? "up_next" };
    })
    .sort((a, b) => a.dependsOnCardId - b.dependsOnCardId);

  const mem = openMembershipForCard(world, cardId);
  const membership: BatchMemberSnapshot | null =
    mem === null
      ? null
      : {
          batchCardId: mem.batchCardId,
          batchId: mem.batchId,
          cardId: mem.cardId,
          position: mem.position,
          state: mem.state,
          hasOpenRun: openRunsForCard(world, cardId).length > 0,
        };
  const batch = membership === null ? null : buildBatchContext(world, membership.batchId);

  return {
    card: { ...card },
    runs,
    findings,
    openNeedsOwner,
    resolvedNeedsOwner: resolvedNeedsOwnerForCard(world, cardId).sort((a, b) => a.id - b.id),
    dependencies,
    dependencyGraph: world.dependencies,
    membership,
    batch,
    extraAttempts: world.extraAttempts.get(cardId),
    extraFixRounds: world.extraFixRounds.get(cardId),
  };
}

export function buildBatchView(world: World, batchId: number, cardId?: number): CardView {
  if (cardId !== undefined && world.cards.has(cardId)) {
    const cardView = buildCardView(world, cardId);
    return {
      ...cardView,
      batch: buildBatchContext(world, batchId),
    };
  }
  return {
    card: null,
    runs: [],
    findings: [],
    openNeedsOwner: openNeedsOwnerForBatch(world, batchId),
    resolvedNeedsOwner: resolvedNeedsOwnerForBatch(world, batchId).sort((a, b) => a.id - b.id),
    dependencies: [],
    dependencyGraph: world.dependencies,
    membership: null,
    batch: buildBatchContext(world, batchId),
  };
}

export function buildHostView(world: World, hostId: number): CardView {
  return {
    card: null,
    runs: [],
    findings: [],
    openNeedsOwner: [],
    dependencies: [],
    membership: null,
    batch: null,
    host: world.hosts.get(hostId) ?? null,
  };
}

export function buildSlotSnapshots(world: World): SlotSnapshot[] {
  const activeLeaseBySlot = new Map<number, number>();
  for (const lease of world.leases) {
    if (!lease.released) activeLeaseBySlot.set(lease.slotId, lease.runId);
  }
  return [...world.slots.values()]
    .sort((a, b) => a.slotId - b.slotId)
    .map((s) => {
      const host = world.hosts.get(s.hostId);
      return {
        ...s,
        hostEnabled: host?.enabled ?? s.hostEnabled,
        hostState: host?.state ?? s.hostState,
        leasedByRunId: activeLeaseBySlot.get(s.slotId) ?? null,
      };
    });
}

export function buildBatchSnapshots(world: World): BatchSnapshot[] {
  return [...world.batches.values()]
    .sort((a, b) => a.id - b.id)
    .map((b) => {
      const ctx = buildBatchContext(world, b.id);
      const unfinishedMembers = ctx.members.filter((m) => m.state === "queued" || m.state === "active");
      const openRunCount = openRunsForBatch(world, b.id).length;
      const anyCardNeedsOwner = unfinishedMembers.some((m) => openNeedsOwnerForCard(world, m.cardId).length > 0);
      return {
        id: b.id,
        projectId: b.projectId,
        state: b.state,
        parallelLimit: b.parallelLimit,
        openRunCount,
        unfinishedCardCount: unfinishedMembers.length,
        hasOpenNeedsOwner: ctx.openNeedsOwner.length > 0 || anyCardNeedsOwner,
        members: ctx.members,
      };
    });
}

export function buildDueRuns(world: World): DueRun[] {
  return [...world.runs.values()]
    .filter((r) => isOpenRunState(r.state))
    .sort((a, b) => a.id - b.id)
    .map((r) => ({ runId: r.id, cardId: r.cardId, state: r.state, deadlineAt: r.deadlineAt }));
}

// Folding changes into World --------------------------------------------------------------------------------

export interface FoldMeta {
  readonly createdRunIds: number[];
  readonly createdNeedsOwnerIds: number[];
  readonly createdFindingIds: number[];
}

export function foldChanges(world: World, changes: readonly Change[], now: number): FoldMeta {
  const meta: FoldMeta = { createdRunIds: [], createdNeedsOwnerIds: [], createdFindingIds: [] };
  for (const change of changes) {
    switch (change.kind) {
      case "reserve_run": {
        const id = world.nextRunId++;
        const run: RunSnapshot = {
          id,
          cardId: change.cardId,
          kind: change.runKind,
          attempt: change.attempt,
          parentRunId: change.parentRunId,
          hostId: change.hostId,
          slotId: change.slotId,
          runtime: change.runtime,
          model: change.model,
          effort: change.effort,
          launchKey: change.launchKey,
          externalRef: null,
          state: "reserved",
          baseSha: change.baseSha,
          headSha: null,
          startedAt: null,
          endedAt: null,
          deadlineAt: change.deadlineAt,
          cancelRequestedAt: null,
          nudges: 0,
          lastObservationId: null,
          errorClass: null,
        };
        world.runs.set(id, run);
        world.leases.push({ slotId: change.slotId, runId: id, released: false });
        meta.createdRunIds.push(id);
        break;
      }
      case "transition_run": {
        const existing = world.runs.get(change.runId);
        if (existing === undefined) {
          throw new Error(`transition_run referenced unknown run ${change.runId}`);
        }
        const closing = !isOpenRunState(change.toState);
        const starting = isOpenRunState(change.toState) && change.toState !== "reserved";
        const startedAt = starting ? (existing.startedAt ?? change.at) : existing.startedAt;
        const endedAt = closing ? Math.max(change.at, startedAt ?? change.at) : null;
        const next: RunSnapshot = {
          ...existing,
          state: change.toState,
          startedAt,
          endedAt,
          deadlineAt: closing ? null : (change.deadlineAt !== undefined ? change.deadlineAt : existing.deadlineAt),
          externalRef: change.externalRef !== undefined ? change.externalRef : existing.externalRef,
          headSha: change.headSha !== undefined ? change.headSha : existing.headSha,
          errorClass: change.errorClass !== undefined ? change.errorClass : existing.errorClass,
          lastObservationId:
            change.lastObservationId !== undefined ? change.lastObservationId : existing.lastObservationId,
          slotId: closing ? null : existing.slotId,
        };
        world.runs.set(existing.id, next);
        if (closing) {
          for (const lease of world.leases) {
            if (lease.runId === existing.id && !lease.released) lease.released = true;
          }
        }
        break;
      }
      case "update_run": {
        const existing = world.runs.get(change.runId);
        if (existing === undefined) {
          throw new Error(`update_run referenced unknown run ${change.runId}`);
        }
        const nudged = change.nudgeObservationId !== undefined;
        world.runs.set(existing.id, {
          ...existing,
          deadlineAt: change.deadlineAt !== undefined ? change.deadlineAt : existing.deadlineAt,
          cancelRequestedAt:
            change.cancelRequestedAt !== undefined ? change.cancelRequestedAt : existing.cancelRequestedAt,
          externalRef: change.externalRef !== undefined ? change.externalRef : existing.externalRef,
          nudges: nudged ? existing.nudges + 1 : existing.nudges,
          lastObservationId: nudged
            ? change.nudgeObservationId!
            : change.lastObservationId !== undefined
              ? change.lastObservationId
              : existing.lastObservationId,
        });
        break;
      }
      case "move_card_stage": {
        const existing = world.cards.get(change.cardId);
        if (existing === undefined) throw new Error(`move_card_stage referenced unknown card ${change.cardId}`);
        const closedAt =
          change.toStage === "done" || change.toStage === "dropped" ? (existing.closedAt ?? change.at) : null;
        world.cards.set(existing.id, { ...existing, stage: change.toStage, waitingOn: change.waitingOn, closedAt });
        break;
      }
      case "set_card_waiting": {
        const existing = world.cards.get(change.cardId);
        if (existing === undefined) throw new Error(`set_card_waiting referenced unknown card ${change.cardId}`);
        world.cards.set(existing.id, { ...existing, waitingOn: change.waitingOn });
        break;
      }
      case "set_card_hold": {
        const existing = world.cards.get(change.cardId);
        if (existing === undefined) throw new Error(`set_card_hold referenced unknown card ${change.cardId}`);
        world.cards.set(existing.id, {
          ...existing,
          hold: change.hold,
          holdReason: change.hold === "none" ? null : change.reason,
        });
        break;
      }
      case "set_card_pull_request": {
        const existing = world.cards.get(change.cardId);
        if (existing === undefined) throw new Error(`set_card_pull_request referenced unknown card ${change.cardId}`);
        world.cards.set(existing.id, {
          ...existing,
          prNumber: change.prNumber,
          headSha: change.headSha,
        });
        break;
      }
      case "set_card_dependencies": {
        const deps = new Set(world.dependencies.get(change.cardId) ?? []);
        for (const d of change.add ?? []) deps.add(d);
        for (const d of change.remove ?? []) deps.delete(d);
        world.dependencies.set(change.cardId, [...deps].sort((a, b) => a - b));
        break;
      }
      case "add_finding": {
        const id = world.nextFindingId++;
        world.findings.set(id, {
          id,
          runId: change.runId,
          severity: change.severity,
          title: change.title,
          location: change.location,
          fixedByRunId: null,
        });
        meta.createdFindingIds.push(id);
        break;
      }
      case "mark_finding_fixed": {
        const existing = world.findings.get(change.findingId);
        if (existing !== undefined) {
          world.findings.set(existing.id, { ...existing, fixedByRunId: change.fixedByRunId });
        }
        break;
      }
      case "open_needs_owner": {
        const id = world.nextNeedsOwnerId++;
        world.needsOwner.set(id, {
          id,
          cardId: change.cardId,
          batchId: change.batchId,
          kind: change.entryKind,
          reason: change.reason,
          recommendedAction: change.recommendedAction,
          options: [...change.options],
          openedAt: change.at,
          resolvedAt: null,
        });
        meta.createdNeedsOwnerIds.push(id);
        break;
      }
      case "resolve_needs_owner": {
        const existing = world.needsOwner.get(change.needsOwnerId);
        if (existing !== undefined && existing.resolvedAt === null) {
          world.needsOwner.set(existing.id, {
            ...existing,
            resolvedAt: Math.max(change.at, existing.openedAt),
            resolution: change.resolution,
          });
          if (
            existing.cardId !== null &&
            ((existing.kind === "attempts_used" && change.resolution === "one_more_attempt") ||
              (existing.kind === "fix_rounds_used" && change.resolution === "one_more_round") ||
              (existing.kind === "run_failed" && change.resolution === "retry") ||
              (existing.kind === "run_overdue" && change.resolution === "cancel_and_retry"))
          ) {
            world.ownerGrantedExtra.add(existing.cardId);
          }
        }
        break;
      }
      case "enqueue_outbox": {
        if (!world.outbox.some((o) => o.dedupeKey === change.dedupeKey)) {
          world.outbox.push({
            outboxKind: change.outboxKind,
            dedupeKey: change.dedupeKey,
            payload: change.payload,
            runId: change.runId,
            cardId: change.cardId,
            nextAttemptAt: change.nextAttemptAt,
          });
        }
        break;
      }
      case "set_batch_state": {
        const existing = world.batches.get(change.batchId);
        if (existing === undefined) throw new Error(`set_batch_state referenced unknown batch ${change.batchId}`);
        existing.state = change.state;
        break;
      }
      case "set_batch_card_state": {
        const existing = world.batchCards.get(change.batchCardId);
        if (existing === undefined) {
          throw new Error(`set_batch_card_state referenced unknown batchCard ${change.batchCardId}`);
        }
        existing.state = change.state;
        break;
      }
      case "add_batch_card": {
        const id = world.nextBatchCardId++;
        const existingPositions = [...world.batchCards.values()]
          .filter((bc) => bc.batchId === change.batchId && bc.state !== "removed")
          .map((bc) => bc.position);
        const position = change.position ?? (existingPositions.length ? Math.max(...existingPositions) + 1 : 0);
        world.batchCards.set(id, {
          batchCardId: id,
          batchId: change.batchId,
          cardId: change.cardId,
          position,
          state: "queued",
        });
        break;
      }
      case "set_host_enabled": {
        const host = world.hosts.get(change.hostId);
        if (host !== undefined) {
          world.hosts.set(host.id, { ...host, enabled: change.enabled });
        }
        for (const [slotId, slot] of world.slots.entries()) {
          if (slot.hostId === change.hostId) {
            world.slots.set(slotId, { ...slot, hostEnabled: change.enabled });
          }
        }
        break;
      }
      case "record_extra_allowance": {
        world.ownerGrantedExtra.add(change.cardId);
        if (change.allowance === "fix_round") {
          world.extraFixRounds.set(change.cardId, (world.extraFixRounds.get(change.cardId) ?? 0) + 1);
        } else if (change.runKind !== undefined) {
          const prev = world.extraAttempts.get(change.cardId) ?? {};
          world.extraAttempts.set(change.cardId, {
            ...prev,
            [change.runKind]: (prev[change.runKind] ?? 0) + 1,
          });
        }
        break;
      }
    }
  }
  void now;
  return meta;
}

// Helpers for E8 (shuffling) and E18 (timestamp/deadline stripping) -------------------------------------------

export function shuffleCardView(view: CardView, rng: Rng): CardView {
  return {
    ...view,
    runs: rng.shuffle(view.runs),
    findings: rng.shuffle(view.findings),
    openNeedsOwner: rng.shuffle(view.openNeedsOwner),
    ...(view.resolvedNeedsOwner !== undefined ? { resolvedNeedsOwner: rng.shuffle(view.resolvedNeedsOwner) } : {}),
    dependencies: rng.shuffle(view.dependencies),
    batch:
      view.batch === null
        ? null
        : {
            ...view.batch,
            members: rng.shuffle(view.batch.members),
            openNeedsOwner: rng.shuffle(view.batch.openNeedsOwner),
            ...(view.batch.resolvedNeedsOwner !== undefined
              ? { resolvedNeedsOwner: rng.shuffle(view.batch.resolvedNeedsOwner) }
              : {}),
            ...(view.batch.openRuns !== undefined ? { openRuns: rng.shuffle(view.batch.openRuns) } : {}),
          },
  };
}

const TIME_FIELDS = new Set([
  "at",
  "deadlineAt",
  "startedAt",
  "endedAt",
  "openedAt",
  "resolvedAt",
  "cancelRequestedAt",
  "nextAttemptAt",
  "closedAt",
  "stageSince",
  "finishedAt",
]);

/** Strips stamped times and deadlines so E18 can compare `apply` outputs across different `now` values. */
export function stripTimesAndDeadlines(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripTimesAndDeadlines);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (TIME_FIELDS.has(key)) continue;
      out[key] = stripTimesAndDeadlines((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

// Rule assertion helpers (E1..E18) --------------------------------------------------------------------------

export function assertE1World(world: World, grants: readonly GrantedFact[] = [], context = ""): void {
  for (const card of world.cards.values()) {
    const open = openRunsForCard(world, card.id);
    assert.ok(open.length <= 1, `E1 (${context}): card ${card.id} has ${open.length} open runs`);
  }
  const grantedCards = new Set<number>();
  for (const grant of grants) {
    assert.ok(
      !grantedCards.has(grant.cardId),
      `E1 (${context}): card ${grant.cardId} received two grants in one pass`,
    );
    grantedCards.add(grant.cardId);
  }
}

export function assertE2World(world: World, context = ""): void {
  const openLeases = world.leases.filter((l) => !l.released);
  const bySlot = new Map<number, LeaseRecord[]>();
  const byRun = new Map<number, LeaseRecord[]>();
  const byHostRole = new Map<string, number>();

  for (const lease of openLeases) {
    const slot = world.slots.get(lease.slotId);
    assert.ok(slot !== undefined, `E2 (${context}): lease references missing slot ${lease.slotId}`);
    assert.equal(slot.retiredAt, null, `E2 (${context}): open lease on retired slot ${lease.slotId}`);

    const slotList = bySlot.get(lease.slotId) ?? [];
    slotList.push(lease);
    bySlot.set(lease.slotId, slotList);
    assert.equal(slotList.length, 1, `E2 (${context}): slot ${lease.slotId} has ${slotList.length} open leases`);

    const runList = byRun.get(lease.runId) ?? [];
    runList.push(lease);
    byRun.set(lease.runId, runList);

    const hrKey = `${slot.hostId}:${slot.role}`;
    byHostRole.set(hrKey, (byHostRole.get(hrKey) ?? 0) + 1);
  }

  // Capacity check per (host, role)
  const capacityByHostRole = new Map<string, number>();
  for (const slot of world.slots.values()) {
    if (slot.retiredAt !== null) continue;
    const hrKey = `${slot.hostId}:${slot.role}`;
    capacityByHostRole.set(hrKey, (capacityByHostRole.get(hrKey) ?? 0) + 1);
  }
  for (const [hrKey, used] of byHostRole.entries()) {
    const cap = capacityByHostRole.get(hrKey) ?? 0;
    assert.ok(used <= cap, `E2 (${context}): open leases (${used}) exceed capacity (${cap}) for ${hrKey}`);
  }

  // Per-run lease count and role match
  for (const run of world.runs.values()) {
    const runLeases = byRun.get(run.id) ?? [];
    if (isOpenRunState(run.state) && SLOT_RUN_KINDS.includes(run.kind)) {
      assert.equal(
        runLeases.length,
        1,
        `E2 (${context}): open ${run.kind} run ${run.id} (${run.state}) holds ${runLeases.length} leases, expected 1`,
      );
      const slot = world.slots.get(runLeases[0]!.slotId)!;
      const expectedRole: SlotRole = run.kind === "review" ? "reviewer" : "worker";
      assert.equal(
        slot.role,
        expectedRole,
        `E2 (${context}): run ${run.id} (${run.kind}) holds ${slot.role} slot instead of ${expectedRole}`,
      );
    } else if (!isOpenRunState(run.state)) {
      assert.equal(
        runLeases.length,
        0,
        `E2 (${context}): closed run ${run.id} (${run.state}) still holds ${runLeases.length} lease(s)`,
      );
    }
  }
}

export function assertE3Grants(world: World, grants: readonly GrantedFact[], context = ""): void {
  for (const grant of grants) {
    const card = world.cards.get(grant.cardId);
    assert.ok(card !== undefined, `E3 (${context}): grant for unknown card ${grant.cardId}`);
    assert.equal(card.hold, "none", `E3 (${context}): held card ${card.id} (hold=${card.hold}) was granted`);
    const mem = openMembershipForCard(world, card.id);
    assert.ok(mem !== null, `E3 (${context}): card ${card.id} with no active/queued batch membership was granted`);
    const batch = world.batches.get(mem.batchId);
    assert.ok(batch !== undefined, `E3 (${context}): missing batch ${mem.batchId}`);
    assert.equal(
      batch.state,
      "running",
      `E3 (${context}): card ${card.id} in batch ${batch.id} (state=${batch.state}) was granted`,
    );
  }
}

export function assertE4Grants(world: World, grants: readonly GrantedFact[], context = ""): void {
  for (const grant of grants) {
    if (grant.runKind !== "work") continue;
    const deps = world.dependencies.get(grant.cardId) ?? [];
    for (const depId of deps) {
      const depCard = world.cards.get(depId);
      assert.ok(depCard !== undefined, `E4 (${context}): missing dependency card ${depId}`);
      assert.equal(
        depCard.stage,
        "done",
        `E4 (${context}): card ${grant.cardId} granted work while dependency ${depId} is in stage ${depCard.stage}`,
      );
    }
  }
}

export function assertE5Grants(world: World, grants: readonly GrantedFact[], policy: Policy, context = ""): void {
  if (!policy.reviewerOnOtherServer) return;
  for (const grant of grants) {
    if (grant.runKind !== "review") continue;
    const runs = [...world.runs.values()].filter((r) => r.cardId === grant.cardId);
    const excluded = latestWorkOrFixHostId(runs);
    if (excluded !== null) {
      assert.notEqual(
        grant.hostId,
        excluded,
        `E5 (${context}): review for card ${grant.cardId} granted on host ${grant.hostId} of latest work/fix`,
      );
    }
  }
}

export function assertE6World(world: World, context = ""): void {
  for (const batch of world.batches.values()) {
    const openCount = openRunsForBatch(world, batch.id).length;
    assert.ok(
      openCount <= batch.parallelLimit,
      `E6 (${context}): batch ${batch.id} has ${openCount} open runs > parallelLimit ${batch.parallelLimit}`,
    );
  }
}

export function assertE7Priority(
  wants: readonly Want[],
  slots: readonly SlotSnapshot[],
  batches: readonly BatchSnapshot[],
  result: AssignResult,
  context = "",
): void {
  const runWants = wants.filter((w): w is RunWant => w.kind === "run");
  const grantedCardIds = new Set(result.grants.map((g) => g.cardId));
  const batchById = new Map(batches.map((b) => [b.id, b]));
  const slotById = new Map(slots.map((s) => [s.slotId, s]));

  // Count how many grants each batch received in this pass and which slots were consumed.
  const grantsPerBatch = new Map<number, number>();
  const usedSlotIds = new Set<number>();
  for (const g of result.grants) {
    usedSlotIds.add(g.slotId);
    const wantForCard = runWants.find((w) => w.cardId === g.cardId);
    if (wantForCard?.batchId !== null && wantForCard?.batchId !== undefined) {
      grantsPerBatch.set(wantForCard.batchId, (grantsPerBatch.get(wantForCard.batchId) ?? 0) + 1);
    }
  }

  const ungrantedFixes = runWants.filter((w) => {
    if (w.runKind !== "fix" || grantedCardIds.has(w.cardId)) return false;
    if (w.cardHold !== "none" || w.batchId === null) return false;
    const b = batchById.get(w.batchId);
    if (b === undefined || b.state !== "running") return false;
    return true;
  });

  // Helper: can fix `w` use `slot`?
  const fixCanUseSlot = (w: RunWant, slot: SlotSnapshot): boolean => {
    if (slot.role !== "worker" || slot.retiredAt !== null || !slot.hostEnabled || slot.leasedByRunId !== null) {
      return false;
    }
    if (w.agentAlive && w.preferredHostId !== null) {
      const preferredHasEnabledHost = slots.some((s) => s.hostId === w.preferredHostId && s.hostEnabled);
      if (preferredHasEnabledHost) return slot.hostId === w.preferredHostId;
    }
    return true;
  };

  // Clause 1: No `work` grant takes a slot that a grantable `fix` could have used.
  for (const g of result.grants) {
    if (g.runKind !== "work") continue;
    const takenSlot = slotById.get(g.slotId);
    if (takenSlot === undefined) continue;
    const workWant = runWants.find((w) => w.cardId === g.cardId);
    const workBatchId = workWant?.batchId ?? null;
    for (const fix of ungrantedFixes) {
      const fixBatch = batchById.get(fix.batchId!)!;
      const fixBatchUsed = fixBatch.openRunCount + (grantsPerBatch.get(fixBatch.id) ?? 0);
      // If fix is in the same batch as work, replacing work with fix keeps the same batch usage.
      const effectiveRoom =
        fixBatch.id === workBatchId
          ? fixBatchUsed <= fixBatch.parallelLimit
          : fixBatchUsed < fixBatch.parallelLimit;
      if (effectiveRoom && fixCanUseSlot(fix, takenSlot)) {
        assert.fail(
          `E7 (${context}): work grant for card ${g.cardId} took slot ${g.slotId} that grantable fix for card ${fix.cardId} could have used`,
        );
      }
    }
  }

  // Clause 2: No `review` or `work` grant uses the last place under a batch limit while a `fix` of that batch is grantable.
  for (const b of batches) {
    if (b.state !== "running") continue;
    const batchGrants = result.grants.filter((g) => {
      const w = runWants.find((x) => x.cardId === g.cardId);
      return w?.batchId === b.id;
    });
    const totalUsed = b.openRunCount + batchGrants.length;
    if (totalUsed < b.parallelLimit) continue;
    const hasLowerPriorityGrant = batchGrants.some((g) => g.runKind === "review" || g.runKind === "work");
    if (!hasLowerPriorityGrant) continue;

    for (const fix of ungrantedFixes) {
      if (fix.batchId !== b.id) continue;
      // Could `fix` have been granted on a still-free slot OR on a worker slot taken by a `work` grant of this batch?
      const availableForFix = slots.some((s) => {
        const takenBySameBatchWork = batchGrants.some((g) => g.runKind === "work" && g.slotId === s.slotId);
        return (!usedSlotIds.has(s.slotId) || takenBySameBatchWork) && fixCanUseSlot(fix, s);
      });
      assert.ok(
        !availableForFix,
        `E7 (${context}): batch ${b.id} used its last place under parallel_limit=${b.parallelLimit} for work/review while fix for card ${fix.cardId} was grantable`,
      );
    }
  }
}

export function assertE12NoSilentStall(
  world: World,
  grantsThisPass: readonly GrantedFact[],
  context = "",
): void {
  const grantedCardIds = new Set(grantsThisPass.map((g) => g.cardId));
  for (const batch of world.batches.values()) {
    if (batch.state !== "running") continue;
    const members = [...world.batchCards.values()].filter((bc) => bc.batchId === batch.id);
    const unfinished = members.filter((m) => m.state === "queued" || m.state === "active");
    const openRuns = openRunsForBatch(world, batch.id);
    const hasOpenRunWithDeadline = openRuns.some((r) => r.deadlineAt !== null);
    const hadGrant = unfinished.some((m) => grantedCardIds.has(m.cardId));
    const hasOpenNeedsOwner =
      openNeedsOwnerForBatch(world, batch.id).length > 0 ||
      unfinished.some((m) => openNeedsOwnerForCard(world, m.cardId).length > 0);
    assert.ok(
      hasOpenRunWithDeadline || hadGrant || hasOpenNeedsOwner,
      `E12 (${context}): running batch ${batch.id} silently stalled (unfinished=${unfinished.length}, openRuns=${openRuns.length}, needsOwner=0, grants=0)`,
    );
  }
}

export function assertE13StageTransition(
  prevStage: CardStage,
  nextStage: CardStage,
  fact: Fact,
  cardBefore: CardSnapshot,
  policy: Policy,
  context = "",
): void {
  if (prevStage === nextStage) return;

  assert.notEqual(prevStage, "done", `E13 (${context}): terminal stage done changed to ${nextStage} on ${fact.kind}`);
  assert.notEqual(
    prevStage,
    "dropped",
    `E13 (${context}): terminal stage dropped changed to ${nextStage} on ${fact.kind}`,
  );

  // Pull request merged -> done from any non-final stage
  if (nextStage === "done") {
    assert.equal(fact.kind, "PullRequestObserved", `E13 (${context}): moved to done on ${fact.kind}`);
    assert.equal(fact.state, "merged", `E13 (${context}): moved to done on PR state ${fact.state}`);
    return;
  }

  // Dropped via task closed without PR or owner decision drop
  if (nextStage === "dropped") {
    const validTaskClose = fact.kind === "TaskChanged" && fact.closed && cardBefore.prNumber === null;
    const validOwnerDrop = fact.kind === "OwnerDecision" && fact.option === "drop";
    assert.ok(
      validTaskClose || validOwnerDrop,
      `E13 (${context}): card moved ${prevStage} -> dropped on unexpected fact ${fact.kind}`,
    );
    return;
  }

  const edge = `${prevStage}->${nextStage}`;
  switch (edge) {
    case "up_next->working":
      assert.equal(fact.kind, "Granted", `E13 (${context}): up_next->working on ${fact.kind}`);
      assert.equal(fact.runKind, "work", `E13 (${context}): up_next->working on grant ${fact.runKind}`);
      return;
    case "working->review":
      assert.equal(fact.kind, "RunReported", `E13 (${context}): working->review on ${fact.kind}`);
      assert.equal(fact.result.kind, "work");
      assert.ok(fact.result.prNumber !== null && fact.result.headSha !== null);
      return;
    case "review->merge":
      assert.ok(!policy.gateEnabled, `E13 (${context}): review->merge while gateEnabled=true`);
      assert.equal(fact.kind, "RunReported", `E13 (${context}): review->merge on ${fact.kind}`);
      assert.equal(fact.result.kind, "review");
      assert.equal(fact.result.verdict, "approve");
      assert.equal(fact.result.reviewedSha, cardBefore.headSha);
      return;
    case "review->gate":
      assert.ok(policy.gateEnabled, `E13 (${context}): review->gate while gateEnabled=false`);
      assert.equal(fact.kind, "RunReported");
      return;
    case "gate->merge":
      assert.ok(policy.gateEnabled, `E13 (${context}): gate->merge while gateEnabled=false`);
      return;
    case "fix->review":
      assert.equal(fact.kind, "RunReported", `E13 (${context}): fix->review on ${fact.kind}`);
      assert.equal(fact.result.kind, "fix");
      assert.ok(fact.result.headSha !== "" && fact.result.headSha !== cardBefore.headSha);
      return;
    // Allowed backward transitions (exactly three!)
    case "review->fix": {
      const fromChanges =
        fact.kind === "RunReported" && fact.result.kind === "review" && fact.result.verdict === "changes";
      const fromOwner = fact.kind === "OwnerDecision" && fact.option === "one_more_round";
      assert.ok(fromChanges || fromOwner, `E13 (${context}): review->fix on ${fact.kind}`);
      return;
    }
    case "merge->review":
      assert.equal(fact.kind, "PullRequestObserved", `E13 (${context}): merge->review on ${fact.kind}`);
      assert.notEqual(fact.headSha, cardBefore.headSha, `E13 (${context}): merge->review without head change`);
      return;
    case "merge->fix":
      assert.equal(fact.kind, "OwnerDecision", `E13 (${context}): merge->fix on ${fact.kind}`);
      assert.equal(fact.option, "send_back", `E13 (${context}): merge->fix on option ${fact.option}`);
      return;
    default:
      assert.fail(`E13 (${context}): forbidden stage transition ${edge} on fact ${fact.kind}`);
  }
}

export function assertE14Limits(world: World, policy: Policy, context = ""): void {
  for (const card of world.cards.values()) {
    if (world.ownerGrantedExtra.has(card.id)) continue;
    const cardRuns = [...world.runs.values()].filter((r) => r.cardId === card.id).sort((a, b) => a.id - b.id);
    const fixRuns = cardRuns.filter((r) => r.kind === "fix");
    assert.ok(
      fixRuns.length <= policy.maxFixRounds,
      `E14 (${context}): card ${card.id} has ${fixRuns.length} fix runs > maxFixRounds (${policy.maxFixRounds}) without owner decision`,
    );
    const workRuns = cardRuns.filter((r) => r.kind === "work");
    assert.ok(
      workRuns.length <= policy.maxAttempts,
      `E14 (${context}): card ${card.id} has ${workRuns.length} work runs > maxAttempts (${policy.maxAttempts}) without owner decision`,
    );
    // Count consecutive attempts of the same kind without an intervening succeeded run of that kind
    for (const kind of ["work", "review", "fix"] as const) {
      let streak = 0;
      for (const r of cardRuns) {
        if (r.kind !== kind) continue;
        streak++;
        assert.ok(
          streak <= policy.maxAttempts,
          `E14 (${context}): card ${card.id} had ${streak} attempts of ${kind} in one step > maxAttempts (${policy.maxAttempts})`,
        );
        if (r.state === "succeeded") streak = 0;
      }
    }
  }
}

export function assertE15Batches(world: World, context = ""): void {
  for (const batch of world.batches.values()) {
    const members = [...world.batchCards.values()].filter((bc) => bc.batchId === batch.id);
    const allFinishedOrRemoved = members.every((m) => m.state === "finished" || m.state === "removed");
    const openRuns = openRunsForBatch(world, batch.id);
    if (batch.state === "done") {
      assert.ok(
        allFinishedOrRemoved,
        `E15 (${context}): batch ${batch.id} is done while unfinished members remain`,
      );
      assert.equal(
        openRuns.length,
        0,
        `E15 (${context}): batch ${batch.id} is done while ${openRuns.length} run(s) are still open`,
      );
    }
  }
}

export function assertE16OwnerHold(world: World, context = ""): void {
  for (const card of world.cards.values()) {
    const openEntries = openNeedsOwnerForCard(world, card.id);
    assert.equal(
      card.hold === "owner",
      openEntries.length > 0,
      `E16 (${context}): card ${card.id} has hold=${card.hold} but ${openEntries.length} open needs_owner entries`,
    );
  }
}

export function assertAllWorldInvariants(
  world: World,
  policy: Policy,
  grants: readonly GrantedFact[] = [],
  context = "",
): void {
  assertE1World(world, grants, context);
  assertE2World(world, context);
  assertE6World(world, context);
  assertE14Limits(world, policy, context);
  assertE15Batches(world, context);
  assertE16OwnerHold(world, context);
}

// Applying a single fact and running a scheduler pass -------------------------------------------------------

export interface StepTrace {
  readonly target: { readonly kind: "card"; readonly id: number } | { readonly kind: "batch"; readonly id: number } | { readonly kind: "host"; readonly id: number };
  readonly fact: Fact;
  readonly result: ApplyResult;
  readonly now: number;
}

export function applyFactToWorld(
  world: World,
  target: StepTrace["target"],
  fact: Fact,
  now: number,
  policy: Policy,
): ApplyResult {
  const view =
    target.kind === "card"
      ? buildCardView(world, target.id)
      : target.kind === "batch"
        ? buildBatchView(world, target.id, fact.kind === "BatchCommand" && "cardId" in fact ? fact.cardId : undefined)
        : buildHostView(world, target.id);
  const cardBefore = target.kind === "card" ? { ...world.cards.get(target.id)! } : null;
  const result = apply(view, fact, now, policy);
  foldChanges(world, result.changes, now);

  if (cardBefore !== null) {
    const cardAfter = world.cards.get(cardBefore.id)!;
    assertE13StageTransition(cardBefore.stage, cardAfter.stage, fact, cardBefore, policy, `card=${cardBefore.id}`);
    // E17 check on stale-commit approval
    if (
      fact.kind === "RunReported" &&
      fact.result.kind === "review" &&
      fact.result.verdict === "approve" &&
      fact.result.reviewedSha !== cardBefore.headSha
    ) {
      assert.equal(
        cardAfter.stage,
        cardBefore.stage,
        `E17: approval for stale sha ${fact.result.reviewedSha} (head=${cardBefore.headSha}) moved card ${cardBefore.id} from ${cardBefore.stage} to ${cardAfter.stage}`,
      );
    }
  }
  return result;
}

export interface PassReport {
  readonly dueFacts: readonly Fact[];
  readonly assignResult: AssignResult;
  readonly traces: StepTrace[];
}

export function runSchedulerPass(world: World, now: number, policy: Policy = DEFAULT_POLICY): PassReport {
  const traces: StepTrace[] = [];

  // 1. Call due() and apply each DeadlinePassed fact
  const dueFacts = due(buildDueRuns(world), now);
  for (const fact of dueFacts) {
    const res = applyFactToWorld(world, { kind: "card", id: fact.cardId }, fact, now, policy);
    traces.push({ target: { kind: "card", id: fact.cardId }, fact, result: res, now });
  }

  // 2. Call want() for every card and assign() once
  const wants: Want[] = [...world.cards.keys()]
    .sort((a, b) => a - b)
    .map((cardId) => want(buildCardView(world, cardId), policy));
  const slots = buildSlotSnapshots(world);
  const batches = buildBatchSnapshots(world);
  const assignResult = assign(wants, slots, batches, policy);

  assertE1World(world, assignResult.grants, "pre-apply assign");
  assertE3Grants(world, assignResult.grants, "assign");
  assertE4Grants(world, assignResult.grants, "assign");
  assertE5Grants(world, assignResult.grants, policy, "assign");
  assertE7Priority(wants, slots, batches, assignResult, "assign");

  // 3. Apply all results of assign as facts
  for (const grant of assignResult.grants) {
    const res = applyFactToWorld(world, { kind: "card", id: grant.cardId }, grant, now, policy);
    traces.push({ target: { kind: "card", id: grant.cardId }, fact: grant, result: res, now });
  }
  for (const cp of assignResult.cannotPlace) {
    const res = applyFactToWorld(world, { kind: "card", id: cp.cardId }, cp, now, policy);
    traces.push({ target: { kind: "card", id: cp.cardId }, fact: cp, result: res, now });
  }
  for (const bs of assignResult.batchStuck) {
    const res = applyFactToWorld(world, { kind: "batch", id: bs.batchId }, bs, now, policy);
    traces.push({ target: { kind: "batch", id: bs.batchId }, fact: bs, result: res, now });
  }

  assertAllWorldInvariants(world, policy, assignResult.grants, "post-pass");
  return { dueFacts, assignResult, traces };
}

// Seeded random fact generator for property tests -----------------------------------------------------------

export interface RandomFactOptions {
  readonly allowOwnerExtra?: boolean;
  readonly allowHostToggle?: boolean;
  readonly allowBatchCommands?: boolean;
  readonly allowLateClosedRunFacts?: boolean;
}

export function pickRandomTargetAndFact(
  world: World,
  rng: Rng,
  options: RandomFactOptions = {},
): { readonly target: StepTrace["target"]; readonly fact: Fact } {
  const allowOwnerExtra = options.allowOwnerExtra ?? true;
  const allowHostToggle = options.allowHostToggle ?? true;
  const allowBatchCommands = options.allowBatchCommands ?? true;
  const allowLateClosedRunFacts = options.allowLateClosedRunFacts ?? true;

  const candidates: Array<{ readonly target: StepTrace["target"]; readonly fact: Fact }> = [];
  const cardIds = [...world.cards.keys()].sort((a, b) => a - b);

  for (const cardId of cardIds) {
    const card = world.cards.get(cardId)!;
    const openRuns = openRunsForCard(world, cardId);
    const openRun = openRuns[0];

    if (openRun !== undefined) {
      if (openRun.state === "reserved") {
        candidates.push({ target: { kind: "card", id: cardId }, fact: { kind: "StartSending", runId: openRun.id } });
      }
      if (openRun.state === "starting" || openRun.state === "unknown") {
        candidates.push({
          target: { kind: "card", id: cardId },
          fact: { kind: "StartConfirmed", runId: openRun.id, externalRef: `ext-${openRun.id}` },
        });
        candidates.push({
          target: { kind: "card", id: cardId },
          fact: { kind: "StartRefused", runId: openRun.id, errorClass: rng.bool(0.6) ? "transient" : "permanent" },
        });
        candidates.push({ target: { kind: "card", id: cardId }, fact: { kind: "StartUnclear", runId: openRun.id } });
      }
      if (openRun.state === "unknown") {
        candidates.push({
          target: { kind: "card", id: cardId },
          fact: {
            kind: "LookupFound",
            runId: openRun.id,
            externalRef: `ext-${openRun.id}`,
            status: rng.pick(["active", "idle", "errored", "gone"] as const),
          },
        });
        candidates.push({ target: { kind: "card", id: cardId }, fact: { kind: "LookupNotFound", runId: openRun.id } });
      }
      if (openRun.state === "running" || openRun.state === "starting" || openRun.state === "unknown") {
        // Agent report
        if (openRun.kind === "work") {
          const prNum = card.prNumber ?? 100 + cardId;
          const sha = `sha-${cardId}-${world.nextSeq++}`;
          candidates.push({
            target: { kind: "card", id: cardId },
            fact: {
              kind: "RunReported",
              launchKey: openRun.launchKey,
              result: { kind: "work", prNumber: prNum, headSha: sha, summary: "implemented" },
            },
          });
        } else if (openRun.kind === "review") {
          const useStale = rng.bool(0.25);
          const sha = useStale ? `stale-sha-${world.nextSeq++}` : (card.headSha ?? "sha-none");
          const verdict = rng.bool(0.55) ? "approve" : "changes";
          candidates.push({
            target: { kind: "card", id: cardId },
            fact: {
              kind: "RunReported",
              launchKey: openRun.launchKey,
              result: {
                kind: "review",
                verdict,
                reviewedSha: sha,
                findings:
                  verdict === "changes"
                    ? [{ severity: "major", title: `issue-${world.nextSeq++}`, location: "src/app.ts:1" }]
                    : [],
              },
            },
          });
        } else if (openRun.kind === "fix") {
          const openFindings = [...world.findings.values()]
            .filter((f) => f.fixedByRunId === null)
            .map((f) => f.id);
          candidates.push({
            target: { kind: "card", id: cardId },
            fact: {
              kind: "RunReported",
              launchKey: openRun.launchKey,
              result: {
                kind: "fix",
                headSha: `sha-fix-${cardId}-${world.nextSeq++}`,
                addressedFindingIds: openFindings,
              },
            },
          });
        }
        // Observations
        candidates.push({
          target: { kind: "card", id: cardId },
          fact: {
            kind: "RunObserved",
            runId: openRun.id,
            status: rng.pick(["active", "idle", "errored", "gone"] as const),
            observationId: `obs-${world.nextSeq++}`,
          },
        });
      }
      if (openRun.cancelRequestedAt !== null) {
        candidates.push({ target: { kind: "card", id: cardId }, fact: { kind: "CancelConfirmed", runId: openRun.id } });
      }
      if (openRun.deadlineAt !== null) {
        // Current or stale deadline
        const deadlineAt = rng.bool(0.75) ? openRun.deadlineAt : openRun.deadlineAt - 1;
        candidates.push({
          target: { kind: "card", id: cardId },
          fact: { kind: "DeadlinePassed", runId: openRun.id, cardId, deadlineAt },
        });
      }
    }

    // Pull request observations when card has a PR
    if (card.prNumber !== null) {
      const prState = rng.pick(["open", "open", "merged", "closed"] as const);
      const headSha = prState === "open" && rng.bool(0.5) ? `sha-push-${cardId}-${world.nextSeq++}` : (card.headSha ?? "sha-0");
      candidates.push({
        target: { kind: "card", id: cardId },
        fact: {
          kind: "PullRequestObserved",
          cardId,
          prNumber: card.prNumber,
          state: prState,
          headSha,
        },
      });
    }

    // Task closed
    if (rng.bool(0.15)) {
      candidates.push({
        target: { kind: "card", id: cardId },
        fact: { kind: "TaskChanged", cardId, closed: true },
      });
    }

    // Owner decisions on open needs_owner entries
    for (const entry of openNeedsOwnerForCard(world, cardId)) {
      const allowedOptions = allowOwnerExtra
        ? entry.options
        : entry.options.filter(
            (o) => o !== "one_more_attempt" && o !== "one_more_round" && o !== "retry" && o !== "cancel_and_retry",
          );
      if (allowedOptions.length > 0) {
        const option: OwnerDecisionOption = rng.pick(allowedOptions);
        candidates.push({
          target: { kind: "card", id: cardId },
          fact: {
            kind: "OwnerDecision",
            needsOwnerId: entry.id,
            option,
            note: option === "send_back" ? "please revise" : undefined,
            userId: 1,
          },
        });
      }
    }
  }

  // Late facts about closed runs (E9)
  if (allowLateClosedRunFacts) {
    const closedRuns = [...world.runs.values()].filter((r) => !isOpenRunState(r.state));
    if (closedRuns.length > 0 && rng.bool(0.25)) {
      const closed = rng.pick(closedRuns);
      const lateFacts: Fact[] = [
        { kind: "StartConfirmed", runId: closed.id, externalRef: `late-${closed.id}` },
        { kind: "StartRefused", runId: closed.id, errorClass: "permanent" },
        { kind: "RunObserved", runId: closed.id, status: "errored", observationId: `late-obs-${world.nextSeq++}` },
        { kind: "CancelConfirmed", runId: closed.id },
        { kind: "DeadlinePassed", runId: closed.id, cardId: closed.cardId, deadlineAt: 1_000 },
        {
          kind: "RunReported",
          launchKey: closed.launchKey,
          result: { kind: "work", prNumber: 999, headSha: "late-sha", summary: "late" },
        },
      ];
      candidates.push({ target: { kind: "card", id: closed.cardId }, fact: rng.pick(lateFacts) });
    }
  }

  // Batch commands
  if (allowBatchCommands && rng.bool(0.15)) {
    const batch = rng.pick([...world.batches.values()]);
    const action = rng.pick(["pause", "resume"] as const);
    candidates.push({ target: { kind: "batch", id: batch.id }, fact: { kind: "BatchCommand", batchId: batch.id, action } });
  }

  // Host toggles
  if (allowHostToggle && rng.bool(0.1)) {
    const host = rng.pick([...world.hosts.values()]);
    candidates.push({
      target: { kind: "host", id: host.id },
      fact: { kind: "HostChanged", hostId: host.id, enabled: !host.enabled },
    });
  }

  if (candidates.length === 0) {
    const fallbackCardId = cardIds[0] ?? 1;
    return {
      target: { kind: "card", id: fallbackCardId },
      fact: { kind: "TaskChanged", cardId: fallbackCardId, closed: false },
    };
  }
  return rng.pick(candidates);
}

export function isTerminalRunState(state: RunState): boolean {
  return !isOpenRunState(state);
}
