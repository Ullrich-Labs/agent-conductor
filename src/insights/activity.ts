import { CLOSED_CARD_STAGES, type FindingSeverity, type RunKind, type WaitingOn } from "../db/enums.ts";
import type { OwnerActionRow } from "../db/people.ts";
import type { ReviewFindingRow, RunRow } from "../db/runs.ts";
import type { StageIntervalRow } from "../db/work.ts";

type ActivityWindow = {
  from: number;
  until: number;
};

interface ActivityFacts {
  /** Each array contains unique rows for the same scope. */
  intervals: readonly Pick<StageIntervalRow, "card_id" | "stage" | "waiting_on" | "entered_at" | "left_at">[];
  runs: readonly Pick<RunRow, "kind" | "started_at" | "ended_at">[];
  findings: readonly Pick<ReviewFindingRow, "severity" | "created_at">[];
  ownerActions: readonly Pick<OwnerActionRow, "needs_owner_id" | "at">[];
}

export function emptyActivity() {
  const cardTimeMs: Record<WaitingOn, number> = {
    agent: 0, slot: 0, dependency: 0, owner: 0, gate: 0, merge: 0, nothing: 0,
  };
  const runTimeMs: Record<RunKind, number> = {
    work: 0, review: 0, fix: 0, gate: 0, merge: 0, triage: 0,
  };
  const reviewFindings: Record<FindingSeverity, number> = { blocker: 0, major: 0, minor: 0, nit: 0 };
  return { timedCards: 0, cardTimeMs, timedRuns: 0, runTimeMs, fixAttemptsStarted: 0, reviewFindings, ownerDecisions: 0 };
}

/**
 * Summarize recorded activity in [from, until) for Insights and the weekly report.
 * The caller supplies the scope and never ends the window after its data snapshot.
 * Durations are summed across cards and can exceed the window length.
 */
export function summarizeActivity(window: ActivityWindow, facts: ActivityFacts) {
  const { from, until } = window;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from >= until) {
    throw new RangeError("Activity requires a nonempty window in epoch milliseconds.");
  }

  const withinWindow = (at: number) => from <= at && at < until;
  const overlapMs = (start: number, end: number | null) =>
    Math.max(0, Math.min(end ?? until, until) - Math.max(start, from));

  const timedCards = new Set<number>();
  const activity = emptyActivity();
  for (const interval of facts.intervals) {
    if (CLOSED_CARD_STAGES.includes(interval.stage)) continue;
    const duration = overlapMs(interval.entered_at, interval.left_at);
    if (duration === 0) continue;
    timedCards.add(interval.card_id);
    activity.cardTimeMs[interval.waiting_on] += duration;
  }
  activity.timedCards = timedCards.size;

  // Run time starts when dispatch was sent. It can overlap card time and includes runtime startup.
  for (const run of facts.runs) {
    if (run.started_at === null) continue;
    const duration = overlapMs(run.started_at, run.ended_at);
    activity.runTimeMs[run.kind] += duration;
    if (duration > 0) activity.timedRuns++;
    if (run.kind === "fix" && withinWindow(run.started_at)) activity.fixAttemptsStarted++;
  }

  for (const finding of facts.findings) {
    if (withinWindow(finding.created_at)) activity.reviewFindings[finding.severity]++;
  }

  for (const action of facts.ownerActions) {
    if (action.needs_owner_id !== null && withinWindow(action.at)) activity.ownerDecisions++;
  }

  return activity;
}
