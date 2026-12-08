import * as db from "../db/index.ts";
import { ALERT_NEED_ID } from "../db/outbox.ts";
import type { Policy } from "../engine/index.ts";
import type { AlertAttempt, Notifier } from "./ports.ts";

export const ALERT_RECOVERY_INTERVAL_MS = 5 * 60_000;
export const OWNER_ALERTS_ENABLED = "owner_alerts.enabled";
const ALERT_RECOVERY_WINDOW_MS = 24 * 60 * 60_000;

type AlertDeliveryTimes = { firstAttemptAt?: number; lastAttemptAt?: number; lastDestination?: string | null; recoveryStartedAt?: number };

function alertTimes(row: db.OutboxRow): AlertDeliveryTimes | null {
  return JSON.parse(row.payload) as AlertDeliveryTimes | null;
}

export function lastAlertAttempt(row: db.OutboxRow): AlertAttempt | undefined {
  const times = alertTimes(row);
  if (typeof times?.lastAttemptAt === "number") return { at: times.lastAttemptAt, destination: times.lastDestination ?? null };
}

export function alertRecoveryEndsAt(row: db.OutboxRow, fallbackStart?: number): number {
  const start = alertTimes(row)?.recoveryStartedAt ?? fallbackStart;
  return start === undefined ? -Infinity : start + ALERT_RECOVERY_WINDOW_MS;
}

/** An interrupted legacy send can begin recovery even if it predates attempt timestamps. */
export function startAlertLookupRecovery(conn: db.Db, row: db.OutboxRow, at: number): number {
  const existing = alertRecoveryEndsAt(row);
  if (Number.isFinite(existing)) return existing;
  db.run(conn, "UPDATE outbox SET payload = json_set(payload, '$.recoveryStartedAt', :at) WHERE id = :id",
    { at, id: row.id });
  return alertRecoveryEndsAt(row, at);
}

/** Expire failed lookups on time even if a destination-wide pause extends past their own horizon. */
export function monitorAlertLookupRecovery(conn: db.Db, at: number): number {
  const waiting = `kind = 'alert' AND state = 'unknown'
    AND last_error IN ('alert_lookup_unavailable', 'alert_rate_limited')`;
  const end = "json_extract(payload, '$.recoveryStartedAt') + :window";
  const window = ALERT_RECOVERY_WINDOW_MS;
  db.run(conn, `UPDATE outbox SET state = 'failed', last_error = 'lookup_unclear', next_attempt_at = NULL
    WHERE ${waiting} AND ${end} <= :at`, { window, at });
  return db.one<{ next: number | null }>(conn, `SELECT min(${end}) AS next FROM outbox WHERE ${waiting}`, { window })?.next ?? Infinity;
}

export function recordAlertAttempt(conn: db.Db, id: number, at: number, destination: string | undefined): boolean {
  return db.run(conn, `UPDATE outbox SET payload = json_set(payload,
      '$.firstAttemptAt', coalesce(json_extract(payload, '$.firstAttemptAt'), :at),
      '$.recoveryStartedAt', coalesce(json_extract(payload, '$.recoveryStartedAt'), :at),
      '$.lastAttemptAt', :at, '$.lastDestination', :destination)
    WHERE id = :id AND kind = 'alert' AND state = 'sending'`, { id, at, destination: destination ?? null }) === 1;
}

function enqueue(conn: db.Db, need: number, card: number | undefined, reason: "opened" | "aging", at: number): void {
  const marker = db.alertDedupeKey(need, reason);
  db.enqueueOutbox(conn, { kind: "alert", dedupe_key: marker,
    payload: { needs_owner_id: need, reason }, card_id: card }, at);
}

/** Called in the entry's write transaction by every engine path that opens a Needs you entry. */
export function openAlertedNeed(conn: db.Db, entry: db.NewNeedsOwner, at: number, notify = true): number {
  const id = db.openNeedsOwner(conn, entry, at);
  if (notify) enqueue(conn, id, entry.card_id, "opened", at);
  return id;
}

export function alertsEnabledSince(notifier: Notifier | undefined): number | null {
  if (!notifier) return null;
  return notifier.enabledSince ? notifier.enabledSince() : 0;
}

const pacingSetting = (destination?: string) => `owner_alerts.next_request:${destination ?? "default"}`;
const rateLimitSetting = (destination?: string) => `owner_alerts.rate_limit:${destination ?? "default"}`;

export function alertLaneReadyAt(conn: db.Db, notifier: Notifier | undefined): number {
  return notifier ? Math.max(db.getSettingValue<number>(conn, pacingSetting(notifier.destination)) ?? 0,
    db.getSettingValue<number>(conn, rateLimitSetting(notifier.destination)) ?? 0) : 0;
}

/** The caller holds the engine write transaction. A shorter delay cannot override an existing one. */
export function pauseAlertLane(conn: db.Db, notifier: Notifier, until: number, at: number, cause: "pacing" | "provider" = "pacing"): void {
  const setting = cause === "provider" ? rateLimitSetting(notifier.destination) : pacingSetting(notifier.destination);
  if (until > (db.getSettingValue<number>(conn, setting) ?? 0)) db.writeSettingValue(conn, setting, until, at, null);
}

/** An explicit retry overrides the destination's provider pause and keeps normal publish pacing. */
export function clearAlertRateLimit(conn: db.Db, row: db.OutboxRow, at: number): void {
  const destination = db.getSettingValue<unknown>(conn, OWNER_ALERTS_ENABLED);
  const setting = rateLimitSetting(typeof destination === "string" ? destination : lastAlertAttempt(row)?.destination ?? undefined);
  if ((db.getSettingValue<number>(conn, setting) ?? 0) > at) db.writeSettingValue(conn, setting, at, at, null);
}

/** Advance the alert deadline using the original delivery receipt, including after restart. */
export function monitorAlertAging(conn: db.Db, at: number, policyFor: (projectId?: number) => Policy): number {
  const sent = db.all<{ need_id: number; card_id: number | null; project_id: number | null; sent_at: number }>(conn, `
    SELECT n.id AS need_id, n.card_id, coalesce(c.project_id, b.project_id) AS project_id, max(n.opened_at, item.sent_at) AS sent_at
    FROM needs_owner n JOIN outbox item ON ('alert:needs_owner:' || n.id) = item.dedupe_key
    LEFT JOIN card c ON c.id = n.card_id LEFT JOIN batch b ON b.id = n.batch_id
    WHERE n.resolved_at IS NULL AND n.acknowledged_at IS NULL AND item.kind = 'alert' AND item.state = 'sent'
      AND NOT EXISTS (SELECT 1 FROM outbox aging WHERE (item.dedupe_key || ':aging') = aging.dedupe_key)`);
  let next = Infinity;
  for (const row of sent) {
    const due = row.sent_at + policyFor(row.project_id ?? undefined).deadlines.unknown;
    if (due <= at) enqueue(conn, row.need_id, row.card_id ?? undefined, "aging", at);
    else next = Math.min(next, due);
  }
  return next;
}

/** Resolved alerts can no longer be sent. Keep uncertain sends available for reconciliation. */
export function retirePendingAlerts(conn: db.Db): void {
  db.run(conn, `UPDATE outbox AS item SET state = 'cancelled', next_attempt_at = NULL
    WHERE item.kind = 'alert' AND item.state = 'pending'
      AND EXISTS (SELECT 1 FROM needs_owner n WHERE n.id = ${ALERT_NEED_ID}
        AND (n.resolved_at IS NOT NULL OR n.acknowledged_at IS NOT NULL))`);
}
