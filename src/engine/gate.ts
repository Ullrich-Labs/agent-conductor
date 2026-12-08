// Evidence accepted from the core's gate runner and GitHub boundary.

import type { CardInfo } from "./types.ts";

export function hasReportedMerge(card: Pick<CardInfo, "pr_number" | "head_sha" | "task_pull_request">): boolean {
  return card.pr_number !== null && card.task_pull_request === JSON.stringify([card.pr_number, "merged", card.head_sha]);
}

export interface MergeTarget {
  pr_number: number;
  head_sha: string;
  target_branch: string;
  base_sha: string;
}

export interface MergeCandidate extends MergeTarget {
  candidate_sha: string;
}

export interface PullHeadObservation {
  pr_number: number;
  head_sha: string;
  state?: "open" | "closed";
}

export type PullRequestState =
  | { state: "open"; target: MergeTarget; candidate_sha: string | null }
  | { state: "merged"; candidate: MergeCandidate; merged_at?: number }
  | { state: "closed"; pr_number: number; head_sha: string }
  | { state: "unavailable"; observed_head?: PullHeadObservation };

export type GateResult =
  | { state: "passed"; attempt_id: number; checked_out_sha: string; full_gate: true }
  | { state: "failed"; attempt_id: number; checked_out_sha?: string; reason?: string; failing_tests?: readonly string[]; log_excerpt?: string }
  | { state: "cancelled"; attempt_id: number; checked_out_sha?: string };

export type MergeResult = (
  // The REST key identifies the intent whose tested content matched the landing.
  | { state: "merged"; candidate: MergeCandidate; merged_at?: number; external?: true; rest_intent_key?: string }
  | { state: "changed"; observed_target?: MergeTarget }
  | { state: "pending" | "unknown" }
  | { state: "absent" }
  | { state: "invalid_success_evidence" }
) & {
  observed_head?: PullHeadObservation;
  /** The landing SHA supplied by a successful REST reply. */
  rest_accepted_sha?: string;
};

export type GateAttempt = MergeCandidate & {
  id: number;
  card_id: number;
  deadline_at: number;
  invalidated_at: number | null;
  state: "running" | "passed" | "failed";
  queue_head?: 0 | 1;
};

export function sameTarget(a: MergeTarget, b: MergeTarget): boolean {
  return a.pr_number === b.pr_number && a.head_sha === b.head_sha &&
    a.target_branch === b.target_branch && a.base_sha === b.base_sha;
}

export function sameCandidate(a: MergeCandidate, b: MergeCandidate): boolean {
  return sameTarget(a, b) && a.candidate_sha === b.candidate_sha;
}

export function gateOutcome(attempt: GateAttempt, result: GateResult | undefined, now: number) {
  if (attempt.state !== "running" || attempt.invalidated_at !== null) return;
  if (now >= attempt.deadline_at) return "timed_out";
  if (result?.attempt_id !== attempt.id) return;
  if (result.state === "passed" && result.full_gate === true && result.checked_out_sha === attempt.candidate_sha) return "passed";
  return "failed";
}

export function validTarget(target: MergeTarget): boolean {
  return Number.isSafeInteger(target.pr_number) && target.pr_number > 0 &&
    typeof target.target_branch === "string" && target.target_branch.trim() !== "" &&
    validGitHubSha(target.head_sha) && validGitHubSha(target.base_sha);
}

export function validGitHubSha(sha: string): boolean {
  return /^[0-9a-f]{40}$/.test(sha);
}
