import { all, listAudit, listOpenRuns, type AuditRow, type Db } from "../db/index.ts";
import { compareBatches } from "../now/apply.ts";
import { AUDIT_LIMIT, PROJECT_TEST_PASSED, type AuditEntry, type Choices, type SettingsSnapshot, type SlotCounts } from "../settings/contract.ts";
import { assembleNeutral } from "../settings/projection.ts";
import type { readBoardRows } from "./board-rows.ts";
import { CONNECTIONS, GITHUB_REVIEWER_CONNECTION, NTFY_CONNECTION, projectRules, readSettingsTests, testView, type TestRequest } from "./settings-data.ts";
import { NO_ALERTS, readOwnerAlertHealth } from "./owner-alert-health.ts";

const AUDIT_ACTIONS = new Map([
  ["secret.set", "Replaced key"], ["secret.rotate", "Rotated key encryption"], ["setting.set", "Changed a setting"],
  ["project.create", "Added project"], ["project.enabled", "Changed project"], ["project.edit", "Changed project"],
  ["host.create", "Added server"], ["host.enabled", "Changed server availability"], ["host.slots", "Changed slots"],
  ["host.pair_requested", "Requested runtime pairing"], ["host.paired", "Paired runtime environment"],
  ["host.pair_failed", "Runtime pairing failed"],
  ["slot.add", "Added slot"], ["slot.retire", "Retired slot"],
  ["user.create", "Added account"], ["user.role", "Changed role"], ["user.enabled", "Changed account availability"],
  ["user.password.change", "Changed password"], ["user.password.reset", "Reset password"],
  ["session.start", "Signed in"], ["session.end", "Signed out"], ["session.end_all", "Ended all sessions"],
]);

function auditEntry(row: AuditRow, user: string, names: Map<string, string>): AuditEntry {
  const detail = row.detail === null ? null : JSON.parse(row.detail) as
    Partial<{ enabled: boolean; from: string; to: string; slots: Partial<Record<keyof SlotCounts, number>>;
      reason: NonNullable<TestRequest["pairing"]>["reason"] }> | null;
  let action = AUDIT_ACTIONS.get(row.action) ?? "Recorded an account or settings change";
  if (row.action === "host.enabled" && typeof detail?.enabled === "boolean") {
    action = detail.enabled ? "Enabled server" : "Disabled server";
  }
  const slots = detail?.slots;
  const slotText = slots && (row.action === "host.slots" || row.action === "host.create")
    ? (["worker", "reviewer", "gate"] as const).filter((role) => Number.isSafeInteger(slots[role]))
      .map((role) => `${role} ${slots[role]}`).join(", ") : null;
  const pairingReason = detail?.reason === "initial_pairing" ? "Initial environment pairing"
    : detail?.reason === "replace_identity" ? "Replace the paired environment identity" : null;
  return {
    id: row.id, at: row.at, user, action, target: names.get(row.target) ?? "The app",
    detail: slotText || pairingReason,
  };
}

export function readSettings(
  db: Db, rows: ReturnType<typeof readBoardRows>, timezone: string, choices: Choices,
  blockedReportRelays?: ReadonlySet<number>,
  githubReviewPublication = false,
  isCliServer?: (name: string) => boolean,
  alertAvailability = NO_ALERTS,
): SettingsSnapshot {
  const relayWarningHosts = new Set(blockedReportRelays?.size
    ? listOpenRuns(db).filter((run) => blockedReportRelays.has(run.id)).map((run) => run.host_id) : []);
  const userNames = new Map(all<{ id: number; name: string }>(db, "SELECT id, name FROM user").map((u) => [u.id, u.name]));
  // Select replacement metadata only. This query cannot read encrypted material or its length.
  const secrets = new Map(all<{ name: string; updated_at: number; updated_by: number | null; replacement_revision: number }>(db,
    "SELECT name, updated_at, updated_by, replacement_revision FROM secret").map((s) => [s.name, s]));
  const tests = readSettingsTests(db);
  const names = new Map([
    ...rows.projects.map((p) => [`project:${p.id}`, p.repo] as const),
    ...rows.hosts.map((h) => [`host:${h.id}`, h.name] as const),
    ...Array.from(userNames, ([id, name]) => [`user:${id}`, name] as const),
    ...CONNECTIONS.map((c) => [`secret:${c.secretName}`, `${c.name} ${c.label.toLowerCase()}`] as const),
    ...(alertAvailability.channel ? [[`secret:${alertAvailability.channel.secretName}`, NTFY_CONNECTION.name] as const] : []),
  ]);
  const counts = new Map<number, SlotCounts>();
  for (const slot of rows.schedulerSlots) {
    const totals = counts.get(slot.host_id) ?? emptyCounts();
    totals[slot.role].total++;
    if (slot.run_id !== null) totals[slot.role].busy++;
    counts.set(slot.host_id, totals);
  }
  return assembleNeutral({
    boot: "", seq: 0, now: 0, timezone,
    connections: CONNECTIONS.filter((c) => githubReviewPublication || c.id !== GITHUB_REVIEWER_CONNECTION.id).map((c) => {
      const ownerAlerts = c.id === NTFY_CONNECTION.id;
      const channel = ownerAlerts ? alertAvailability.channel : undefined;
      const secretName = ownerAlerts ? channel?.secretName : c.secretName;
      const keyInfo = secretName === undefined ? undefined : secrets.get(secretName);
      const history = ownerAlerts && !channel ? undefined : tests("connection", c.id, channel?.destination);
      const checkedKey = history?.finished ? (JSON.parse(history.finished.payload) as TestRequest).keyRevision : null;
      const success = c.id === GITHUB_REVIEWER_CONNECTION.id || ownerAlerts ? c.okLine : undefined;
      const health = ownerAlerts ? readOwnerAlertHealth(db, alertAvailability.enabled()) : undefined;
      return {
        ...c,
        keys: [{
          name: "token", label: c.label, set: keyInfo !== undefined,
          updatedAt: keyInfo?.updated_at ?? null, updatedBy: userNames.get(keyInfo?.updated_by ?? 0) ?? null,
        }],
        test: testView(history?.latest, success), lastFinished: testView(history?.finished, success),
        staleTest: checkedKey !== null && checkedKey !== keyInfo?.replacement_revision,
        ...(health && {
          ownerAlerts: channel ? health : { ...health, text: `${health.text} Set the HTTPS URL of a private ntfy topic in server configuration.` },
          alertTestBlocked: alertAvailability.canTest ? null : "Configure a private ntfy topic to set up owner alerts.",
          alertEnableBlocked: !alertAvailability.canEnable ? "Configure ntfy, the key store and the engine to turn on delivery."
            : !keyInfo && !alertAvailability.enabled() ? "Add the access token first." : null,
        }),
      };
    }),
    projects: rows.projects.map((p) => {
      const batch = rows.batches.filter((b) => b.project_id === p.id && (b.state === "running" || b.state === "paused"))
        .map((b) => ({ id: b.id, state: b.state, startedAt: b.started_at, finishedAt: b.finished_at, name: b.name }))
        .sort(compareBatches)[0];
      return {
        id: p.id, repo: p.repo, defaultBranch: p.default_branch, enabled: Boolean(p.enabled), rules: projectRules(db, p, rows.policy),
        openCards: rows.cards.filter((c) => c.project_id === p.id && c.closed_at === null).length,
        batchText: batch ? `${batch.name} ${batch.state}` : null, test: testView(tests("project", p.id)?.latest, PROJECT_TEST_PASSED),
      };
    }),
    servers: rows.hosts.map((h) => {
      const history = tests("server", h.id);
      return {
        id: h.id, name: h.name, enabled: Boolean(h.enabled), reachable: h.state === "online", cancelConfirmation: h.cancel_confirmation,
        reportRelayWarning: relayWarningHosts.has(h.id),
        cliSsh: isCliServer?.(h.name),
        identityState: h.runtime_identity_state ?? undefined,
        checkedAt: h.health_checked_at, test: testView(history?.latest), slots: counts.get(h.id) ?? emptyCounts(),
      };
    }),
    audit: listAudit(db, AUDIT_LIMIT).map((row) => auditEntry(row, userNames.get(row.user_id ?? 0) ?? "The app", names)),
  }, choices);
}

function emptyCounts(): SlotCounts {
  return { worker: { total: 0, busy: 0 }, reviewer: { total: 0, busy: 0 }, gate: { total: 0, busy: 0 } };
}
