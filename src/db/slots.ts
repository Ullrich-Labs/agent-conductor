// Servers and slots: hosts, slot rows and slot leases.
// Capacity is the number of slots that are not retired. The database refuses to retire a slot with an open lease
// and to grant a lease on a retired slot (rule 6), and allows one open lease per slot and per run (rule 5).

import { all, insert, one, run, transaction, type Db } from "./connection.ts";
import { SLOT_ROLES, type HostState, type SlotRole } from "./enums.ts";
import { recordAudit } from "./settings.ts";
import type { RuntimeIdentityState } from "../runtime/runtime.ts";

export interface HostRow {
  id: number;
  name: string;
  enabled: 0 | 1;
  state: HostState;
  cancel_confirmation: "configured" | "unchecked" | null;
  health_checked_at: number | null;
  runtime_identity_state: RuntimeIdentityState | null;
  runtime_identity_fingerprint: string | null;
  created_at: number;
}

export interface HostSlotRow {
  id: number;
  host_id: number;
  role: SlotRole;
  slot_no: number;
  retired_at: number | null;
  created_at: number;
}

export interface SlotLeaseRow {
  id: number;
  host_slot_id: number;
  run_id: number;
  acquired_at: number;
  released_at: number | null;
}

/** Who changed a server setting: a user id, or null for the app itself. Written to the audit log. */
export type ChangedBy = number | null;

export function insertHost(db: Db, host: { name: string; enabled?: boolean }, at: number, by: ChangedBy): number {
  return transaction(db, () => {
    const id = insert(db, "INSERT INTO host (name, enabled, created_at) VALUES (:name, :enabled, :at)", {
      name: host.name,
      enabled: host.enabled === false ? 0 : 1,
      at,
    });
    recordAudit(db, { at, user_id: by, action: "host.create", target: `host:${id}`, detail: { name: host.name } });
    return id;
  });
}

export function setHostEnabled(db: Db, hostId: number, enabled: boolean, at: number, by: ChangedBy): void {
  transaction(db, () => {
    run(db, "UPDATE host SET enabled = :enabled WHERE id = :id", { id: hostId, enabled: enabled ? 1 : 0 });
    recordAudit(db, { at, user_id: by, action: "host.enabled", target: `host:${hostId}`, detail: { enabled } });
  });
}

/** Records the health state of a host, as seen by the health check. Not a settings change, so not audited. */
export function setHostState(db: Db, hostId: number, state: HostState): void {
  run(db, "UPDATE host SET state = :state, health_checked_at = NULL WHERE id = :id", { id: hostId, state });
}

export function setHostRuntimeHealth(db: Db, hostId: number, state: HostState, at: number, confirmation?: HostRow["cancel_confirmation"],
  identityState?: RuntimeIdentityState): void {
  run(db, `UPDATE host SET state = :state, health_checked_at = :at,
      cancel_confirmation = CASE WHEN :set_confirmation THEN :confirmation ELSE cancel_confirmation END,
      runtime_identity_state = coalesce(:identity_state, runtime_identity_state)
    WHERE id = :id AND (health_checked_at IS NULL OR health_checked_at <= :at)`,
  { id: hostId, state, at, confirmation: confirmation ?? null, set_confirmation: confirmation === undefined ? 0 : 1,
    identity_state: identityState ?? null });
}

export function getHost(db: Db, id: number): HostRow | undefined {
  return one<HostRow>(db, "SELECT * FROM host WHERE id = :id", { id });
}

/** Atomically bind a CLI host on first dispatch. Existing pins can only be matched. */
export function pinHostRuntimeIdentity(db: Db, hostId: number, identity: string): boolean {
  return Boolean(one(db, `UPDATE host SET runtime_identity_fingerprint = :identity
    WHERE id = :id AND runtime_identity_fingerprint IS NULL RETURNING id`, { id: hostId, identity })) ||
    getHost(db, hostId)?.runtime_identity_fingerprint === identity;
}

export function listHosts(db: Db): HostRow[] {
  return all<HostRow>(db, "SELECT * FROM host ORDER BY name");
}

function insertSlot(db: Db, hostId: number, role: SlotRole, at: number): number {
  const slotNo = one<{ next: number }>(db,
    `SELECT coalesce(max(slot_no), 0) + 1 AS next FROM host_slot
     WHERE host_id = :host_id AND role = :role AND retired_at IS NULL`,
    { host_id: hostId, role },
  )!.next;
  return insert(db, "INSERT INTO host_slot (host_id, role, slot_no, created_at) VALUES (:host_id, :role, :slot_no, :at)",
    { host_id: hostId, role, slot_no: slotNo, at });
}

function markRetired(db: Db, slotId: number, at: number): void {
  run(db, "UPDATE host_slot SET retired_at = :at WHERE id = :id", { id: slotId, at });
}

/** Adds one slot of a role to a host, with the next free slot number. */
export function addSlot(db: Db, hostId: number, role: SlotRole, at: number, by: ChangedBy): number {
  return transaction(db, () => {
    const id = insertSlot(db, hostId, role, at);
    recordAudit(db, { at, user_id: by, action: "slot.add", target: `host:${hostId}`, detail: { role, slot: id } });
    return id;
  });
}

/** Retires a slot. The database refuses while a lease on it is open. */
export function retireSlot(db: Db, slotId: number, at: number, by: ChangedBy): void {
  transaction(db, () => {
    const slot = getSlot(db, slotId);
    if (slot === undefined) throw new Error(`slot ${slotId} does not exist`);
    markRetired(db, slotId, at);
    recordAudit(db, { at, user_id: by, action: "slot.retire", target: `host:${slot.host_id}`,
      detail: { role: slot.role, slot: slotId } });
  });
}

function changeSlots(db: Db, hostId: number, desired: Record<SlotRole, number>, at: number): void {
  const active = listActiveSlots(db).filter((s) => s.host_id === hostId);
  const busy = new Set(listOpenLeases(db).map((l) => l.host_slot_id));
  for (const role of SLOT_ROLES) {
    const slots = active.filter((slot) => slot.role === role).sort((a, b) => b.slot_no - a.slot_no);
    const excess = slots.length - desired[role];
    if (excess > 0) {
      const free = slots.filter((slot) => !busy.has(slot.id));
      if (free.length < excess) throw new Error("Cannot retire leased slots.");
      for (const slot of free.slice(0, excess)) markRetired(db, slot.id, at);
    } else {
      for (let count = slots.length; count < desired[role]; count++) insertSlot(db, hostId, role, at);
    }
  }
}

export function addHostWithSlots(db: Db, name: string, slots: Record<SlotRole, number>, at: number, by: number): number {
  return transaction(db, () => {
    const id = insert(db, "INSERT INTO host (name, created_at) VALUES (:name, :at)", { name, at });
    changeSlots(db, id, slots, at);
    recordAudit(db, { at, user_id: by, action: "host.create", target: `host:${id}`, detail: { slots } });
    return id;
  });
}

export function editHostSlots(db: Db, hostId: number, slots: Record<SlotRole, number>, at: number, by: number): void {
  transaction(db, () => {
    changeSlots(db, hostId, slots, at);
    recordAudit(db, { at, user_id: by, action: "host.slots", target: `host:${hostId}`, detail: { slots } });
  });
}

export function getSlot(db: Db, id: number): HostSlotRow | undefined {
  return one<HostSlotRow>(db, "SELECT * FROM host_slot WHERE id = :id", { id });
}

/** Slots that are not retired, by host and role. */
export function listActiveSlots(db: Db): HostSlotRow[] {
  return all<HostSlotRow>(db, "SELECT * FROM host_slot WHERE retired_at IS NULL ORDER BY host_id, role, slot_no");
}

/** Slots of a role that are not retired, on an enabled host, with no open lease. */
export function listFreeSlots(db: Db, role: SlotRole): HostSlotRow[] {
  return all<HostSlotRow>(
    db,
    `SELECT s.* FROM host_slot s JOIN host h ON h.id = s.host_id
     WHERE s.role = :role AND s.retired_at IS NULL AND h.enabled = 1
       AND NOT EXISTS (SELECT 1 FROM slot_lease l WHERE l.host_slot_id = s.id AND l.released_at IS NULL)
     ORDER BY h.name, s.slot_no`,
    { role },
  );
}

/** Gives a slot to a run. The database refuses a busy or retired slot and a run that already holds one. */
export function acquireLease(db: Db, slotId: number, runId: number, at: number): number {
  return insert(
    db,
    "INSERT INTO slot_lease (host_slot_id, run_id, acquired_at) VALUES (:slot, :run, :at)",
    { slot: slotId, run: runId, at },
  );
}

/** Releases the open lease of a run, if any, at `at` raised to its start. Returns whether a lease was released. */
export function releaseLease(db: Db, runId: number, at: number): boolean {
  return (
    run(
      db,
      "UPDATE slot_lease SET released_at = max(:at, acquired_at) WHERE run_id = :run AND released_at IS NULL",
      { run: runId, at },
    ) > 0
  );
}

export function getOpenLease(db: Db, runId: number): SlotLeaseRow | undefined {
  return one<SlotLeaseRow>(db, "SELECT * FROM slot_lease WHERE run_id = :run AND released_at IS NULL", {
    run: runId,
  });
}

/** Open leases with their slot, for the server view. */
export function listOpenLeases(db: Db): (SlotLeaseRow & { host_id: number; role: SlotRole })[] {
  return all(
    db,
    `SELECT l.*, s.host_id, s.role FROM slot_lease l JOIN host_slot s ON s.id = l.host_slot_id
     WHERE l.released_at IS NULL ORDER BY l.id`,
  );
}
