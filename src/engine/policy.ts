// Policy defaults (engine.md section 8), the "needs you" options (section 5) and the launch key.

import type { DispatchKind, NeedKind, Policy } from "./types.ts";

const MINUTE = 60_000;
export const DEFECT_FOLLOWUP_MS = 7 * 24 * 60 * MINUTE;

/** The default policy. The installation id comes from the setting `installation_id`. */
export function defaultPolicy(installationId: string): Policy {
  const route = { runtime: "default", model: "default", effort: "default" };
  return {
    installation_id: installationId,
    deadlines: {
      reserved: 2 * MINUTE,
      starting: 2 * MINUTE,
      unknown: 10 * MINUTE,
      cancel: 5 * MINUTE,
      running: { work: 120 * MINUTE, review: 45 * MINUTE, fix: 60 * MINUTE },
    },
    max_attempts: { work: 2, review: 2, fix: 2 },
    max_nudges: 1,
    max_fix_rounds: 3,
    gate: "off",
    merge: "owner",
    routing: { work: { ...route }, review: { ...route }, fix: { ...route } },
    reviewer_other_server: true,
  };
}

/** Option ids per entry kind, recommended first (now-screen-data.md section 4.3). */
export const NEED_OPTIONS: Readonly<Record<NeedKind, readonly string[]>> = {
  wait_overdue: ["dismiss", "acknowledge", "add_to_new_batch", "start_batch", "resume_batch", "release_hold", "change_settings", "view_issue", "view_dependency", "view_pull_request", "view_batches", "retry_delivery", "check_delivery", "confirm_delivery", "skip_delivery", "retry_alert_possible_duplicate"],
  gate_failed: ["retry_gate", "hold", "drop"],
  merge_wait: ["check_merge", "hold", "drop"],
  merge_conflict: ["acknowledge", "check_merge", "drop"],
  train_stalled: ["check_train", "hold", "drop"],
  ready_to_merge: ["merge_on_github", "send_back"],
  run_overdue: ["wait_longer", "cancel_retry", "cancel_hold"],
  start_unclear: ["look_again", "confirm_missing", "hold"],
  cancel_unclear: ["look_again", "treat_as_gone"],
  host_unhealthy: ["change_settings"],
  fix_not_published: ["check_publication", "rerun_fix", "hold", "review_current_head"],
  pr_not_observed: ["check_publication", "rerun_work", "hold", "review_current_head"],
  review_head_churn: ["retry_review", "hold"],
  run_failed: ["retry", "hold", "drop"],
  attempts_used: ["one_more", "hold", "drop"],
  fix_rounds_used: ["one_more", "hold", "drop"],
  pr_closed: ["drop", "continue_new_pr"],
  blocked: ["remove_dependency", "drop"],
  cannot_place: ["change_settings", "hold"],
  batch_stuck: ["check_batch", "stop_batch"],
  awaiting_pr: ["open_pr_on_github", "drop"],
  task_closed: ["wait_for_pr", "drop"],
  task_issue_access: ["view_issue", "change_settings", "acknowledge"],
  delivery_unclear: ["acknowledge"],
  label_delivery_unclear: ["label_applied", "label_not_applied"],
  report_application_failed: ["acknowledge"],
  processing_failed: ["acknowledge"],
};

/** Options that are links in the screen; deciding them is refused. */
export const LINK_OPTIONS: readonly string[] = ["merge_on_github", "change_settings", "open_pr_on_github", "view_issue", "view_dependency", "view_pull_request", "view_batches"];

/** Resolutions that allow one more try of a kind beyond `max_attempts`. */
export const ATTEMPT_GRANTS: readonly (readonly [NeedKind, string])[] = [
  ["attempts_used", "one_more"],
  ["fix_not_published", "rerun_fix"],
  ["pr_not_observed", "rerun_work"],
  ["run_failed", "retry"],
  ["run_overdue", "cancel_retry"],
];

/** The launch key of an attempt; the same format as `launchKey` in src/db/runs.ts. */
export function launchKey(installationId: string, cardId: number, kind: DispatchKind, attempt: number): string {
  return `${installationId}:card-${cardId}:${kind}:${attempt}`;
}

/** These entries report a cause without changing which work can proceed. */
export function advisoryNeed(kind: string): boolean {
  return kind === "wait_overdue" || kind === "host_unhealthy";
}
