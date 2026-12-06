// Applying live changes to a snapshot: docs/design/now-screen-data.md section 3.1.
// Pure functions. No rule logic: a put replaces by id or adds, a drop removes. Cards are kept in
// display order (lane order, then sortKey) because section 5 lets the screens order by sortKey.

import { LANE_ORDER, type Card, type NowSnapshot, type Op } from "./contract.ts";

export const ACTIVITY_LIMIT = 20;

export class UnknownOpError extends Error {
  constructor(op: unknown) {
    super(`unknown op ${JSON.stringify((op as { op?: unknown })?.op)}`);
  }
}

function putById<T extends { id: number }>(list: readonly T[], item: T): T[] {
  const index = list.findIndex((existing) => existing.id === item.id);
  if (index === -1) return [...list, item];
  const copy = list.slice();
  copy[index] = item;
  return copy;
}

function dropById<T extends { id: number }>(list: readonly T[], id: number): T[] {
  return list.filter((existing) => existing.id !== id);
}

/** Display order: lanes in board order, then sortKey compared as plain strings. */
export function compareCards(a: Card, b: Card): number {
  const lane = LANE_ORDER.indexOf(a.lane) - LANE_ORDER.indexOf(b.lane);
  if (lane !== 0) return lane;
  return a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0;
}

/**
 * Apply ops in order and return the new state. Throws UnknownOpError for an op this screen does
 * not know (section 3.3: the caller then reloads). Applying the same ops twice gives the same state.
 */
export function applyOps(state: NowSnapshot, ops: readonly Op[]): NowSnapshot {
  let next: NowSnapshot = { ...state };
  let cardsTouched = false;
  for (const op of ops) {
    switch (op.op) {
      case "card.put": next.cards = putById(next.cards, op.card); cardsTouched = true; break;
      case "card.drop": next.cards = dropById(next.cards, op.id); break;
      case "need.put": next.needs = putById(next.needs, op.need); break;
      case "need.drop": next.needs = dropById(next.needs, op.id); break;
      case "batch.put": next.batches = putById(next.batches, op.batch); break;
      case "batch.drop": next.batches = dropById(next.batches, op.id); break;
      case "server.put": next.servers = putById(next.servers, op.server); break;
      case "server.drop": next.servers = dropById(next.servers, op.id); break;
      case "lanes.put": next.lanes = op.lanes; break;
      case "status.put": next.status = op.status; break;
      case "policy.put": next.policy = op.policy; break;
      case "projects.put": next.projects = op.projects; break;
      case "day.put": next.dayStart = op.dayStart; break;
      case "activity.add": {
        if (next.activity.some((item) => item.id === op.item.id)) break;
        next.activity = [...next.activity, op.item]
          .sort((a, b) => b.id - a.id)
          .slice(0, ACTIVITY_LIMIT);
        break;
      }
      default:
        throw new UnknownOpError(op);
    }
  }
  if (cardsTouched) next = { ...next, cards: next.cards.slice().sort(compareCards) };
  return next;
}
