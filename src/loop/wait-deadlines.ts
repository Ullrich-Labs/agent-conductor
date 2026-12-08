import * as db from "../db/index.ts";
import { advisoryNeed } from "../engine/policy.ts";
import { ALERT_FIRST_ATTEMPT_AT, ALERT_NEED_ID, LABEL_PREDECESSOR, SETTINGS_TEST_TIMEOUT_MS } from "../db/outbox.ts";
import type { AssignResult, Policy, View, WaitReason } from "../engine/index.ts";
import { clearAlertRateLimit, openAlertedNeed } from "./owner-alerts.ts";

type Wait = {
  key: string;
  reason: string;
  deadline: number;
  repeatMs: number;
  cause?: string;
  restartOnCauseChange?: boolean;
  keepDeadline?: boolean;
  notify?: boolean;
  card_id?: number;
  batch_id?: number;
  actions: string[];
  detail?: string;
};

type StoredWait = {
  key: string;
  deadline_at: number | null;
  need_id: number | null;
  is_open: number;
  cause: string;
  dismiss_until: number;
  acknowledge_until: number;
};

const ACKNOWLEDGEMENT_MS = 24 * 60 * 60 * 1_000;

function readWaits(conn: db.Db, prefix: string, at: number): StoredWait[] {
  return db.all<StoredWait>(conn, `SELECT w.*, n.id IS NOT NULL AND n.resolved_at IS NULL AS is_open
    FROM wait_deadline w LEFT JOIN needs_owner n ON n.id = w.need_id
    WHERE w.key GLOB :keys AND (w.deadline_at IS NOT NULL OR w.dismiss_until > :at)`, { keys: `${prefix}*`, at });
}

function clearWait(conn: db.Db, wait: StoredWait, at: number): void {
  if (wait.deadline_at === null) return;
  if (wait.is_open && wait.need_id !== null) {
    db.resolveNeedsOwner(conn, wait.need_id, { resolution: "wait_cleared", resolved_by: null, at });
  }
  db.run(conn, `UPDATE wait_deadline SET deadline_at = NULL, need_id = NULL, detail = NULL, acknowledge_until = 0
    WHERE key = :key`, { key: wait.key });
}

function observeWait(conn: db.Db, wait: Wait, previous: StoredWait | undefined, at: number): void {
  const cause = wait.cause ?? wait.reason;
  if (wait.restartOnCauseChange && previous && previous.cause !== cause) {
    clearWait(conn, previous, at);
    previous = undefined;
  }
  const storedDeadline = previous?.deadline_at ?? wait.deadline;
  const deadline = wait.keepDeadline ? storedDeadline : Math.min(wait.deadline, storedDeadline);
  const acknowledged = previous?.cause === cause ? previous.acknowledge_until : 0;
  const dismissed = previous?.dismiss_until ?? 0;
  const repeat = Math.max(1, wait.repeatMs);
  let need = previous?.need_id ?? null;
  const options = [...wait.actions, "acknowledge", "dismiss"];
  const recommended = wait.actions[0] ?? null;
  if (previous?.is_open && need !== null) {
    db.refreshNeedsOwner(conn, need, wait.reason, options, recommended);
  } else if (at >= Math.max(deadline, acknowledged, dismissed)) {
    const subject = wait.card_id !== undefined ? { card_id: wait.card_id }
      : wait.batch_id !== undefined ? { batch_id: wait.batch_id } : {};
    const cause_event_id = db.recordEvent(conn, { kind: "need.opened", actor: "engine", at, card_id: wait.card_id,
      data: { kind: "wait_overdue", cause: wait.key } });
    need = openAlertedNeed(conn, {
      ...subject, kind: "wait_overdue", reason: wait.reason, cause_event_id,
      options, recommended_action: recommended,
    }, at, wait.notify);
  }
  db.run(conn, `INSERT INTO wait_deadline (key, deadline_at, need_id, detail, card_id, batch_id, cause, repeat_ms, acknowledge_until)
    VALUES (:key, :deadline, :need, :detail, :cardId, :batchId, :cause, :repeat, :acknowledged)
    ON CONFLICT (key) DO UPDATE SET deadline_at = excluded.deadline_at, need_id = excluded.need_id,
      detail = excluded.detail, cause = excluded.cause, repeat_ms = excluded.repeat_ms, acknowledge_until = excluded.acknowledge_until
    WHERE deadline_at IS NOT excluded.deadline_at OR need_id IS NOT excluded.need_id OR detail IS NOT excluded.detail
      OR cause IS NOT excluded.cause OR repeat_ms IS NOT excluded.repeat_ms OR acknowledge_until IS NOT excluded.acknowledge_until`,
  { key: wait.key, deadline, need, detail: wait.detail ?? null, cause, repeat, acknowledged,
    cardId: wait.card_id ?? null, batchId: wait.batch_id ?? null });
}

/** Hide this entry through the repeat interval, or through the acknowledgement of its current cause. */
export function suppressWait(conn: db.Db, needId: number, option: "acknowledge" | "dismiss", at: number): void {
  if (option === "dismiss") {
    db.run(conn, "UPDATE wait_deadline SET dismiss_until = :at + repeat_ms WHERE need_id = :needId", { at, needId });
  } else {
    db.run(conn, "UPDATE wait_deadline SET acknowledge_until = :until WHERE need_id = :needId",
      { until: at + ACKNOWLEDGEMENT_MS, needId });
  }
}

function reconcile(conn: db.Db, prefix: string, waits: Wait[], at: number): void {
  const previous = new Map(readWaits(conn, prefix, at).map((wait) => [wait.key, wait]));
  for (const wait of waits) {
    observeWait(conn, wait, previous.get(wait.key), at);
    previous.delete(wait.key);
  }
  for (const wait of previous.values()) clearWait(conn, wait, at);
}

export function nextWaitDeadline(conn: db.Db): number {
  return db.one<{ deadline: number | null }>(conn, `SELECT min(max(w.deadline_at, w.acknowledge_until, w.dismiss_until)) AS deadline
    FROM wait_deadline w LEFT JOIN needs_owner n ON n.id = w.need_id
    WHERE w.deadline_at IS NOT NULL AND (n.id IS NULL OR n.resolved_at IS NOT NULL)`)?.deadline ?? Infinity;
}

const OWNER_HOLD = { reason: "This card is held until you release it.", actions: ["release_hold"] };
const PR_WAITS: ReadonlySet<WaitReason> = new Set(["pr_unobserved", "work_publication", "fix_publication"]);

export function monitorSchedule(conn: db.Db, at: number, views: View[], result: AssignResult,
  policyFor: (projectId?: number) => Policy): void {
  const waits: Wait[] = [];
  const repeatByProject = new Map<number, number>();
  const repeatFor = (projectId: number) => {
    const cached = repeatByProject.get(projectId);
    if (cached !== undefined) return cached;
    const repeat = policyFor(projectId).deadlines.unknown;
    repeatByProject.set(projectId, repeat);
    return repeat;
  };
  const reasons = new Map(result.waits.map((wait) => [wait.card_id, wait.reason]));
  const trainWaits = new Set(db.all<{ card_id: number }>(conn,
    "SELECT card_id FROM core_wait WHERE cause LIKE 'train:%' AND deadline_at IS NOT NULL").map((row) => row.card_id));
  // Capacity and dependency waits follow the blockers' own deadlines and entries.
  for (const { card } of views) {
    if (!card || trainWaits.has(card.id) || card.publication_run_id != null) continue;
    const reason = reasons.get(card.id);
    if (reason === undefined || !PR_WAITS.has(reason)) continue;
    const repeatMs = repeatFor(card.project_id);
    waits.push({ key: `schedule:card:${card.id}`, card_id: card.id, repeatMs,
      deadline: at + repeatMs, reason: "The current pull request head could not be confirmed.",
      actions: ["view_pull_request", "view_issue", "change_settings"] });
  }
  const parked = db.all<Pick<db.CardRow, "id" | "project_id" | "owner_held" | "hold"> & {
    disabled: number; out_of_batch: number;
  }>(conn, `WITH selected AS (
      SELECT card_id FROM batch_card WHERE state IN ('queued', 'active')
      UNION
      SELECT m.card_id FROM batch_card m JOIN batch b ON b.id = m.batch_id
      WHERE m.state = 'removed' AND b.state = 'stopped'
    )
    SELECT c.id, c.project_id, c.owner_held, c.hold, NOT p.enabled AS disabled,
      member.id IS NULL AS out_of_batch
    FROM card c JOIN project p ON p.id = c.project_id
    LEFT JOIN batch_card member ON member.card_id = c.id AND member.state IN ('queued', 'active')
    WHERE c.stage NOT IN ('done', 'dropped') AND (
      c.hold = 'blocked' OR c.owner_held = 1 OR c.stage <> 'up_next' OR c.id IN (SELECT card_id FROM selected)
    )`);
  const undecided = new Set(db.listOpenNeedsOwner(conn)
    .filter((need) => need.card_id !== null && !advisoryNeed(need.kind)).map((need) => need.card_id));
  const activeRuns = new Set(db.listOpenRuns(conn).map((run) => run.card_id));
  for (const card of parked) {
    if (undecided.has(card.id)) continue;
    if (!card.owner_held && card.hold !== "blocked" && ((!card.disabled && !card.out_of_batch) || activeRuns.has(card.id))) continue;
    const repeatMs = repeatFor(card.project_id);
    if (card.owner_held) {
      waits.push({ key: `schedule:held:${card.id}`, card_id: card.id, deadline: at, repeatMs, ...OWNER_HOLD });
    } else if (card.hold === "blocked") {
      waits.push({ key: `schedule:held:${card.id}`, card_id: card.id, deadline: at, repeatMs,
        reason: "This card is blocked by a stored hold.", actions: ["release_hold", "view_issue"] });
    } else {
      waits.push({ key: `schedule:parked:${card.id}`, card_id: card.id, repeatMs, deadline: at + repeatMs,
        reason: card.disabled ? "This card is waiting for its project to be enabled."
          : "This work is outside an active batch. Add it to a batch to continue.",
        actions: card.disabled ? ["change_settings"] : ["add_to_new_batch", "view_batches", "view_issue"] });
    }
  }
  const batches = db.all<Pick<db.BatchRow, "id" | "project_id" | "state"> & { enabled: number }>(conn,
    `SELECT DISTINCT b.id, b.project_id, b.state, p.enabled FROM batch_card m
      JOIN batch b ON b.id = m.batch_id JOIN project p ON p.id = b.project_id
      WHERE m.state IN ('queued', 'active') AND b.state IN ('draft', 'paused')`);
  for (const batch of batches) {
    const repeatMs = repeatFor(batch.project_id);
    waits.push({ key: `schedule:batch:${batch.id}`, batch_id: batch.id, repeatMs, deadline: at + repeatMs,
      cause: `${batch.state}:${batch.enabled}`,
      reason: batch.state === "draft" ? "The batch is waiting to be started." : "The batch is paused.",
      actions: batch.enabled ? [batch.state === "draft" ? "start_batch" : "resume_batch"] : ["change_settings"] });
  }
  const closedTasks = db.all<{ id: number; project_id: number; accepted_at: number }>(conn, `
    SELECT c.id, c.project_id, max(n.resolved_at) AS accepted_at FROM card c
    JOIN needs_owner n ON n.card_id = c.id AND n.kind = 'task_closed' AND n.resolution = 'wait_for_pr'
    WHERE c.stage NOT IN ('done', 'dropped') AND c.pr_number IS NULL
      AND (c.task_issue IS NULL OR json_extract(c.task_issue, '$.state') IN ('closed', 'unavailable'))
      AND NOT EXISTS (SELECT 1 FROM run r WHERE r.card_id = c.id AND r.state IN ('reserved', 'starting', 'unknown', 'running'))
      AND c.publication_run_id IS NULL AND c.owner_held = 0 GROUP BY c.id`);
  for (const card of closedTasks) {
    const repeatMs = repeatFor(card.project_id);
    waits.push({ key: `schedule:closed-task:${card.id}`, card_id: card.id, repeatMs,
      cause: String(card.accepted_at), deadline: card.accepted_at + repeatMs, restartOnCauseChange: true,
      reason: "The issue closed and its pull request still has not been seen.", actions: ["view_issue", "change_settings"] });
  }
  reconcile(conn, "schedule:", waits, at);
}

/** Automatic attempts share a deadline until the owner explicitly restarts delivery or lookup. */
export function monitorOutbox(conn: db.Db, at: number, policyFor: (projectId?: number) => Policy, alertsEnabledSince: number | null): void {
  const waits: Wait[] = [];
  const reasons = {
    alert: "An owner notification could not be delivered.",
    comment: "A GitHub issue comment has not been delivered.",
    label: "A GitHub issue label change has not been delivered.",
    review_summary: "The review summary has not been published to GitHub.",
    review_approval: "The GitHub approval has not been published.",
  };
  const rows = db.all<db.OutboxRow & {
    kind: keyof typeof reasons; project_id: number | null; batch_id: number | null; first_alert_attempt: number | null;
  }>(conn, `
    SELECT item.*, coalesce(c.project_id, b.project_id) AS project_id, n.batch_id,
      CASE WHEN item.kind = 'alert' THEN ${ALERT_FIRST_ATTEMPT_AT} END AS first_alert_attempt
    FROM outbox item
    LEFT JOIN card c ON c.id = item.card_id
    LEFT JOIN needs_owner n ON item.kind = 'alert' AND n.id = ${ALERT_NEED_ID}
    LEFT JOIN batch b ON b.id = n.batch_id
    WHERE item.kind IN ('comment', 'label', 'review_summary', 'review_approval', 'alert')
      AND item.state IN ('pending', 'sending', 'unknown', 'failed')
      AND (item.kind <> 'alert' OR (:hasNotifier AND n.id IS NOT NULL AND n.resolved_at IS NULL AND n.acknowledged_at IS NULL
        AND (item.state IN ('failed', 'unknown') OR ${ALERT_FIRST_ATTEMPT_AT} IS NOT NULL
          OR (item.state = 'pending' AND item.attempts > 0))))
      AND NOT (item.kind = 'label' AND item.state = 'failed' AND item.last_error IS 'lookup_unclear')
      AND NOT (${LABEL_PREDECESSOR})
      AND NOT (item.kind = 'comment' AND item.state = 'failed' AND item.last_error IS 'lookup_unclear' AND EXISTS (
        SELECT 1 FROM needs_owner legacy WHERE legacy.card_id = item.card_id AND legacy.kind = 'delivery_unclear'
          AND legacy.reason = printf('Could not confirm delivery of comment (outbox item %d)', item.id)
          AND (legacy.resolved_at IS NULL OR legacy.resolution IS 'acknowledge')
      ))
    ORDER BY item.id`, { hasNotifier: Number(alertsEnabledSince !== null) });
  for (const row of rows) {
    const subject = row.card_id !== null ? { card_id: row.card_id } : row.batch_id !== null ? { batch_id: row.batch_id } : {};
    const unclearAlert = row.kind === "alert" && (row.state === "unknown" || row.last_error === "lookup_unclear");
    const actions = row.state === "failed" || unclearAlert || alertPausedByProvider(row) ? outboxRecoveryActions(row) : [];
    const repeatMs = policyFor(row.project_id ?? undefined).deadlines.unknown;
    const start = row.kind === "alert" ? Math.max(row.first_alert_attempt ?? row.created_at, alertsEnabledSince ?? 0) : row.created_at;
    waits.push({ key: `outbox:${row.id}`, ...subject, repeatMs,
      cause: row.state === "failed" ? `failed:${row.last_error}` : "in_progress",
      deadline: row.state === "failed" ? at : start + repeatMs, keepDeadline: row.state !== "failed",
      reason: unclearAlert ? "An owner notification's delivery could not be confirmed."
        : row.last_error === "alert_token_unreadable" ? "An owner notification could not be delivered. ntfy token unreadable."
          : reasons[row.kind], notify: row.kind !== "alert",
      actions: [...actions, "change_settings", ...(row.card_id === null ? [] : ["view_issue"])],
    });
  }
  reconcile(conn, "outbox:", waits, at);
}

function alertPausedByProvider(row: db.OutboxRow): boolean {
  return row.kind === "alert" && row.state === "pending" && row.last_error === "alert_rate_limited";
}

function outboxRecoveryActions(row: db.OutboxRow): string[] {
  if (row.kind === "alert" && (row.state === "unknown" || row.last_error === "lookup_unclear")) {
    return ["check_delivery", "confirm_delivery", "retry_alert_possible_duplicate", "skip_delivery"];
  }
  if (row.last_error === "lookup_unclear") return ["check_delivery", "confirm_delivery", "skip_delivery"];
  if (row.last_error === "unsupported_action") return ["skip_delivery"];
  return ["retry_delivery", "skip_delivery"];
}

/** An uncertain alert can be sent again only by the owner explicitly accepting a possible duplicate. */
export function decideDelivery(conn: db.Db, needId: number, option: string, at: number): boolean {
  const wait = db.one<{ key: string }>(conn, "SELECT key FROM wait_deadline WHERE need_id = :needId", { needId });
  const id = wait?.key.startsWith("outbox:") ? Number(wait.key.slice("outbox:".length)) : NaN;
  const row = Number.isSafeInteger(id) ? db.getOutbox(conn, id) : undefined;
  if (!row || (row.state !== "failed" && !(row.kind === "alert" && row.state === "unknown") && !alertPausedByProvider(row)) ||
      !outboxRecoveryActions(row).includes(option)) return false;
  if (option === "confirm_delivery") return db.moveOutbox(conn, id, row.state, "sent", { sent_at: at, last_error: "owner_confirmed_applied" });
  if (option === "skip_delivery") return db.moveOutbox(conn, id, row.state, "cancelled", { last_error: "owner_stopped_checking" });
  const moved = db.moveOutbox(conn, id, row.state, option === "check_delivery" ? "unknown" : "pending", {
    ...(option !== "check_delivery" && { attempts: 0 }), lookup_attempts: 0, next_attempt_at: at,
    last_error: option === "check_delivery" ? "lookup_unclear" : null,
  });
  if (moved) {
    db.run(conn, "UPDATE wait_deadline SET deadline_at = :at + repeat_ms WHERE need_id = :needId", { at, needId });
    if (row.kind === "alert") {
      if (option === "check_delivery") {
        db.run(conn, "UPDATE outbox SET payload = json_set(payload, '$.recoveryStartedAt', :at) WHERE id = :id", { at, id });
      } else {
        clearAlertRateLimit(conn, row, at);
        db.run(conn, "UPDATE outbox SET payload = json_remove(payload, '$.recoveryStartedAt') WHERE id = :id", { id });
      }
    }
  }
  return moved;
}

/** A failed poll is evidence of an ongoing wait until the same source answers again. */
export function recordIntegrationWait(conn: db.Db, key: string,
  failure: Pick<Wait, "reason" | "deadline" | "repeatMs"> | null, at: number): void {
  const previous = readWaits(conn, key, at).find((wait) => wait.key === key);
  if (failure === null) {
    if (previous) clearWait(conn, previous, at);
    return;
  }
  const wait = { key, ...failure, actions: ["change_settings"] };
  observeWait(conn, { ...wait, detail: JSON.stringify(wait) }, previous, at);
}

export function monitorSettingsWaits(conn: db.Db, at: number): void {
  const settings = db.all<{ job_id: number; pairing: number; notify: number; state: db.OutboxState;
    created_at: number }>(conn, `WITH jobs AS (
      SELECT id AS job_id,
        json_type(payload, '$.pairing') IS NOT NULL AS pairing,
        json_extract(payload, '$.notify') IS NOT 0 AS notify, state, created_at,
        row_number() OVER (PARTITION BY json_extract(payload, '$.target'), json_extract(payload, '$.id'),
          json_type(payload, '$.pairing') IS NOT NULL ORDER BY id DESC) AS latest
      FROM outbox WHERE kind = 'settings_test'
    ) SELECT * FROM jobs WHERE latest = 1 AND state IN ('pending', 'sending', 'unknown', 'failed')`);
  reconcile(conn, "settings:", settings.map((job) => ({
    key: `settings:${job.job_id}`, repeatMs: SETTINGS_TEST_TIMEOUT_MS,
    notify: Boolean(job.notify),
    cause: job.state === "failed" ? "failed" : "in_progress",
    deadline: job.state === "failed" ? at : job.created_at + SETTINGS_TEST_TIMEOUT_MS,
    reason: job.pairing ? "Runtime server pairing has not completed successfully."
      : "A connection test in Settings has not completed successfully.",
    actions: ["change_settings"],
  })), at);
}

export function monitorIntegrations(conn: db.Db, at: number): void {
  const polls = db.all<{ detail: string }>(conn, "SELECT detail FROM wait_deadline WHERE deadline_at IS NOT NULL AND key GLOB 'poll:*'");
  const projectIds = new Set(db.listProjects(conn).filter((p) => p.enabled).map((p) => p.id));
  const hostIds = new Set(db.listHosts(conn).filter((h) => h.enabled).map((h) => h.id));
  const activePolls = polls.map(({ detail }) => ({ ...JSON.parse(detail) as Wait, detail })).filter(({ key }) => {
    const [, target, id] = key.split(":");
    return (target === "source" ? projectIds : hostIds).has(Number(id));
  });
  reconcile(conn, "poll:", activePolls, at);
}
