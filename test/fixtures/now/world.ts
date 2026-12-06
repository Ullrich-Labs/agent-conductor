// Sample facts and scripted changes for the clickable UI.
import type { Id, Ms, NowSnapshot, PolicyView, RunKind, RunState, StreamMessage } from "../../../src/now/contract.ts";
import {
  assembleNeutral as projectNow, diffSnapshots, personalizeOps, personalizeSnapshot,
  type NowFacts, type WCard, type WRun,
} from "../../../src/now/projection.ts";

export { diffSnapshots, needOptionIds, personalizeOps, personalizeSnapshot, waitingOnFor } from "../../../src/now/projection.ts";
export type { Membership, WBatch, WCard, WNeed, WRun, WServer } from "../../../src/now/projection.ts";
export const MINUTE = 60_000;
export const DAY = 86_400_000;

type Role = NowSnapshot["viewer"]["role"];

export interface World extends NowFacts {
  role: NowSnapshot["viewer"]["role"];
  roleRevision: number;
}

export function cloneWorld(world: World): World {
  return structuredClone(world);
}

export function assembleNeutral(world: World): NowSnapshot {
  const snapshot = projectNow({
    ...world,
    cards: world.cards.map((card) => ({
      ...card, runs: card.runs.map((run) => ({ ...run, agentUrl: run.startedAt === null ? null : `/sample/agent/${run.id}` })),
    })),
  });
  return { ...snapshot, viewer: { role: world.role, access: `sample-session.r${world.roleRevision}` } };
}

export function assemble(world: World): NowSnapshot {
  return personalizeSnapshot(assembleNeutral(world), world.role);
}

export const POLICY: PolicyView = {
  gate: "off",
  merge: "owner",
  maxFixRounds: 3,
  maxAttempts: { work: 2, review: 2, fix: 2, gate: 1, merge: 1, triage: 1 },
};

export function utcDayStart(time: Ms): Ms {
  return Math.floor(time / DAY) * DAY;
}

// ---------------------------------------------------------------------------------------------------
// Builders, so scenarios state only what matters.

export function makeRun(id: Id, kind: RunKind, state: RunState, fields: Partial<WRun> = {}): WRun {
  return {
    id, kind, attempt: 1, state, server: null, slot: null, model: "Model A", effort: "high",
    startedAt: null, endedAt: null, deadlineAt: null, nudges: 0, cancelRequestedAt: null, errorClass: null,
    verdict: null, reviewedSha: null, tokensIn: null, tokensOut: null, cost: null, findings: [],
    ...fields,
  };
}

export function makeCard(id: Id, projectId: Id, number: number, title: string, fields: Partial<WCard>): WCard {
  return {
    id, projectId, number, title, size: "M", risk: "low", externalUrl: null, stage: "up_next", hold: "none",
    holdReason: null, reason: "none", since: 0, past: [], waitText: null, line: null, happening: null,
    nextText: null, next: null, batch: null, runs: [], pr: null, closedAt: null, deps: [], grantedFix: 0,
    orderKey: String(number), ...fields,
  };
}

type ChangeMessage = Extract<StreamMessage, { type: "change" }>;

export function personalizeMessage(message: ChangeMessage, role: Role): ChangeMessage {
  return { ...message, ops: personalizeOps(message.ops, role) };
}

/** Next free activity id: the one allocator every scripted write uses. */
export function nextActivityId(world: World): Id {
  return Math.max(0, ...world.activity.map((a) => a.id)) + 1;
}

export function addActivity(world: World, cardId: Id | null, text: string): void {
  world.activity.push({ id: nextActivityId(world), at: world.now, cardId, text });
}

export class ScriptedServer {
  world: World;
  /** Neutral messages: no per-viewer fields (rule 7). */
  readonly ring: ChangeMessage[] = [];
  static readonly RING_SIZE = 500;

  constructor(world: World) {
    this.world = cloneWorld(world);
  }

  snapshot(): NowSnapshot {
    return assemble(this.world);
  }

  /**
   * Apply one write; returns the change message for the world's own role, or null when nothing shown
   * changed (rule 1). The ring keeps the neutral message.
   */
  change(write: (world: World) => void, advanceMs = 5_000): ChangeMessage | null {
    const before = assembleNeutral(this.world);
    const next = cloneWorld(this.world);
    next.now += advanceMs;
    write(next);
    const ops = diffSnapshots(before, assembleNeutral({ ...next, seq: before.seq }));
    this.world = next;
    if (ops.length === 0) return null;
    this.world.seq += 1;
    const message = { type: "change" as const, boot: this.world.boot, seq: this.world.seq, at: this.world.now, ops };
    this.ring.push(message);
    if (this.ring.length > ScriptedServer.RING_SIZE) this.ring.shift();
    return personalizeMessage(message, this.world.role);
  }

  /**
   * Rule 6: the messages after `after`, filled in for `role` (rule 7), or null when the request must
   * get a reload.
   */
  replay(boot: string, after: number, role: Role = this.world.role): ChangeMessage[] | null {
    if (boot !== this.world.boot || after > this.world.seq || after < 0) return null;
    if (after === this.world.seq) return [];
    const oldest = this.ring[0]?.seq ?? Infinity;
    if (after + 1 < oldest) return null;
    return this.ring.filter((m) => m.seq > after).map((m) => personalizeMessage(m, role));
  }
}
