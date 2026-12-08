import { one, type Db } from "../db/index.ts";
import { ALERT_NEED_ID } from "../db/outbox.ts";
import type { OwnerAlertHealth } from "../settings/contract.ts";

export interface AlertAvailability {
  enabled(): boolean;
  canTest: boolean;
  canEnable: boolean;
  channel?: { destination: string; secretName: string };
}

export const NO_ALERTS: AlertAvailability = { enabled: () => false, canTest: false, canEnable: false };

export function readOwnerAlertHealth(db: Db, enabled: boolean): OwnerAlertHealth {
  const { unreadable, ...counts } = one<Omit<OwnerAlertHealth, "enabled" | "text"> & { unreadable: number }>(db, `
    WITH alerts AS (
      SELECT item.state, item.sent_at, item.last_error,
        n.acknowledged_at IS NULL AND n.resolved_at IS NULL AS active,
        n.acknowledged_at IS NOT NULL OR n.resolved_by IS NOT NULL AS acknowledged,
        w.need_id IS NOT NULL AND w.deadline_at IS NOT NULL AS overdue
      FROM outbox item JOIN needs_owner n ON n.id = ${ALERT_NEED_ID}
      LEFT JOIN wait_deadline w ON w.key = 'outbox:' || item.id WHERE item.kind = 'alert'
    )
    SELECT count(*) FILTER (WHERE active AND state IN ('pending', 'sending')) AS pending,
      count(*) FILTER (WHERE active AND state = 'sent') AS sent,
      count(*) FILTER (WHERE active AND state = 'failed') AS failed,
      count(*) FILTER (WHERE active AND state = 'failed' AND last_error = 'alert_token_unreadable') AS unreadable,
      count(*) FILTER (WHERE active AND state = 'unknown') AS unconfirmed,
      count(*) FILTER (WHERE active AND state = 'pending' AND last_error IS NOT NULL AND last_error <> 'alert_disabled') AS retrying,
      count(*) FILTER (WHERE active AND overdue AND state IN ('pending', 'sending')) AS overdue,
      count(*) FILTER (WHERE acknowledged) AS acknowledged, max(sent_at) AS lastSentAt FROM alerts`)!;
  const status = enabled ? "Delivery is on." : "Delivery is off.";
  const details = [
    counts.failed ? `${counts.failed} failed.` : "",
    unreadable ? "ntfy token unreadable. Check the key store or replace the token." : "",
    counts.unconfirmed ? `${counts.unconfirmed} unconfirmed.` : "",
    counts.pending ? `${counts.pending} queued.` : "",
    counts.retrying ? `${counts.retrying} retrying.` : "",
    counts.overdue ? `${counts.overdue} overdue.` : "",
  ].filter(Boolean);
  return { enabled, ...counts, text: [status, ...details].join(" ") };
}
