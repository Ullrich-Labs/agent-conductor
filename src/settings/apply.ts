// Applying live changes to a settings snapshot: docs/design/settings-screen-data.md section 3.
// Pure functions. A put replaces by id or adds and keeps the order of section 2; audit.add keeps the
// 50 highest ids. Applying the same ops twice gives the same state.

import { UnknownOpError } from "../now/apply.ts";
import { AUDIT_LIMIT, type ConnectionView, type SettingsOp, type SettingsSnapshot } from "./contract.ts";

function putBy<T, K>(list: readonly T[], item: T, key: (x: T) => K): T[] {
  const index = list.findIndex((existing) => key(existing) === key(item));
  if (index === -1) return [...list, item];
  const copy = list.slice();
  copy[index] = item;
  return copy;
}

const byName = <T extends { name: string; id: number }>(a: T, b: T) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id;

/** "github" first, then runtimes by name (section 2). */
export function compareConnections(a: ConnectionView, b: ConnectionView): number {
  const rank = (c: ConnectionView) => (c.kind === "github" ? 0 : 1);
  return rank(a) - rank(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export function applySettingsOps(state: SettingsSnapshot, ops: readonly SettingsOp[]): SettingsSnapshot {
  const next: SettingsSnapshot = { ...state };
  for (const op of ops) {
    switch (op.op) {
      case "connection.put":
        next.connections = putBy(next.connections, op.connection, (c) => c.id).sort(compareConnections);
        break;
      case "project.put": next.projects = putBy(next.projects, op.project, (p) => p.id).sort(byName); break;
      case "server.put": next.servers = putBy(next.servers, op.server, (s) => s.id).sort(byName); break;
      case "checklist.put": next.checklist = op.checklist; break;
      case "create.put": next.create = op.create; break;
      case "audit.add":
        if (next.audit.some((entry) => entry.id === op.entry.id)) break;
        next.audit = [...next.audit, op.entry].sort((a, b) => b.id - a.id).slice(0, AUDIT_LIMIT);
        break;
      default:
        throw new UnknownOpError(op);
    }
  }
  return next;
}
