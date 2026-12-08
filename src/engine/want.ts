// want(view, policy): what a card needs next and why it waits (engine.md sections 2 and 5).

import { ATTEMPT_GRANTS, launchKey } from "./policy.ts";
import type {
  AgentKind,
  CardInfo,
  CardStage,
  DependencyInfo,
  DispatchKind,
  FindingInfo,
  Id,
  NeedInfo,
  NeedKind,
  PullRequestSelection,
  Policy,
  RunInfo,
  RunKind,
  RunState,
  View,
  WaitReason,
  WaitingOn,
  Want,
} from "./types.ts";

const OPEN: readonly RunState[] = ["reserved", "starting", "running", "unknown"];

export function isOpen(state: RunState): boolean {
  return OPEN.includes(state);
}

export function isFinalStage(stage: CardStage): boolean {
  return stage === "done" || stage === "dropped";
}

const byId = <T extends { id: number }>(a: T, b: T): number => a.id - b.id;

/** A copy of the view with every list sorted by id, so no result depends on the order of the input lists. */
export function canonical(view: View): View {
  return {
    card: view.card === null ? null : { ...view.card },
    runs: [...view.runs].sort(byId).map((r) => ({ ...r })),
    findings: [...view.findings].sort(byId).map((f) => ({ ...f })),
    needs: [...view.needs].sort(byId).map(copyNeed),
    dependencies: [...view.dependencies].sort((a, b) => a.card_id - b.card_id).map((d) => ({ ...d })),
    membership: view.membership === null ? null : { ...view.membership },
    batch:
      view.batch === null
        ? null
        : {
            ...view.batch,
            members: [...view.batch.members].sort(byId).map((m) => ({ ...m })),
            open_runs: [...view.batch.open_runs].sort(byId).map((r) => ({ ...r })),
            needs: [...view.batch.needs].sort(byId).map(copyNeed),
          },
    pr_owner_card_id: view.pr_owner_card_id ?? null,
    gate_triage: view.gate_triage,
    core_merge: view.core_merge,
    queue_preparing: view.queue_preparing,
    merge_intent_open: view.merge_intent_open,
    merge_intent_card_id: view.merge_intent_card_id,
  };
}

function copyNeed(n: NeedInfo): NeedInfo {
  return { ...n, options: [...n.options] };
}

export function openRunOf(runs: readonly RunInfo[]): RunInfo | undefined {
  return runs.find((r) => isOpen(r.state));
}

export function openNeedsOf(needs: readonly NeedInfo[]): NeedInfo[] {
  return needs.filter((n) => n.resolved_at === null);
}

/** Reports retain historical findings. Only reviews counted by the engine contribute to a fix. */
export function openFindingsOf(view: Pick<View, "runs" | "findings">): FindingInfo[] {
  const excluded = new Set(view.runs
    .filter((run) => run.kind === "review" && (run.state !== "succeeded" || run.error_class !== null))
    .map((run) => run.id));
  return view.findings.filter((finding) => finding.fixed_by_run_id === null && !excluded.has(finding.run_id));
}

/** The run kind a stage asks for, an owner decision, or nothing. */
export function needOfStage(stage: CardStage): AgentKind | "owner" | "nothing" {
  switch (stage) {
    case "up_next":
    case "working":
      return "work";
    case "review":
      return "review";
    case "fix":
      return "fix";
    case "merge":
      return "owner";
    default:
      return "nothing";
  }
}

function countResolved(needs: readonly NeedInfo[], pairs: readonly (readonly [string, string])[]): number {
  return needs.filter((n) => n.resolved_at !== null && pairs.some(([k, r]) => n.kind === k && n.resolution === r))
    .length;
}

/**
 * Error classes of succeeded runs that did not end their step (E14). Unverified fixes still use their
 * fix attempt and round. A stale review verdict uses neither an attempt nor a step boundary.
 */
export const NOT_COUNTED: readonly string[] = ["stale_commit", "same_head", "stage_moved", "fix_unverified", "work_unverified"];

/** The id of the card's latest succeeded run that moved it, or 0: the current step began after it. */
export function stepStart(runs: readonly RunInfo[]): Id {
  return runs.reduce(
    (max, r) => (r.kind !== "triage" && r.state === "succeeded" && (r.error_class === null || !NOT_COUNTED.includes(r.error_class)) && r.id > max ? r.id : max),
    0,
  );
}

/** Tries of a kind in the current step: since the card's latest succeeded run that moved it. */
export function triesInRound(runs: readonly RunInfo[], kind: RunKind): number {
  const start = stepStart(runs);
  return runs.filter((r) => r.kind === kind && r.id > start &&
    !(kind === "review" && (r.error_class === "stale_commit" || r.error_class === "stage_moved"))).length;
}

/**
 * Owner decisions that allow one more try of `kind` in the current step: the entry's run (`needs_owner.run_id`) is
 * of that kind and belongs to the current step. An entry without a run counts for every kind and step.
 */
export function grantsInRound(view: View, kind: AgentKind): number {
  const start = stepStart(view.runs);
  return view.needs.filter((n) => {
    if (n.resolved_at === null || !ATTEMPT_GRANTS.some(([k, r]) => n.kind === k && n.resolution === r)) return false;
    if (n.run_id === undefined || n.run_id === null) return true;
    const run = view.runs.find((r) => r.id === n.run_id);
    return run !== undefined && run.kind === kind && run.id > start;
  }).length;
}

export function allowedTries(view: View, kind: AgentKind, policy: Policy): number {
  // Every step allows at least one try: a limit below 1 would ask the owner at the start of a step about the run
  // that ended the previous one, and that grant could never count (E12, E14).
  return Math.max(1, policy.max_attempts[kind]) + grantsInRound(view, kind);
}

export function allowedFixRounds(view: View, policy: Policy): number {
  return policy.max_fix_rounds + countResolved(view.needs, [["fix_rounds_used", "one_more"], ["fix_not_published", "rerun_fix"]]);
}

/** Two automatic replacements per review step after a valid review target goes stale. */
export function reviewChurnLimit(view: View): boolean {
  const start = view.needs.reduce((last, n) =>
    n.kind === "review_head_churn" && n.resolution === "retry_review" ? Math.max(last, n.run_id ?? 0) : last,
  stepStart(view.runs));
  return view.runs.filter((r) => r.id > start && r.kind === "review" && r.error_class === "stale_commit" &&
    (r.state === "cancelled" || (r.base_sha !== null && r.head_sha === r.base_sha))).length > 2;
}

/** The entry a want of `kind` needs before another try. */
export function exhaustion(view: View, kind: AgentKind, policy: Policy): "fix_rounds_used" | "attempts_used" | "review_head_churn" | null {
  if (kind === "fix" && view.runs.filter((r) => r.kind === "fix").length >= allowedFixRounds(view, policy)) {
    return "fix_rounds_used";
  }
  if (triesInRound(view.runs, kind) >= allowedTries(view, kind, policy)) return "attempts_used";
  if (kind === "review" && reviewChurnLimit(view)) return "review_head_churn";
  return null;
}

/** Dropped dependencies the owner has not waived (`card_dependency.waived_at`, rule 21). */
export function unwaivedDropped(view: View): Id[] {
  return view.dependencies.filter((d) => d.stage === "dropped" && d.waived !== true).map((d) => d.card_id);
}

export function dependencyDone(dependency: DependencyInfo): boolean {
  return dependency.stage === "done" && !dependency.awaiting_merge_ack;
}

/** A dependency stays open until completed or dropped and waived by the owner. */
export function dependencyOpen(view: View): boolean {
  return view.dependencies.some((d) => d.waived !== true && !dependencyDone(d));
}

function latest(runs: readonly RunInfo[], test: (r: RunInfo) => boolean): RunInfo | undefined {
  let found: RunInfo | undefined;
  for (const r of runs) if (test(r) && (found === undefined || r.id > found.id)) found = r;
  return found;
}

function blockedWant(base: Omit<Want, "blocked" | "on">, blocked: WaitReason, on: WaitingOn): Want {
  return { ...base, blocked, on };
}

/** want() on a view that is already canonical. */
export function isObservedHead(card: CardInfo, head: string | null, state: "open" | "closed" = "open"): boolean {
  return card.pr_number !== null && head !== null &&
    card.task_pull_request === JSON.stringify([card.pr_number, state, head]);
}

function observedPullRequest(card: CardInfo): { number: number; state: "open" | "closed" | "merged"; headSha: string } | null {
  if (card.task_pull_request == null) return null;
  let raw: unknown;
  try { raw = JSON.parse(card.task_pull_request); } catch { return null; }
  if (!Array.isArray(raw) || (raw[1] !== "open" && raw[1] !== "closed" && raw[1] !== "merged") ||
      !Number.isSafeInteger(raw[0]) || raw[0] <= 0 ||
      typeof raw[2] !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(raw[2])) return null;
  return { number: raw[0], state: raw[1], headSha: raw[2] };
}

export function publicationPullRequestNumber(view: View): number | null {
  const card = view.card;
  if (card?.publication_run_id == null) return null;
  if (card.stage === "fix") return card.pr_number;
  if (card.stage !== "working") return null;
  const result = view.runs.find((r) => r.id === card.publication_run_id)?.result as { pr_number?: number } | null;
  return result?.pr_number ?? null;
}

/** The last open PR observation the owner can explicitly adopt for a publication wait. */
export function publicationReviewHead(view: View): { number: number; headSha: string } | null {
  const card = view.card;
  if (card === null) return null;
  const observed = observedPullRequest(card);
  if (observed?.state !== "open" || observed.number !== publicationPullRequestNumber(view)) return null;
  if (card.stage === "fix" && card.head_sha !== observed.headSha) return null;
  return { number: observed.number, headSha: observed.headSha };
}

/** The PR identity and head shown with a decision. An absent observation has a null SHA. */
export function decisionPullRequest(view: View, kind: NeedKind, option: string): PullRequestSelection | undefined {
  const card = view.card;
  if (card === null) return undefined;
  if (kind === "pr_not_observed" || kind === "fix_not_published") {
    const number = publicationPullRequestNumber(view);
    const observed = observedPullRequest(card);
    return { number, headSha: observed?.number === number ? observed.headSha : null };
  }
  if ((kind === "ready_to_merge" && (option === "send_back" || option === "merge_on_github")) ||
      (kind === "pr_closed" && option === "continue_new_pr")) {
    const missing = card.task_pull_request === JSON.stringify([card.pr_number, "missing", null]);
    return { number: card.pr_number, headSha: missing ? null : card.head_sha };
  }
  return undefined;
}

export function decisionHeadAvailable(view: View, kind: NeedKind, option: string): boolean {
  if (option === "review_current_head") return publicationReviewHead(view) !== null;
  if (option === "send_back" || option === "merge_on_github" || option === "continue_new_pr" || option === "rerun_fix") {
    const target = decisionPullRequest(view, kind, option);
    return target?.number != null && target.headSha !== null;
  }
  if (option === "check_publication") {
    // This checks the immutable commit named in the entry, even when the PR has no observed head.
    return view.runs.some((run) => run.id === view.card?.publication_run_id && run.head_sha !== null);
  }
  return true;
}

/** An owner hold or a stored legacy block can be released when there is no entry to decide. */
export function canReleaseHold(card: CardInfo, hasOpenNeed: boolean): boolean {
  return !isFinalStage(card.stage) && !hasOpenNeed && (card.owner_held === 1 || card.hold === "blocked");
}

export function mergeTrainBlocker(view: View): Id | undefined {
  if (view.merge_intent_card_id !== undefined) {
    return view.merge_intent_card_id === view.card?.id ? undefined : view.merge_intent_card_id;
  }
  const member = view.membership;
  if (member === null) return;
  return view.batch?.members
    .filter((m) => m.position < member.position && (m.state === "queued" || m.state === "active"))
    .sort((a, b) => a.position - b.position)[0]?.card_id;
}

/** An advisory run is scoped to the exact open failure and never releases its hold. */
export function triageTarget(view: View): View["gate_triage"] {
  const { card, gate_triage: target } = view;
  const needs = openNeedsOf(view.needs);
  if (target && card?.stage === "gate" && card.owner_held !== 1 &&
      card.pr_number === target.pr_number && card.head_sha === target.head_sha && isObservedHead(card, target.head_sha) &&
      needs.some((need) => need.kind === "gate_failed")) return target;
}

export function wantOf(view: View, policy: Policy): Want {
  const card = view.card;
  const membership = view.membership;
  const order = card?.order_key ?? 0;
  const base = {
    card_id: card?.id ?? null,
    batch_id: membership?.batch_id ?? null,
    position: membership?.position ?? null,
    order_key: order,
    need: "nothing" as Want["need"],
    run: null as Want["run"],
  };
  if (card === null) return blockedWant(base, "none", "nothing");
  if (isFinalStage(card.stage)) return blockedWant(base, "none", "nothing");
  const batch = view.batch;
  const triage = policy.gate_triage ? triageTarget(view) : undefined;
  const canTriage = triage?.run_id === null && openRunOf(view.runs) === undefined &&
    openNeedsOf(view.needs).every((entry) => entry.kind === "gate_failed") &&
    membership !== null && batch?.id === membership.batch_id && batch.state === "running" &&
    batch.open_runs.length < batch.parallel_limit;
  if (canTriage) return { ...base, need: "triage", run: { ...plan(view, "triage", policy), gate_attempt_id: triage.gate_attempt_id },
    blocked: null, on: "owner" };

  const need = needOfStage(card.stage);
  base.need = need;
  if (need === "work" || need === "review" || need === "fix") base.run = plan(view, need, policy);

  if (openNeedsOf(view.needs).length > 0) return blockedWant(base, "owner_decision", "owner");
  if (card.hold !== "none") return blockedWant(base, "held", "owner");
  const open = openRunOf(view.runs);
  const gateOrMerge = card.stage === "gate" || card.stage === "merge";
  if (open !== undefined && (open.kind !== "triage" || !gateOrMerge)) {
    if (open.cancel_requested_at !== null) return blockedWant(base, "cancel_pending", "agent");
    if (open.state === "unknown") return blockedWant(base, "run_unclear", "agent");
    if (open.state === "running") return blockedWant(base, "agent_working", "agent");
    return blockedWant(base, "run_starting", "agent");
  }
  if (card.publication_run_id != null && (need === "work" || need === "fix")) {
    if (card.publication_deadline_at == null) return blockedWant(base, "pr_unobserved", "merge");
    return blockedWant(base, need === "work" ? "work_publication" : "fix_publication", "merge");
  }
  if (need === "review" && !isObservedHead(card, card.head_sha)) return blockedWant(base, "pr_unobserved", "merge");
  if (card.stage === "gate") {
    return view.queue_preparing && mergeTrainBlocker(view) !== undefined
      ? blockedWant(base, "merge_train", "merge") : blockedWant(base, "gate_pending", "gate");
  }
  if (card.stage === "merge" && view.core_merge) {
    return blockedWant(base, mergeTrainBlocker(view) === undefined ? "merge_pending" : "merge_train", "merge");
  }
  if (need === "owner") return blockedWant(base, "owner_decision", "owner");
  if (need === "nothing") return blockedWant(base, "none", "nothing");
  if (exhaustion(view, need, policy) !== null) return blockedWant(base, "owner_decision", "owner");
  if (need === "work" && dependencyOpen(view)) return blockedWant(base, "dependency_open", "dependency");
  if (membership === null || batch === null || batch.id !== membership.batch_id) {
    return blockedWant(base, "not_in_batch", "slot");
  }
  if (batch.state === "draft") return blockedWant(base, "batch_draft", "slot");
  if (batch.state === "paused") return blockedWant(base, "batch_paused", "slot");
  if (batch.state !== "running") return blockedWant(base, "not_in_batch", "slot");
  if (batch.open_runs.length >= batch.parallel_limit) return blockedWant(base, "batch_limit", "slot");
  return { ...base, blocked: null, on: "slot" };
}

function plan(view: View, kind: DispatchKind, policy: Policy): NonNullable<Want["run"]> {
  const card = view.card!;
  const runs = view.runs;
  const attempt = runs.filter((r) => r.kind === kind).reduce((max, r) => Math.max(max, r.attempt), 0) + 1;
  const parent =
    kind === "fix"
      ? (latest(runs, (r) => r.kind === "work" && r.state === "succeeded") ?? latest(runs, (r) => r.kind === "work"))
      : undefined;
  const lastTry = latest(runs, (r) => r.kind === kind);
  const retryRefusedSend = lastTry?.state === "failed" && lastTry.error_class === "refused_permanent" &&
    lastTry.start_was_send && lastTry.id > stepStart(runs) &&
    view.needs.some((n) => n.run_id === lastTry.id && n.kind === "run_failed" &&
      n.resolved_at !== null && n.resolution === "retry");
  // The owner can retry a send that was refused before any work started.
  const toAgent =
    kind === "fix" &&
    parent !== undefined &&
    parent.external_ref !== null &&
    parent.host_id !== null &&
    (triesInRound(runs, "fix") === 0 || retryRefusedSend);
  const lastWorker = latest(runs, (r) => (r.kind === "work" || r.kind === "fix") && r.host_id !== null);
  // A retry prefers another server than the try before it, when that try failed or was cancelled.
  const avoid = lastTry !== undefined && (lastTry.state === "failed" || lastTry.state === "cancelled") ? lastTry.host_id : null;
  const launch = launchKey(policy.installation_id, card.id, kind, attempt);
  return {
    kind,
    attempt,
    launch_key: launch,
    parent_run_id: parent?.id ?? null,
    base_sha: kind === "work" ? null : card.head_sha,
    agent_host_id: toAgent ? parent.host_id : null,
    agent_ref: toAgent ? parent.external_ref : null,
    exclude_host_id: kind === "review" && policy.reviewer_other_server ? (lastWorker?.host_id ?? null) : null,
    avoid_host_id: avoid,
    findings: kind === "fix" ? openFindingsOf(view).map((f) => f.id) : [],
  };
}

/**
 * What the card needs next (a run of one kind, an owner decision, nothing) and why it waits. `blocked` is null
 * when the card itself allows a grant now; the scheduler then decides.
 */
export function want(view: View, policy: Policy): Want {
  return wantOf(canonical(view), policy);
}
