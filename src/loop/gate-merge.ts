import * as db from "../db/index.ts";
import { applyPullObservation, capturePullObservation } from "../db/task-source.ts";
import { eligibleMerge } from "../db/migrations/0019-gate-and-merge.ts";
import { approvedHeadChanged, coreDeadlines, currentGate, expiredCoreWaits } from "../db/gate.ts";
import { eligibleQueueHead, queueFront } from "../db/production-queue.ts";
import {
  gateOutcome, hasReportedMerge, sameCandidate, sameTarget, validGitHubSha, validTarget,
  type GateAttempt, type GateResult, type MergeCandidate, type MergeResult, type MergeTarget, type PullHeadObservation, type PullRequestState,
} from "../engine/gate.ts";
import { gateFailureEvidence, safeGateReason } from "../triage-evidence.ts";
import { NEED_OPTIONS } from "../engine/policy.ts";
import type { AssignResult, CardInfo, Fact, PipelineEvent, ProcessingFailed, View, Want } from "../engine/types.ts";
import { callPort, type PortCall } from "./call.ts";
import type { Checkpoint } from "./outbox.ts";
import { trainPrerequisiteProgress } from "./view.ts";
import type { Clock, CorePipelinePorts, GateRunner, GitHubAdmission, ObservePullHead } from "./ports.ts";

const MINUTE = 60_000;
const UNCERTAIN_REPLY = "merge_reply_uncertain";
const INVALID_SUCCESS_EVIDENCE = "merge_reply_invalid_success_evidence";
const MAX_TRANSPORT_FAILURES = 3;
const MAX_GATE_RESTARTS = 2;

type Action = GateAttempt & {
  outbox_id: number;
  batch_id: number;
  project_id: number;
  delivery_state: "pending" | "sending" | "unknown";
  dedupe_key: string;
  rest_accepted_sha: string | null;
  repo: string;
};

type GateJob = { attemptId: number; cancel: AbortController; cleanupBy?: number };

interface Options {
  db: db.Db;
  clock: Clock;
  call: PortCall;
  signal(): AbortSignal;
  ports?: CorePipelinePorts;
  pollMs: number;
  assertOwner(): void;
  apply(fact: Fact, at: number): unknown;
  tryItem(failure: ProcessingFailed, at: number, process: () => void): boolean;
  want(view: View): Want;
  wake(): void;
  onError(error: unknown): void;
  checkpoint?: (step: Checkpoint, row: db.OutboxRow) => void;
}

const ACTION = `SELECT g.*, i.outbox_id, i.batch_id, i.project_id, o.state AS delivery_state, o.dedupe_key, i.rest_accepted_sha, p.repo
  FROM merge_intent i JOIN gate_attempt g ON g.id = i.gate_attempt_id
  JOIN outbox o ON o.id = i.outbox_id JOIN project p ON p.id = i.project_id
  WHERE i.resolved_at IS NULL`;

const WAIT_REASON = {
  candidate: "GitHub has not provided a candidate for the current pull request and target.",
  queue: "GitHub queue preparation is blocked. Inspect the required checks and queue entry in GitHub, then check again.",
  delivery: "The gated candidate is waiting for GitHub to accept its merge request.",
  confirmation: "GitHub has not confirmed the outcome of the merge request.",
  ports: "GitHub admission ports are unavailable. Restore them before checking this merge.",
  runner: "The full gate runner is unavailable. Restore it before retrying the gate.",
  timeout: "The full gate reached its deadline. Retry on the current candidate.",
  cleanup: "The previous full gate runner did not stop in time. Retry after it has stopped.",
};

function trainWaitReason(cause: string): string {
  return cause === "train:prerequisite cycle"
    ? "A prerequisite cycle blocks the merge train. A prerequisite must merge after the card waiting for it."
    : `This card blocks the merge train while it waits on ${cause.slice(6)}.`;
}

export class GateMergeLoop {
  readonly #options: Options;
  readonly #gateMs: number;
  readonly #waitMs: number;
  readonly #checks = new Map<number, Promise<void>>();
  readonly #runs = new Set<Promise<void>>();
  readonly #gateJobs = new Map<number, GateJob>();
  readonly #deliveries = new Map<number, Promise<void>>();
  #pollAt = Infinity;

  constructor(options: Options) {
    this.#options = options;
    this.#gateMs = options.ports?.gateTimeoutMs ?? 45 * MINUTE;
    this.#waitMs = options.ports?.waitTimeoutMs ?? 10 * MINUTE;
    if (![this.#gateMs, this.#waitMs].every((ms) => Number.isSafeInteger(ms) && ms > 0)) {
      throw new RangeError("Core deadlines must be positive integer milliseconds");
    }
  }

  get #db() { return this.#options.db; }
  get #now() { return this.#options.clock.now(); }

  recover(at: number): void {
    this.#pollAt = Infinity;
    db.run(this.#db, `UPDATE outbox SET state = 'unknown', next_attempt_at = NULL
      WHERE kind = 'merge' AND state = 'sending'`);
    for (const attempt of db.all<GateAttempt>(this.#db, `SELECT * FROM gate_attempt
      WHERE invalidated_at IS NULL AND state = 'running' ORDER BY id`)) {
      this.#recordGateOutcome(attempt, at >= attempt.deadline_at ? "timed_out" : "interrupted", at);
    }
    if (!this.#options.ports) {
      for (const { card_id } of db.all<Action>(this.#db, ACTION)) {
        this.#wait(card_id, "merge", at);
        db.run(this.#db, "UPDATE core_wait SET surfaced = 1 WHERE card_id = :card_id", { card_id });
        this.#fact(card_id, { state: "waiting", reason: WAIT_REASON.ports }, at);
      }
    }
  }

  async stop(): Promise<void> {
    await Promise.allSettled([...this.#checks.values(), ...this.#runs, ...this.#deliveries.values()]);
  }

  nextWake(): number {
    const at = this.#now;
    const cleanupDeadlines = [...this.#gateJobs.values()].flatMap(({ cleanupBy }) =>
      cleanupBy !== undefined && cleanupBy > at ? [cleanupBy] : []);
    return Math.min(this.#pollAt, ...coreDeadlines(this.#db).values(), ...cleanupDeadlines);
  }

  #write<T>(change: (at: number) => db.Synchronous<T>): db.Synchronous<T> {
    this.#options.signal().throwIfAborted();
    return db.transaction(this.#db, () => {
      this.#options.assertOwner();
      return change(this.#now);
    });
  }

  #fact(card_id: number, event: PipelineEvent, at: number): void {
    this.#options.apply({ type: "CorePipeline", card_id, ...event }, at);
  }

  #wait(cardId: number, cause: string, at: number): void {
    const existingTrain = "core_wait.deadline_at IS NOT NULL AND core_wait.cause LIKE 'train:%' AND excluded.cause LIKE 'train:%'";
    db.run(this.#db, `INSERT INTO core_wait(card_id, cause, deadline_at, timeout_ms)
      VALUES (:cardId, :cause, :deadline, :timeout)
      ON CONFLICT(card_id) DO UPDATE SET cause = excluded.cause,
        deadline_at = CASE WHEN ${existingTrain} THEN core_wait.deadline_at ELSE excluded.deadline_at END,
        timeout_ms = excluded.timeout_ms,
        surfaced = CASE WHEN ${existingTrain} THEN core_wait.surfaced ELSE 0 END
      WHERE core_wait.deadline_at IS NULL OR core_wait.cause <> excluded.cause`,
    { cardId, cause, deadline: at + this.#waitMs, timeout: this.#waitMs });
  }

  #clearWait(cardId: number, cause: string): boolean {
    return db.run(this.#db, `UPDATE core_wait SET deadline_at = NULL, surfaced = 0
      WHERE card_id = :cardId AND cause = :cause AND deadline_at IS NOT NULL`, { cardId, cause }) !== 0;
  }

  #candidateWaitReason(cardId: number): string {
    if (currentGate(this.#db, cardId)?.queue_head !== 1) return WAIT_REASON.candidate;
    const blocking = db.one<{ pr_number: number }>(this.#db, `SELECT q.pr_number FROM card c
      JOIN project p ON p.id = c.project_id JOIN queue_preparation q ON q.repo = p.repo AND q.settled = 0
      WHERE c.id = :cardId`, { cardId });
    return blocking
      ? `GitHub queue preparation is waiting for pull request #${blocking.pr_number}. Inspect that pull request and its queue entry, then check again.`
      : WAIT_REASON.queue;
  }

  #expire(at: number): void {
    for (const attempt of db.all<GateAttempt>(this.#db, `SELECT * FROM gate_attempt
      WHERE invalidated_at IS NULL AND state = 'running' AND deadline_at <= :at`, { at })) {
      this.#recordGateOutcome(attempt, "timed_out", at);
    }
    for (const { card_id, cause } of expiredCoreWaits(this.#db, at)) {
      db.run(this.#db, "UPDATE core_wait SET surfaced = 1 WHERE card_id = :card_id", { card_id });
      if (cause.startsWith("train:")) {
        this.#fact(card_id, { state: "stalled", reason: trainWaitReason(cause) }, at);
      } else if (cause === "candidate" || cause === "merge") {
        if (!this.#options.ports && cause === "candidate" && db.getCard(this.#db, card_id)?.stage === "gate") {
          this.#fact(card_id, { state: "failed", reason: WAIT_REASON.runner }, at);
        } else {
          const action = db.one<Action>(this.#db, ACTION + " AND g.card_id = :card_id", { card_id });
          const reason = !this.#options.ports ? WAIT_REASON.ports
            : cause === "candidate" ? this.#candidateWaitReason(card_id)
            : action?.delivery_state === "pending" ? WAIT_REASON.delivery : WAIT_REASON.confirmation;
          this.#fact(card_id, { state: "waiting", reason }, at);
        }
      }
    }
  }

  /** Expiry is synchronous. Slow inspection, gate execution and GitHub delivery run independently. */
  tick(at: number, views: View[], schedule: AssignResult,
    pipelineBatches: ReadonlySet<number>): void {
    const { ports } = this.#options;
    const actions = db.all<Action>(this.#db, ACTION + " ORDER BY i.outbox_id");
    const active = new Set(actions.map((action) => action.card_id));
    const observed = views.filter((view) => view.card !== null && !active.has(view.card.id) &&
      (view.card.stage === "gate" || (view.card.stage === "merge" && view.core_merge) ||
        (view.core_merge && hasReportedMerge(view.card)) ||
        (ports && this.#awaitsAdmissionObservation(view.card))));
    this.#write(() => {
      const confirmations = db.all<{ card_id: number }>(this.#db, `SELECT w.card_id FROM core_wait w
        WHERE w.cause = 'merge' AND (w.deadline_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM needs_owner n WHERE n.card_id = w.card_id AND n.kind = 'merge_wait'
            AND n.resolved_at IS NULL AND n.options = '["check_merge"]'
        ))`);
      for (const { card_id } of confirmations) {
        if (active.has(card_id)) continue;
        this.#clearWait(card_id, "merge");
        this.#fact(card_id, { state: "merge_resolved" }, at);
      }
      for (const { card, needs } of observed) {
        const gate = currentGate(this.#db, card!.id);
        const job = this.#gateJobs.get(card!.id);
        const openFailure = db.one<{ reason: string }>(this.#db, `SELECT reason FROM needs_owner
          WHERE card_id = :id AND kind = 'gate_failed' AND resolved_at IS NULL`, { id: card!.id });
        if (gate?.state === "failed" && !openFailure) {
          this.#fact(card!.id, { state: "failed", reason: gate.failure === "timed_out" ? WAIT_REASON.timeout
            : "The last gate attempt failed. Retry the full gate on the current commits." }, at);
        } else if (!job && openFailure?.reason === WAIT_REASON.cleanup) {
          this.#fact(card!.id, { state: "gate_recovered" }, at);
          this.#options.wake();
        }
        if (hasReportedMerge(card!)) {
          if (!needs.some((need) => need.kind === "merge_conflict" && need.resolved_at === null)) {
            this.#fact(card!.id, { state: "evidence_missing" }, at);
          }
        } else if (card!.stage !== "review" && card!.hold === "none") {
          if (!gate && job) {
            this.#clearWait(card!.id, "candidate");
            if (job.cleanupBy !== undefined && job.cleanupBy <= at) {
              this.#fact(card!.id, { state: "failed", reason: WAIT_REASON.cleanup }, at);
            }
          } else if ((!gate || (!ports && gate.state === "passed")) &&
              (!ports?.github.prepareQueue || this.#isQueueFront(card!.id))) {
            this.#wait(card!.id, "candidate", at);
          }
        }
      }
      for (const action of actions) this.#wait(action.card_id, "merge", at);
      db.run(this.#db, `UPDATE core_wait SET deadline_at = NULL, surfaced = 0
        WHERE deadline_at IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM card c JOIN batch_card m ON m.card_id = c.id JOIN batch b ON b.id = m.batch_id
        WHERE c.id = core_wait.card_id AND c.stage NOT IN ('done', 'dropped')
          AND b.state = 'running' AND m.state IN ('queued', 'active')
      ) AND card_id NOT IN (SELECT g.card_id FROM merge_intent i JOIN gate_attempt g ON g.id = i.gate_attempt_id
        WHERE i.resolved_at IS NULL)`);
      this.#trackTrain(views, schedule, pipelineBatches, at);
      this.#expire(at);
    });
    this.#cancelObsoleteGates(at);
    if (!ports || (observed.length === 0 && actions.length === 0)) {
      this.#pollAt = Infinity;
      return;
    }
    if (at < this.#pollAt && Number.isFinite(this.#pollAt)) return;
    this.#pollAt = at + this.#options.pollMs;
    for (const { card } of observed) {
      const repo = db.getProject(this.#db, card!.project_id)!.repo;
      const { id, pr_number } = card!;
      if (pr_number === null || this.#checks.has(id)) continue;
      const work = this.#checkCard(card!, repo, pr_number, ports)
        .catch((error: unknown) => this.#options.onError(error))
        .finally(() => { this.#checks.delete(id); this.#options.wake(); });
      this.#checks.set(id, work);
    }
    for (const action of actions) {
      if (this.#deliveries.has(action.outbox_id)) continue;
      const work = this.#send(action, ports.github).catch((error: unknown) => {
        this.#options.onError(error);
        if (this.#options.signal().aborted) return;
        this.#write(() => {
          // An exception after claim is indistinguishable from a lost reply.
          db.moveOutbox(this.#db, action.outbox_id, "sending", "unknown");
        });
      }).finally(() => { this.#deliveries.delete(action.outbox_id); this.#options.wake(); });
      this.#deliveries.set(action.outbox_id, work);
    }
  }

  #trackTrain(views: View[], schedule: AssignResult, pipelineBatches: ReadonlySet<number>, at: number): void {
    const front = new Map<number, View>();
    for (const view of views) {
      const member = view.membership;
      if (member && pipelineBatches.has(member.batch_id) &&
          (front.get(member.batch_id)?.membership?.position ?? Infinity) > member.position) {
        front.set(member.batch_id, view);
      }
    }
    const waiting = new Map(schedule.waits.map((wait) => [wait.card_id, wait.reason]));
    const tracked = new Set<number>();
    let prerequisiteProgress: ReturnType<typeof trainPrerequisiteProgress> | undefined;
    for (const [batchId, view] of front) {
      const { card, merge_intent_open } = view;
      if (!card || merge_intent_open || card.stage === "gate" || card.stage === "merge") continue;
      const evaluated = this.#options.tryItem({ type: "ProcessingFailed", item: "schedule", batch_id: batchId }, at, () => {
        const needs = view.needs.filter((need) => need.kind !== "train_stalled" || need.resolved_at !== null);
        const reason = needs.length === view.needs.length ? waiting.get(card.id) : this.#options.want({
          ...view, needs,
          // Recompute the scheduling reason without the alert and its derived hold.
          card: { ...card, hold: card.owner_held === 1 ? "blocked" : "none" },
        }).blocked;
        if (reason !== "pr_unobserved" && reason !== "dependency_open") return;
        const progress = reason === "dependency_open"
          ? (prerequisiteProgress ??= trainPrerequisiteProgress(this.#db, views, at))(card.id)
          : "waiting";
        if (progress === "progress") return;
        const cause = progress === "cycle" ? "train:prerequisite cycle" : `train:${reason.replaceAll("_", " ")}`;
        this.#wait(card.id, cause, at);
        const entry = view.needs.find((need) => need.kind === "train_stalled" && need.resolved_at === null);
        if (entry) {
          const options = NEED_OPTIONS.train_stalled;
          db.refreshNeedsOwner(this.#db, entry.id, trainWaitReason(cause), options, options[0] ?? null);
        }
        tracked.add(card.id);
      });
      if (!evaluated) tracked.add(card.id); // Keep the last known wait if evaluation failed.
    }
    const alerts = db.all<{ card_id: number }>(this.#db, `SELECT card_id FROM needs_owner
      WHERE kind = 'train_stalled' AND resolved_at IS NULL AND card_id IS NOT NULL`);
    for (const { card_id } of alerts) {
      if (tracked.has(card_id)) continue;
      this.#fact(card_id, { state: "train_resolved" }, at);
      this.#options.wake();
    }
    const waits = db.all<{ card_id: number; cause: string }>(this.#db,
      "SELECT card_id, cause FROM core_wait WHERE cause LIKE 'train:%' AND deadline_at IS NOT NULL");
    for (const { card_id, cause } of waits) if (!tracked.has(card_id)) this.#clearWait(card_id, cause);
  }

  async #inspect(github: GitHubAdmission, repo: string, pr: number, cardId: number,
    sequence: number, review: number | undefined): Promise<PullRequestState> {
    return this.#options.call((signal) => github.inspect(repo, pr, signal,
      this.#observeHeadEarly(cardId, pr, sequence, review, signal))).catch(() => ({ state: "unavailable" }));
  }

  async #checkCard(before: CardInfo, repo: string, pr: number, ports: CorePipelinePorts): Promise<void> {
    const sequence = capturePullObservation(this.#db, before.project_id);
    const review = this.#reviewRun(before.id);
    const state = await this.#inspect(ports.github, repo, pr, before.id, sequence, review);
    const started = this.#write((at) => {
      const card = db.getCard(this.#db, before.id);
      if (card?.pr_number !== pr) return;
      return this.#observe(card, pr, state, sequence, review, at, ports.github.prepareQueue !== undefined);
    });
    if (started !== undefined) this.#runGate(ports.runner, repo, started);
    else if (state.state === "open" && ports.github.prepareQueue) {
      await this.#prepareQueue(before, repo, state.target, ports, review);
    }
  }

  #isQueueFront(cardId: number): boolean {
    return db.one(this.#db, `SELECT 1 FROM (${queueFront}) WHERE card_id = :cardId`, { cardId }) !== undefined;
  }

  #preparedHead(cardId: number): GateAttempt | undefined {
    return db.one<GateAttempt>(this.#db, `SELECT * FROM (${eligibleQueueHead}) WHERE card_id = :cardId`, { cardId });
  }

  async #prepareQueue(card: CardInfo, repo: string, target: MergeTarget, ports: CorePipelinePorts,
    review: number | undefined): Promise<void> {
    const attempt = this.#preparedHead(card.id);
    if (!attempt || !sameTarget(attempt, target) || !ports.github.prepareQueue) return;
    const sequence = capturePullObservation(this.#db, card.project_id);
    const candidate = await this.#options.call((signal) => ports.github.prepareQueue!(repo, attempt, signal, () => {
      if (signal.aborted) return false;
      this.#options.assertOwner();
      return this.#preparedHead(card.id)?.id === attempt.id && db.one(this.#db,
        "SELECT 1 FROM core_wait WHERE card_id = :id AND cause = 'candidate' AND deadline_at > :at",
        { id: card.id, at: this.#now }) !== undefined;
    }, this.#observeHeadEarly(card.id, target.pr_number, sequence, review, signal))).catch(() => null);
    if (!candidate || !sameTarget(candidate, attempt) || !validGitHubSha(candidate.candidate_sha) ||
        candidate.candidate_sha === attempt.head_sha) return;
    const started = this.#write((at) => {
      if (this.#preparedHead(card.id)?.id !== attempt.id) return;
      db.run(this.#db, "UPDATE gate_attempt SET invalidated_at = :at WHERE id = :id", { id: attempt.id, at });
      return this.#observeOpen(card.id, { state: "open", target, candidate_sha: candidate.candidate_sha }, at);
    });
    if (started) this.#runGate(ports.runner, repo, started);
  }

  #awaitsAdmissionObservation(card: Pick<CardInfo, "id" | "stage" | "pr_number" | "head_sha" | "task_pull_request">): boolean {
    if (card.stage !== "review" || card.pr_number === null || card.task_pull_request !== null) return false;
    // A rejection without a usable head clears the observation as it moves the card to review.
    return db.one(this.#db, `SELECT 1 FROM merge_intent i JOIN gate_attempt g ON g.id = i.gate_attempt_id
      WHERE g.card_id = :id AND g.pr_number = :pr AND g.head_sha = :head AND i.resolution = 'changed'`,
    { id: card.id, pr: card.pr_number, head: card.head_sha }) !== undefined;
  }

  #reviewRun(cardId: number): number | undefined {
    return db.one<{ review_run_id: number }>(this.#db, `SELECT review_run_id FROM gate_review
      WHERE card_id = :cardId AND invalidated_at IS NULL`, { cardId })?.review_run_id;
  }

  #observe(card: db.CardRow, pr: number, state: PullRequestState, sequence: number,
    review: number | undefined, at: number, queue: boolean): GateAttempt | undefined {
    if (card.stage === "done" || card.stage === "dropped") return;
    const reportedMerge = hasReportedMerge(card);
    if (!reportedMerge && card.stage !== "gate" && card.stage !== "merge" && !this.#awaitsAdmissionObservation(card)) return;
    const cardId = card.id;
    if (state.state === "merged" && state.candidate.pr_number === pr) {
      if (this.#recordMerge(cardId, state.candidate, undefined, review, at, state.merged_at)) return;
    } else if (reportedMerge) {
      return;
    } else if (state.state === "closed" && state.pr_number === pr && validGitHubSha(state.head_sha)) {
      if (this.#observePull(card, pr, "closed", state.head_sha, sequence, review, at) && card.stage !== "review") {
        this.#invalidate(cardId, at);
      }
      return;
    } else if (state.state === "open" && state.target.pr_number === pr && validGitHubSha(state.target.head_sha)) {
      const matches = this.#observePull(card, pr, "open", state.target.head_sha, sequence, review, at);
      if (validTarget(state.target)) {
        // A newer confirmation at the same head leaves this candidate usable for the same approval.
        return matches && review !== undefined && review === this.#reviewRun(cardId)
          ? this.#observeOpen(cardId, state, at, queue) : undefined;
      }
    }
    if (state.state === "unavailable") this.#recordObservedHead(cardId, pr, state.observed_head, sequence, review, at);
    if (card.hold === "none" && currentGate(this.#db, cardId)?.state === "passed") this.#wait(cardId, "candidate", at);
  }

  #observeOpen(cardId: number, state: Extract<PullRequestState, { state: "open" }>, at: number,
    queue = false): GateAttempt | undefined {
    const { target } = state;
    const attempt = currentGate(this.#db, cardId);
    if (queue && !this.#isQueueFront(cardId)) return;
    const headGate = queue && (attempt ? attempt.queue_head === 1 || !sameTarget(attempt, target)
      : state.candidate_sha === null || state.candidate_sha === target.head_sha || !this.#passedQueueHead(cardId, target));
    const candidate_sha = headGate ? target.head_sha : state.candidate_sha;
    const candidate = candidate_sha !== null && validGitHubSha(candidate_sha) ? { ...target, candidate_sha } : undefined;
    if (attempt && (!sameTarget(attempt, target) || (candidate && !sameCandidate(attempt, candidate)))) {
      this.#invalidate(cardId, at);
    }
    const current = currentGate(this.#db, cardId);
    if (headGate && current?.state === "passed") {
      this.#wait(cardId, "candidate", at);
      return;
    }
    if (!candidate) {
      if (current?.state !== "running" && current?.state !== "failed") this.#wait(cardId, "candidate", at);
      return;
    }
    if (this.#clearWait(cardId, "candidate")) {
      const unavailableRunner = db.one(this.#db, `SELECT 1 FROM needs_owner WHERE card_id = :id
        AND kind = 'gate_failed' AND resolved_at IS NULL AND reason = :reason`, { id: cardId, reason: WAIT_REASON.runner });
      if (unavailableRunner) this.#fact(cardId, { state: "gate_recovered" }, at);
      this.#fact(cardId, { state: "candidate_ready" }, at);
    }
    if (current?.state === "passed") {
      if (current.queue_head !== 1) this.#reserveMerge(current, at);
      return;
    }
    if (current) return;
    const card = db.getCard(this.#db, cardId);
    if (card?.stage !== "gate" || card.hold !== "none") return;
    if (this.#gateRestartsExhausted(cardId, Number(headGate))) {
      this.#fact(cardId, { state: "failed", reason: "The gate candidate changed too often. Retry the full gate on the current commits." }, at);
      return;
    }
    if (this.#gateJobs.has(cardId)) return;
    return db.one<GateAttempt>(this.#db, `INSERT INTO gate_attempt
      (card_id, review_run_id, pr_number, head_sha, target_branch, base_sha, candidate_sha, started_at, deadline_at, queue_head)
      SELECT r.card_id, r.review_run_id, :pr_number, :head_sha, :target_branch, :base_sha, :candidate_sha, :at, :deadline, :headGate
      FROM gate_review r JOIN card c ON c.id = r.card_id
      JOIN batch_card m ON m.card_id = c.id AND m.state IN ('queued', 'active')
      JOIN batch b ON b.id = m.batch_id AND b.state = 'running'
      JOIN project p ON p.id = c.project_id AND p.enabled = 1
      WHERE r.card_id = :cardId AND r.invalidated_at IS NULL AND c.stage = 'gate' AND c.hold = 'none'
        AND r.pr_number = :pr_number AND r.head_sha = :head_sha
      RETURNING *`, { ...candidate, cardId, at, deadline: at + this.#gateMs, headGate: Number(headGate) });
  }

  #passedQueueHead(cardId: number, { pr_number, head_sha, target_branch, base_sha }: MergeTarget): boolean {
    return db.one(this.#db, `SELECT 1 FROM gate_attempt g
      JOIN gate_review r ON r.review_run_id = g.review_run_id AND r.card_id = g.card_id AND r.invalidated_at IS NULL
      WHERE g.card_id = :cardId AND g.queue_head = 1 AND g.state = 'passed' AND g.pr_number = :pr_number
        AND g.head_sha = :head_sha AND g.target_branch = :target_branch AND g.base_sha = :base_sha`,
    { cardId, pr_number, head_sha, target_branch, base_sha }) !== undefined;
  }

  #gateRestartsExhausted(cardId: number, headGate: number): boolean {
    // A head gate's normal handoff to the group gate is not an automatic restart.
    const { count } = db.one<{ count: number }>(this.#db, `WITH attempts AS (
        SELECT id, queue_head, 0 AS proposed FROM gate_attempt
        WHERE card_id = :cardId
          AND id > coalesce((SELECT gate_restart_after_id FROM core_wait WHERE card_id = :cardId), 0)
        UNION ALL SELECT NULL, :headGate, 1
      ), sequence AS (
        SELECT queue_head, lag(queue_head) OVER (ORDER BY proposed, id) AS previous FROM attempts
      )
      SELECT count(*) AS count FROM sequence WHERE previous IS NOT NULL AND (previous = 0 OR queue_head = 1)`,
    { cardId, headGate })!;
    return count > MAX_GATE_RESTARTS;
  }

  #observePull(card: db.CardRow, number: number, state: "open" | "closed", head: string,
    sequence: number, review: number | undefined, at: number): boolean {
    if (applyPullObservation(this.#db, card.id, sequence, "core",
      () => this.#observeHead(card, number, state, head, at))) return true;
    // Capture order selects the stored head. Even a displaced capture can void its approval.
    this.#witnessHead(card.id, number, head, review, at);
    return card.head_sha === head && card.task_pull_request === JSON.stringify([number, state, head]);
  }

  #witnessHead(cardId: number, number: number, head: string, review: number | undefined, at: number): void {
    if (validGitHubSha(head) && approvedHeadChanged(this.#db, cardId, review, number, head)) {
      this.#fact(cardId, { state: "changed", review: "current_head", witnessed_head_sha: head }, at);
    }
  }

  #observeHeadEarly(cardId: number, pr: number, sequence: number, review: number | undefined,
    signal: AbortSignal): ObservePullHead {
    return (head) => {
      if (signal.aborted || head.pr_number !== pr || !validGitHubSha(head.head_sha)) return;
      const card = db.getCard(this.#db, cardId);
      if (card?.pr_number !== pr || card.stage === "done" || card.stage === "dropped") return;
      // Commit head changes now, so no later timeout or crash can lose them.
      // Leave same-head status and ordering to the complete result, including a possible rejection reread.
      if (card.head_sha === head.head_sha && !approvedHeadChanged(this.#db, cardId, review, pr, head.head_sha)) return;
      this.#write((at) => this.#recordObservedHead(cardId, pr, head, sequence, review, at));
      this.#options.wake();
    };
  }

  #recordObservedHead(cardId: number, pr: number, head: PullHeadObservation | undefined,
    sequence: number, review: number | undefined, at: number): void {
    if (head?.pr_number !== pr || !validGitHubSha(head.head_sha)) return;
    const card = db.getCard(this.#db, cardId);
    if (card?.pr_number !== pr) return;
    // A head witness can void approval without replacing an existing merge report.
    if (head.state && !hasReportedMerge(card)) this.#observePull(card, pr, head.state, head.head_sha, sequence, review, at);
    else this.#witnessHead(cardId, pr, head.head_sha, review, at);
  }

  #observeHead(card: db.CardRow, number: number, state: "open" | "closed", head_sha: string, at: number): void {
    const observation = JSON.stringify([number, state, head_sha]);
    if (card.task_pull_request !== observation || card.head_sha !== head_sha) {
      this.#options.apply({ type: "PullRequestObserved", card_id: card.id, number, state, head_sha }, at);
    }
  }

  #invalidate(cardId: number, at: number, review?: "current_head" | "confirm_head"): void {
    db.run(this.#db, "UPDATE gate_attempt SET invalidated_at = :at WHERE card_id = :cardId AND invalidated_at IS NULL",
      { cardId, at });
    this.#fact(cardId, { state: "changed", review }, at);
    db.run(this.#db, "UPDATE core_wait SET deadline_at = NULL, surfaced = 0 WHERE card_id = :cardId", { cardId });
  }

  #cancelObsoleteGates(at: number): void {
    for (const [cardId, job] of this.#gateJobs) {
      if (job.cancel.signal.aborted) continue;
      const attempt = currentGate(this.#db, cardId);
      if (attempt?.id === job.attemptId && attempt.state === "running") continue;
      job.cleanupBy = at + this.#waitMs;
      job.cancel.abort();
    }
  }

  #runGate(runner: GateRunner, repo: string, attempt: GateAttempt): void {
    const { clock } = this.#options;
    const job: GateJob = { attemptId: attempt.id, cancel: new AbortController() };
    this.#gateJobs.set(attempt.card_id, job);
    const stop = AbortSignal.any([this.#options.signal(), job.cancel.signal]);
    let running: Promise<GateResult> | undefined;
    const settleRunner = () => {
      this.#gateJobs.delete(attempt.card_id);
      if (job.cancel.signal.aborted) this.#pollAt = this.#now;
      this.#options.wake();
    };
    const work = callPort(clock, Math.max(1, attempt.deadline_at - this.#now), stop, (signal) => {
      running = run(signal);
      return running;
    })
      .catch((): GateResult => ({ state: "failed", attempt_id: attempt.id }))
      .then((result) => {
        if (!stop.aborted) this.#write((at) => this.#finishGate(attempt.id, result, at));
      }).catch((error: unknown) => this.#options.onError(error))
      .finally(async () => {
        // Keep shutdown and any replacement gate waiting for the actual runner and cleanup.
        if (running) await Promise.allSettled([running]);
        else settleRunner();
        this.#runs.delete(work);
        this.#options.wake();
      });
    this.#runs.add(work);
    async function run(signal: AbortSignal): Promise<GateResult> {
      try {
        return await runner.run(repo, attempt, signal);
      } finally {
        settleRunner();
      }
    }
  }

  #finishGate(id: number, result: GateResult, at: number): void {
    const attempt = db.one<GateAttempt>(this.#db, "SELECT * FROM gate_attempt WHERE id = :id", { id });
    if (!attempt) return;
    const outcome = gateOutcome(attempt, result, at);
    if (!outcome) return;
    const failure = result.state === "failed" ? result : undefined;
    const reason = safeGateReason(failure?.reason);
    this.#recordGateOutcome(attempt, outcome, at, reason);
    if (outcome !== "failed" || !failure) return;

    const { log_excerpt = "", failing_tests } = failure.checked_out_sha === attempt.candidate_sha ? failure : {};
    const excerpt = log_excerpt.length <= 16_384 ? log_excerpt : "";
    const evidence = gateFailureEvidence(excerpt, failing_tests);
    const priorAttempts = db.all<{ candidate_sha: string; outcome: string }>(this.#db, `SELECT candidate_sha, coalesce(failure, state) AS outcome
      FROM gate_attempt WHERE card_id = :cardId AND pr_number = :pr AND head_sha = :head AND id < :id AND state <> 'running'
      ORDER BY id DESC LIMIT 3`, { cardId: attempt.card_id, pr: attempt.pr_number, head: attempt.head_sha, id });
    db.run(this.#db, `INSERT INTO gate_triage (gate_attempt_id, evidence) VALUES (:id, :evidence)`, {
      id, evidence: JSON.stringify({ head_sha: attempt.head_sha, base_sha: attempt.base_sha,
        candidate_sha: attempt.candidate_sha, reason: reason ?? "The runner ended without a confirmed full gate pass.",
        ...evidence, prior_attempts: priorAttempts }),
    });
  }

  #recordGateOutcome(attempt: GateAttempt, outcome: "passed" | "failed" | "timed_out" | "interrupted",
    at: number, reason?: string): void {
    const passed = outcome === "passed";
    db.run(this.#db, `UPDATE gate_attempt SET state = :state, failure = :failure, finished_at = max(:at, started_at)
      WHERE id = :id`, { id: attempt.id, at, state: passed ? "passed" : "failed",
      failure: passed ? null : outcome === "timed_out" ? "timed_out" : "failed" });
    if (passed) this.#wait(attempt.card_id, "candidate", at);
    if (passed && attempt.queue_head === 1) return;
    this.#fact(attempt.card_id, passed ? { state: "passed" } : { state: "failed", reason: outcome === "timed_out"
      ? WAIT_REASON.timeout
      : outcome === "interrupted" ? "The coordinator restarted before the full gate finished. Retry the interrupted gate."
        : reason ?? "The runner did not confirm a full gate pass on the assigned commit." }, at);
  }

  #reserveMerge(attempt: GateAttempt, at: number): void {
    const eligible = db.one<{ batch_id: number; project_id: number }>(this.#db,
      `SELECT e.batch_id, e.project_id FROM (${eligibleMerge}) e
       JOIN project p ON p.id = e.project_id AND p.enabled = 1
       WHERE gate_attempt_id = :id AND NOT EXISTS (
        SELECT 1 FROM merge_intent i WHERE i.project_id = e.project_id AND i.resolved_at IS NULL
      )`, { id: attempt.id });
    if (!eligible) return;
    const key = `merge:${db.getInstallationId(this.#db)}:${attempt.id}`;
    const id = db.enqueueOutbox(this.#db, { kind: "merge", card_id: attempt.card_id,
      dedupe_key: key, payload: { gate_attempt_id: attempt.id } }, at);
    if (id === null) throw new Error("Merge intent was already recorded");
    db.run(this.#db, `INSERT INTO merge_intent(outbox_id, gate_attempt_id, project_id, batch_id)
      VALUES (:id, :attemptId, :project_id, :batch_id)`, { id, attemptId: attempt.id, ...eligible });
    this.#wait(attempt.card_id, "merge", at);
  }

  async #send(action: Action, github: GitHubAdmission): Promise<void> {
    const review = this.#reviewRun(action.card_id);
    const candidate = {
      pr_number: action.pr_number, head_sha: action.head_sha, target_branch: action.target_branch,
      base_sha: action.base_sha, candidate_sha: action.candidate_sha,
    };
    if (action.delivery_state !== "pending") {
      const sequence = capturePullObservation(this.#db, action.project_id);
      const result = await this.#options.call((signal) => github.lookup(action.repo, candidate, action.dedupe_key, signal,
        this.#observeHeadEarly(action.card_id, action.pr_number, sequence, review, signal)))
        .catch((): MergeResult => ({ state: "unknown" }));
      this.#write((at) => this.#settle(action, result, "unknown", sequence, review, at));
      return;
    }

    const preflightSequence = capturePullObservation(this.#db, action.project_id);
    const preflight = await this.#inspect(github, action.repo, action.pr_number,
      action.card_id, preflightSequence, review);
    const row = db.getOutbox(this.#db, action.outbox_id)!;
    this.#options.checkpoint?.("before_claim", row);
    const claimed = this.#write((at) => this.#claim(action, preflight, row, preflightSequence, review, at));
    if (!claimed) return;
    this.#options.checkpoint?.("claim_committed", claimed);
    const delivery = await this.#options.call(async (signal) => {
      const sequence = capturePullObservation(this.#db, action.project_id);
      const stillEligible = () => {
        if (signal.aborted) return false;
        if (this.#mayDeliver(action, "sending", this.#now)) return true;
        this.#write((at) => {
          if (db.getOutbox(this.#db, action.outbox_id)?.state !== "sending") return;
          if (!this.#closeSupersededIntent(action, "sending", at)) {
            db.moveOutbox(this.#db, action.outbox_id, "sending", "pending");
          }
        });
        return false;
      };
      // The adapter checks again after any reads, at the dispatch boundary.
      if (!stillEligible()) return;
      const result = await github.merge(action.repo, candidate, action.dedupe_key, signal, stillEligible,
        this.#observeHeadEarly(action.card_id, action.pr_number, sequence, review, signal));
      return { result, sequence };
    }).catch(() => ({ result: { state: "unknown" } as const, sequence: undefined }));
    if (delivery === undefined) return;
    if (delivery.result.state === "invalid_success_evidence") {
      // Persist the unusable success before the delivery checkpoint can interrupt settlement.
      this.#write(() => {
        const recorded = db.run(this.#db, "UPDATE outbox SET last_error = :outcome WHERE id = :id AND state = 'sending'",
          { id: action.outbox_id, outcome: INVALID_SUCCESS_EVIDENCE });
        if (recorded === 0) return;
        // The empty SHA is the database's durable marker and also bars gated observations in the trigger.
        db.run(this.#db, "UPDATE merge_intent SET rest_accepted_sha = '' WHERE outbox_id = :id", { id: action.outbox_id });
      });
    }
    this.#options.checkpoint?.("delivery_returned", claimed);
    this.#write((at) => {
      this.#settle(action, delivery.result, "sending", delivery.sequence, review, at);
      this.#options.checkpoint?.("settlement_written", claimed);
    });
    this.#options.checkpoint?.("settlement_committed", claimed);
  }

  #claim(action: Action, preflight: PullRequestState, row: db.OutboxRow, sequence: number,
    review: number | undefined, at: number): db.OutboxRow | undefined {
    if (row.state !== "pending") return;
    if (preflight.state === "merged" && preflight.candidate.pr_number === action.pr_number) {
      // No request is outstanding in pending. The observed merge comes from elsewhere.
      if (this.#recordMerge(action.card_id, preflight.candidate, action, review, at, preflight.merged_at)) {
        this.#closeIntent(action, "pending", "external", at);
        return;
      }
    }
    const superseded = this.#closeSupersededIntent(action, "pending", at);
    if (preflight.state === "unavailable") {
      this.#recordObservedHead(action.card_id, action.pr_number, preflight.observed_head, sequence, review, at);
    }
    if (preflight.state !== "open" && preflight.state !== "closed") return;
    const card = db.getCard(this.#db, action.card_id);
    const observed = preflight.state === "open" ? preflight.target : preflight;
    if (card?.pr_number !== action.pr_number || observed.pr_number !== action.pr_number ||
        !validGitHubSha(observed.head_sha)) return;

    if (!this.#observePull(card, observed.pr_number, preflight.state, observed.head_sha, sequence, review, at) || superseded) return;
    if (preflight.state === "closed" || !sameTarget(action, preflight.target) ||
        (preflight.candidate_sha !== null && preflight.candidate_sha !== action.candidate_sha)) {
      this.#closeIntent(action, "pending", "changed", at);
      if (observed.head_sha === action.head_sha) this.#invalidate(action.card_id, at);
      this.#pollAt = at;
      return;
    }
    if (preflight.candidate_sha === null || !this.#mayDeliver(action, "pending", at)) return;
    if (!db.moveOutbox(this.#db, row.id, "pending", "sending",
      { attempts: row.attempts + 1, next_attempt_at: null, last_error: null })) return;
    const claimed = db.getOutbox(this.#db, row.id)!;
    this.#options.checkpoint?.("claim_written", claimed);
    return claimed;
  }

  #mayDeliver(action: Action, from: "pending" | "sending", at: number): boolean {
    return db.one(this.#db, `SELECT 1 FROM (${eligibleMerge}) e
      JOIN project p ON p.id = e.project_id AND p.enabled = 1
      JOIN merge_intent i ON i.gate_attempt_id = e.gate_attempt_id AND i.batch_id = e.batch_id
      JOIN outbox o ON o.id = i.outbox_id
      WHERE i.outbox_id = :outbox AND i.resolved_at IS NULL AND o.state = :from
        AND NOT EXISTS (SELECT 1 FROM core_wait WHERE card_id = e.card_id AND deadline_at <= :at)`,
    { outbox: action.outbox_id, from, at }) !== undefined;
  }

  #closeSupersededIntent(action: Action, from: "pending" | "sending", at: number): boolean {
    const current = currentGate(this.#db, action.card_id)?.id === action.id;
    if (current && db.getOpenMembership(this.#db, action.card_id)?.batch_id === action.batch_id) return false;
    this.#closeIntent(action, from, "changed", at);
    if (current) this.#invalidate(action.card_id, at);
    this.#pollAt = at;
    return true;
  }

  #settle(action: Action, result: MergeResult, from: "sending" | "unknown", sequence: number | undefined,
    review: number | undefined, at: number): void {
    const row = db.getOutbox(this.#db, action.outbox_id);
    if (row?.state !== from) return;
    if (from === "sending" && result.rest_accepted_sha !== undefined) {
      db.run(this.#db, "UPDATE merge_intent SET rest_accepted_sha = :sha WHERE outbox_id = :id",
        { id: action.outbox_id, sha: result.rest_accepted_sha });
      this.#pollAt = at;
    }
    const acceptedSha = action.rest_accepted_sha ?? result.rest_accepted_sha;
    if (result.state === "merged" && result.candidate.pr_number === action.pr_number) {
      const replyMatchesLanding = acceptedSha === undefined || acceptedSha === result.candidate.candidate_sha;
      const testedLanding = result.rest_intent_key === undefined
        ? sameCandidate(action, result.candidate)
        // Without a durable reply or recorded uncertainty, recovery could have lost a contradictory SHA.
        : (acceptedSha !== undefined || row.last_error === UNCERTAIN_REPLY) &&
          result.rest_intent_key === action.dedupe_key && sameTarget(action, result.candidate);
      const gated = result.external !== true && replyMatchesLanding && testedLanding;
      if (this.#recordMerge(action.card_id, result.candidate, action, review, at, result.merged_at, gated, result.rest_intent_key)) {
        this.#closeIntent(action, from, gated ? "merged" : "external", at);
        this.#pollAt = at;
        return;
      }
    }
    if (sequence !== undefined) {
      this.#recordObservedHead(action.card_id, action.pr_number, result.observed_head, sequence, review, at);
    }
    if (result.state === "changed" && sequence !== undefined) {
      this.#closeIntent(action, from, "changed", at);
      this.#observeRejection(action, result.observed_target, sequence, review, at);
      this.#pollAt = at;
    } else if (result.state === "absent" && from === "sending") {
      // A definitive refusal can be retried at the next poll with the same key and a fresh preflight.
      db.moveOutbox(this.#db, action.outbox_id, from, "pending");
    } else if (result.state === "absent" && from === "unknown") {
      // A lost reply may have witnessed a head change. Absence settles delivery, but cannot restore that approval.
      const current = currentGate(this.#db, action.card_id)?.id === action.id;
      if (!current || row.last_error !== UNCERTAIN_REPLY) {
        this.#closeIntent(action, from, "cancelled", at);
        if (current) {
          this.#invalidate(action.card_id, at, "current_head");
          // Cancelled intents retain the pull request's transport failures across reviews and restarts.
          const { failures } = db.one<{ failures: number }>(this.#db, `SELECT count(*) AS failures
            FROM merge_intent i JOIN outbox o ON o.id = i.outbox_id
            JOIN gate_attempt g ON g.id = i.gate_attempt_id
            WHERE g.card_id = :id AND g.pr_number = :pr AND i.resolution = 'cancelled'
              AND o.attempts > 0 AND o.last_error IS NULL`,
          { id: action.card_id, pr: action.pr_number })!;
          if (failures >= MAX_TRANSPORT_FAILURES) this.#fact(action.card_id, { state: "retry_exhausted" }, at);
        }
        this.#pollAt = at;
      } else if (!db.one(this.#db,
        "SELECT 1 FROM core_wait WHERE card_id = :id AND surfaced = 1", { id: action.card_id })) {
        // A definitive lookup permits a fresh preflight after a witnessed, inconclusive delivery reply.
        db.moveOutbox(this.#db, action.outbox_id, "unknown", "pending");
      }
    } else if (from === "sending") {
      db.moveOutbox(this.#db, action.outbox_id, from, "unknown",
        result.state === "invalid_success_evidence" ? {} : { last_error: sequence === undefined ? null : UNCERTAIN_REPLY });
    }
  }

  #observeRejection(action: Action, target: MergeTarget | undefined, sequence: number,
    review: number | undefined, at: number): void {
    const card = db.getCard(this.#db, action.card_id);
    if (card?.pr_number !== action.pr_number) return;
    const current = currentGate(this.#db, card.id)?.id === action.id;
    if (target?.pr_number === action.pr_number && validGitHubSha(target.head_sha)) {
      if (card.head_sha !== target.head_sha) {
        this.#observePull(card, target.pr_number, "open", target.head_sha, sequence, review, at);
      } else {
        // A rejection at the same head supplies no new open or closed status.
        applyPullObservation(this.#db, card.id, sequence, "core", () => undefined);
      }
      if (current && target.head_sha === action.head_sha) {
        this.#invalidate(card.id, at, validTarget(target) ? undefined : "current_head");
      }
    } else if (current) {
      const accepted = applyPullObservation(this.#db, card.id, sequence, "core",
        () => this.#invalidate(card.id, at, "confirm_head"));
      // The rejection still voids the attempt. Keep the newer pull request observation.
      if (!accepted) this.#invalidate(card.id, at, "current_head");
    }
  }

  #recordMerge(cardId: number, candidate: MergeCandidate, action: Action | undefined,
    review: number | undefined, at: number, merged_at?: number, gated = false, restIntentKey?: string): boolean {
    if (!validTarget(candidate) || !validGitHubSha(candidate.candidate_sha)) {
      // A changed head can void approval while the merge is still unconfirmed.
      this.#witnessHead(cardId, candidate.pr_number, candidate.head_sha, review, at);
      return false;
    }
    const written = db.run(this.#db, `INSERT INTO merge_observation
      (card_id, pr_number, head_sha, target_branch, base_sha, candidate_sha, outbox_id, gated, observed_at, rest_intent_key)
      VALUES (:cardId, :pr_number, :head_sha, :target_branch, :base_sha, :candidate_sha, :outbox, :gated, :at, :restKey)
      ON CONFLICT (card_id, pr_number) DO NOTHING`,
    { cardId, ...candidate, outbox: action?.outbox_id ?? null, gated: gated ? 1 : 0, at,
      restKey: gated ? restIntentKey ?? null : null });
    if (written === 0) return true;
    const attached = db.getCard(this.#db, cardId)?.pr_number === candidate.pr_number;
    if (gated) {
      if (attached) this.#fact(cardId, { state: "merged", merged_at }, at);
    } else {
      this.#fact(cardId, { state: attached ? "external" : "external_notice", merged_at,
        reason: `GitHub merged pull request #${candidate.pr_number} without confirmation of the requested gated merge.` }, at);
    }
    if (attached) this.#clearWait(cardId, "candidate");
    return true;
  }

  #closeIntent(action: Action, from: Action["delivery_state"],
    resolution: "merged" | "external" | "changed" | "cancelled", at: number): void {
    const sent = resolution === "merged";
    db.moveOutbox(this.#db, action.outbox_id, from, sent ? "sent" : "cancelled", { sent_at: sent ? at : null });
    db.run(this.#db, "UPDATE merge_intent SET resolved_at = :at, resolution = :resolution WHERE outbox_id = :id",
      { id: action.outbox_id, resolution, at });
    this.#clearWait(action.card_id, "merge");
    this.#fact(action.card_id, { state: "merge_resolved" }, at);
  }
}
