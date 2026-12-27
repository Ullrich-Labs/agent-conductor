import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { canEverPlace } from "../engine/assign.ts";
import { hasReportedMerge } from "../engine/gate.ts";
import { acquireLoopOwner, ownsLoop, releaseLoopOwner, renewLoopOwner } from "../db/loop-owner.ts";
import * as db from "../db/index.ts";
import { recentlyFinishedRoutingRuns } from "../db/routing-evidence.ts";
import { applyPullObservation, capturePullObservation } from "../db/task-source.ts";
import { assign, defaultPolicy, due, want, type ApplyResult, type Fact, type Policy, type ProcessingFailed, type RunSettingsFact } from "../engine/index.ts";
import { hasStartReport, InvalidStoredReport, readStoredAgentReport, reportedFact } from "../runtime/reports.ts";
import { DEFAULT_SAFETY_INTERVAL_MS, type RuntimeHealth } from "../runtime/runtime.ts";
import { StaleTaskSyncError, syncProjectTasks } from "../task-source/sync.ts";
import { callPort, type PortCall } from "./call.ts";
import { GateMergeLoop } from "./gate-merge.ts";
import { applyFact, applyTaskFact } from "./facts.ts";
import { enqueueTaskStatus, Outbox, type Checkpoint, type OutboxOptions, type TaskStatus } from "./outbox.ts";
import {
  alertLaneReadyAt, alertsEnabledSince, monitorAlertAging, monitorAlertLookupRecovery, openAlertedNeed, retirePendingAlerts,
} from "./owner-alerts.ts";
import type { Clock, CorePipelinePorts, Notifier, TaskSource } from "./ports.ts";
import { observedSettingsFact, observedStatus, RunRuntime, runtimeConflictFact, type RuntimeProvider } from "./runtime.ts";
import { buildSchedule, trackedBatchDependencyWaits } from "./view.ts";
import { monitorIntegrations, monitorOutbox, monitorSchedule, monitorSettingsWaits, nextWaitDeadline, recordIntegrationWait } from "./wait-deadlines.ts";

export { buildBatch, buildSlots, buildView } from "./view.ts";
export type * from "./ports.ts";
export type { TaskStatus } from "./outbox.ts";

export class LoopLeaseBusy extends Error {
  constructor() { super("This database already has a running engine loop"); }
}

const LANES = ["cancel", "delivery", "alert"] as const;
const MAX_REPORT_ATTEMPTS = 4;
const PUBLICATION_POLL_MS = 15_000;

class LoopLeaseLost extends Error {
  constructor() { super("The engine loop lost its database lease"); }
}

export const systemClock: Clock = {
  now: Date.now,
  at(time, wake, maxWaitMs = Infinity) {
    const delay = Math.min(maxWaitMs, 2 ** 31 - 1, Math.max(0, time - Date.now()));
    const timer = setTimeout(wake, delay);
    return () => clearTimeout(timer);
  },
};

export interface LoopOptions {
  db: db.Db;
  clock: Clock;
  runtime: RuntimeProvider;
  taskSource?: TaskSource;
  reviewPublication?: OutboxOptions["reviewPublication"];
  notifier?: Notifier;
  /** Inject the vetted GitHub admission boundary and trusted runner together. */
  corePipeline?: CorePipelinePorts;
  reporting?: OutboxOptions["reporting"];
  /** Read the latest routing and limits. The supplied installation id must remain the launch-key namespace. */
  policy?: (installationId: string, projectId?: number) => Policy;
  safetyIntervalMs?: number;
  portTimeoutMs?: number;
  ownerLeaseMs?: number;
  retryBaseMs?: number;
  maxOutboxAttempts?: number;
  maxLookupAttempts?: number;
  onError?: (error: unknown) => void | Promise<void>;
  /** Fault injection at the sender's persistence and delivery boundaries. */
  checkpoint?: (step: Checkpoint, row: db.OutboxRow) => void;
}

/** One loop and sender per database. Fact producers call accept(), or wake() after a committed external write. */
export class EngineLoop {
  #options: LoopOptions;
  #db: db.Db;
  #clock: Clock;
  #outbox: Outbox;
  #pipeline: GateMergeLoop;
  #runtime: RunRuntime;
  #safetyInterval: number;
  #retryBaseMs: number;
  #portTimeout: number;
  #reportRetries = new Map<number, number>();
  #nextSafety = 0;
  #nextPublicationPoll = 0;
  #scheduleRetryAt = 0;
  #failedDeadlines = new Map<number, { deadline: number; retryAt: number }>();
  #lanes: Record<db.OutboxLane, { pending?: Promise<void>; retryAt: number }> = {
    cancel: { retryAt: 0 }, delivery: { retryAt: 0 }, alert: { retryAt: 0 },
  };
  #active = false;
  #queued = false;
  #cancelTimer?: () => void;
  #checking?: Promise<void>;
  #ownerId = randomUUID();
  #leaseMs: number;
  #renewAt = 0;
  #stopping?: Promise<void>;
  #wakeContext?: AsyncResource;
  #shutdown?: AbortController;
  #call: PortCall;

  constructor(options: LoopOptions) {
    this.#options = options;
    this.#db = options.db;
    this.#clock = options.clock;
    this.#safetyInterval = positive(options.safetyIntervalMs ?? DEFAULT_SAFETY_INTERVAL_MS);
    this.#retryBaseMs = positive(options.retryBaseMs ?? 1_000);
    this.#leaseMs = positive(options.ownerLeaseMs ?? 30_000);
    if (this.#leaseMs < 3) throw new RangeError("The engine loop lease must last at least 3 ms");
    this.#portTimeout = positive(options.portTimeoutMs ?? 30_000);
    this.#call = (call) => callPort(this.#clock, this.#portTimeout, this.#shutdown!.signal, (signal) => {
      this.#assertOwner();
      return call(signal);
    });
    this.#runtime = new RunRuntime(options.runtime, this.#call);
    const sender: OutboxOptions = {
      ...options,
      call: this.#call,
      runtime: this.#runtime,
      wake: () => this.wake(),
      triageEnabled: (projectId) => this.policyFor(projectId).gate_triage === true,
      consumeReport: (run, at, ref) => this.#consumeReport(run, at, ref),
      assertOwner: () => this.#assertOwner(),
      safetyIntervalMs: this.#safetyInterval,
      retryBaseMs: this.#retryBaseMs,
      maxAttempts: positive(options.maxOutboxAttempts ?? 4),
      maxLookupAttempts: positive(options.maxLookupAttempts ?? 4),
      apply: (fact, at) => this.#apply(fact, at, "outbox").reason === "applied",
    };
    this.#outbox = new Outbox(sender);
    this.#pipeline = new GateMergeLoop({
      db: this.#db, clock: this.#clock, call: this.#call, signal: () => this.#shutdown!.signal,
      ports: options.corePipeline, pollMs: this.#retryBaseMs,
      assertOwner: () => this.#assertOwner(),
      apply: (fact, at) => this.#apply(fact, at, "core"),
      tryItem: (failure, at, process) => this.#tryItem(failure, at, process),
      want: (view) => want(view, this.policyFor(view.card?.project_id)),
      wake: () => this.wake(), onError: (error) => this.#reportError(error), checkpoint: options.checkpoint,
    });
  }

  start(): void {
    if (this.#active) return;
    if (this.#db.isTransaction) throw new Error("Start the engine loop outside a database transaction");
    if (this.#stopping !== undefined) throw new Error("Wait for the loop to stop");
    const acquiredAt = db.transaction(this.#db, () => {
      const at = this.#clock.now();
      if (!acquireLoopOwner(this.#db, this.#ownerId, at, at + this.#leaseMs)) {
        throw new LoopLeaseBusy();
      }
      this.#outbox.recover();
      this.#pipeline.recover(at);
      this.#outbox.reviewFailedReminders(at);
      return at;
    });
    this.#renewAt = acquiredAt + Math.floor(this.#leaseMs / 3);
    this.#shutdown = new AbortController();
    this.#wakeContext = new AsyncResource("EngineLoop");
    for (const lane of LANES) this.#lanes[lane].retryAt = 0;
    this.#nextSafety = this.#clock.now();
    this.#nextPublicationPoll = this.#nextSafety;
    this.#scheduleRetryAt = 0;
    this.#failedDeadlines.clear();
    this.#reportRetries.clear();
    this.#active = true;
    this.wake();
  }

  /** Stops taking work, aborts port calls, and waits for local settlement. */
  stop(): Promise<void> {
    if (this.#stopping !== undefined) return this.#stopping;
    if (!this.#active) return Promise.resolve();
    this.#active = false;
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
    this.#stopping = this.#wakeContext!.runInAsyncScope(async () => {
      await Promise.resolve();
      try {
        await Promise.allSettled([this.#checking, this.#pipeline.stop(), ...LANES.map((lane) => this.#lanes[lane].pending)]);
        releaseLoopOwner(this.#db, this.#ownerId);
      } finally {
        this.#wakeContext?.emitDestroy();
        this.#wakeContext = undefined;
        this.#shutdown = undefined;
        this.#stopping = undefined;
      }
    });
    this.#shutdown?.abort();
    return this.#stopping;
  }

  #assertOwner(): void {
    const now = this.#clock.now();
    if (!ownsLoop(this.#db, this.#ownerId, now)) this.#heartbeat(now, true);
  }

  #heartbeat(at: number, force = false): void {
    if (!force && at < this.#renewAt) return;
    const renewedAt = db.transaction(this.#db, () => {
      const now = this.#clock.now();
      if (!renewLoopOwner(this.#db, this.#ownerId, now + this.#leaseMs)) throw new LoopLeaseLost();
      return now;
    });
    this.#renewAt = renewedAt + Math.floor(this.#leaseMs / 3);
  }

  #acceptObservation(fact: Extract<Fact, { type: "RunObserved" }> | undefined, settings?: RunSettingsFact): void {
    db.transaction(this.#db, () => {
      this.#shutdown!.signal.throwIfAborted();
      this.#assertOwner();
      const at = this.#clock.now();
      if (settings) this.#apply(settings, at, "safety");
      if (!fact) return;
      const run = db.getRun(this.#db, fact.run_id);
      if (run?.state !== "running") return;
      if (!this.#consumeReport(run, at, fact.external_ref)) return;
      if (db.getRun(this.#db, run.id)?.state === "running") {
        this.#tryItem({ type: "ProcessingFailed", item: "observation", card_id: run.card_id }, at,
          () => { this.#apply(fact, at, "safety"); });
      }
    });
    this.wake();
  }

  accept(fact: Fact, actor = "input"): ApplyResult {
    const result = db.transaction(this.#db, () => {
      const apply = () => this.#apply(fact, this.#clock.now(), actor);
      const card = fact.type === "PullRequestObserved" ? db.getCard(this.#db, fact.card_id) : undefined;
      if (!card) return apply();
      const sequence = capturePullObservation(this.#db, card.project_id);
      return applyPullObservation(this.#db, card.id, sequence, "core", apply)!.value;
    });
    this.wake();
    return result;
  }

  enqueueStatus(cardId: number, key: string, status: TaskStatus): number | null {
    const id = enqueueTaskStatus(this.#db, cardId, key, status, this.#clock.now());
    this.wake();
    return id;
  }

  /** Event producers can call this after committed settings or outbox changes. Multiple events share a pass. */
  wake(): void {
    if (!this.#active || this.#queued) return;
    this.#queued = true;
    // Fact producers can record an action in a wider transaction. Run only after it ends and outside its scope.
    this.#wakeContext!.runInAsyncScope(queueMicrotask, undefined, () => {
      this.#queued = false;
      if (this.#active) this.#pass();
    });
  }

  /** Effective policy for the loop and board, including available admission ports. */
  readonly policyFor = (projectId?: number): Policy => {
    const id = db.getInstallationId(this.#db);
    const { corePipeline, reviewPublication } = this.#options;
    const configured = (this.#options.policy ?? defaultPolicy)(id, projectId);
    return {
      ...configured,
      installation_id: id,
      gate: corePipeline ? "core" : "off",
      gate_triage: Boolean(corePipeline && this.#options.reporting && configured.gate_triage !== false),
      merge: corePipeline ? "core" : "owner",
      review_publication: reviewPublication === undefined ? undefined
        : reviewPublication.reviewer ? "summary_and_approval" : "summary",
    };
  };

  #apply(fact: Fact, at: number, actor: string): ApplyResult {
    return applyFact(this.#db, fact, at, this.policyFor, actor);
  }

  #pass(): void {
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
    const at = this.#clock.now();
    try {
      this.#heartbeat(at);
      const enabledSince = alertsEnabledSince(this.#options.notifier);
      let nextAlert = Infinity;
      if (at >= this.#scheduleRetryAt) {
        try {
          const { views, result, pipelineBatches } = this.#schedule(at);
          this.#pipeline.tick(at, views, result, pipelineBatches);
          db.transaction(this.#db, () => {
            this.#assertOwner();
            monitorSchedule(this.#db, at, views, result, this.policyFor);
            monitorIntegrations(this.#db, at);
            monitorSettingsWaits(this.#db, at);
            retirePendingAlerts(this.#db);
            if (enabledSince !== null) {
              nextAlert = monitorAlertAging(this.#db, at, this.policyFor);
              if (this.#lanes.alert.pending === undefined) nextAlert = Math.min(nextAlert, monitorAlertLookupRecovery(this.#db, at));
            }
            monitorOutbox(this.#db, at, this.policyFor, enabledSince);
          });
          this.#scheduleRetryAt = 0;
        } catch (error) {
          this.#scheduleRetryAt = at + this.#safetyInterval;
          this.#reportError(error);
          if (!this.#active) return;
        }
      }
      const publication = db.listPublicationDeadlines(this.#db);
      const publicationProjects = new Set(publication.filter((wait) => wait.deadline_at > at).map((wait) => wait.project_id));
      const nextPublication = this.#options.taskSource && publicationProjects.size > 0 ? this.#nextPublicationPoll : Infinity;
      const safetyDue = this.#nextSafety <= at;
      if (this.#checking === undefined && (safetyDue || nextPublication <= at)) {
        this.#checking = (safetyDue ? this.#check() : this.#pollPublication(publicationProjects))
          .catch((error: unknown) => this.#reportError(error))
          .finally(() => {
            this.#checking = undefined;
            const now = this.#clock.now();
            this.#nextPublicationPoll = now + PUBLICATION_POLL_MS;
            // Avoid back-to-back GitHub reads when a short poll lands near the regular check.
            this.#nextSafety = safetyDue ? Math.max(at + this.#safetyInterval, now)
              : Math.max(this.#nextSafety, this.#nextPublicationPoll);
            this.wake();
          });
      }

      const alertReadyAt = alertLaneReadyAt(this.#db, this.#options.notifier);
      for (const lane of LANES) {
        if (lane !== "alert" || (enabledSince !== null && alertReadyAt <= at)) this.#startSender(lane, at);
      }
      const open = db.listOpenRuns(this.#db);
      const openIds = new Set([...open.map((run) => run.id), ...publication.map((wait) => wait.run_id)]);
      for (const id of this.#failedDeadlines.keys()) if (!openIds.has(id)) this.#failedDeadlines.delete(id);
      const deadline = Math.min(
        ...open.map((run) => this.#deadlineWake(run)),
        ...publication.map((wait) => this.#deadlineRetryAt(wait.run_id, wait.deadline_at)),
      );
      const nextSend = Math.min(...LANES.map((lane) => {
        if (lane === "alert" && enabledSince === null) return Infinity;
        const { pending, retryAt } = this.#lanes[lane];
        if (pending !== undefined) return Infinity;
        const nextAction = db.nextOutboxTime(this.#db, at, lane, this.#options.reviewPublication !== undefined);
        return Math.max(retryAt, nextAction ?? (retryAt || Infinity), lane === "alert" ? alertReadyAt : 0);
      }));
      const nextCheck = this.#checking === undefined ? Math.min(this.#nextSafety, nextPublication) : Infinity;
      const nextReport = Math.min(...this.#reportRetries.values());
      const next = Math.min(this.#scheduleRetryAt || Math.min(deadline, nextReport, nextWaitDeadline(this.#db), nextAlert),
        nextCheck, nextSend, this.#renewAt, this.#scheduleRetryAt || this.#pipeline.nextWake());
      if (this.#active && Number.isFinite(next)) this.#arm(next);
    } catch (error) {
      this.#reportError(error);
      if (this.#active) this.#arm(Math.min(at + this.#safetyInterval, Math.max(at + 1_000, this.#renewAt)));
    }
  }

  #startSender(lane: db.OutboxLane, at: number): void {
    const sender = this.#lanes[lane];
    if (sender.pending !== undefined || sender.retryAt > at) return;
    if (sender.retryAt !== 0) {
      this.#outbox.recover(lane);
      sender.retryAt = 0;
    }
    const row = db.nextDueOutbox(this.#db, at, lane, this.#options.reviewPublication !== undefined);
    if (row === undefined) return;
    sender.pending = this.#outbox.process(row)
      .catch((error: unknown) => {
        this.#reportError(error);
        if (!this.#active) return;
        try {
          this.#outbox.defer(row);
        } catch (deferError) {
          sender.retryAt = this.#clock.now() + this.#safetyInterval;
          this.#reportError(deferError);
        }
      })
      .finally(() => {
        sender.pending = undefined;
        this.wake();
      });
  }

  #arm(at: number): void {
    const bounded = Math.min(at, this.#clock.now() + this.#safetyInterval);
    this.#cancelTimer = this.#clock.at(bounded, () => this.wake(), this.#safetyInterval);
  }

  #reportError(error: unknown): void {
    if (!this.#active) return;
    if (error instanceof LoopLeaseLost) void this.stop().catch(() => {});
    try {
      void Promise.resolve(this.#options.onError?.(error)).catch(() => {});
    } catch {
      // Error reporting must never interrupt the loop.
    }
  }

  #tryItem(failure: ProcessingFailed, at: number, process: () => void): boolean {
    try {
      db.transaction(this.#db, process);
      return true;
    } catch (error) {
      this.#reportError(error);
      if (!this.#active) throw error;
      db.transaction(this.#db, () => { this.#apply(failure, at, "engine"); });
      return false;
    }
  }

  #deadlineWake(run: db.RunRow): number {
    // An open cancellation entry is the owner's reminder. Preserve the run deadline without emitting it again.
    if (run.cancel_requested_at !== null && run.state === "running" &&
      db.listOpenNeedsOwnerFor(this.#db, { card_id: run.card_id }).some((need) =>
        need.kind === "cancel_unclear" && (need.run_id === null || need.run_id === run.id))) return Infinity;
    return this.#deadlineRetryAt(run.id, run.deadline_at);
  }

  #deadlineRetryAt(runId: number, deadline: number | null): number {
    const failed = this.#failedDeadlines.get(runId);
    return failed !== undefined && failed.deadline === deadline ? failed.retryAt : deadline ?? Infinity;
  }

  #applyDeadline(fact: Extract<Fact, { type: "DeadlinePassed" | "PublicationDeadlinePassed" }>, cardId: number, at: number): void {
    const ok = this.#tryItem({ type: "ProcessingFailed", item: "deadline", card_id: cardId }, at,
      () => { this.#apply(fact, at, "timer"); });
    if (ok) this.#failedDeadlines.delete(fact.run_id);
    else this.#failedDeadlines.set(fact.run_id, { deadline: fact.deadline_at, retryAt: at + this.#safetyInterval });
  }

  #processDeadlines(runs: readonly db.RunRow[], at: number): void {
    const dueRuns = new Map(runs.filter((run) => this.#deadlineWake(run) <= at).map((run) => [run.id, run]));
    for (const fact of due([...dueRuns.values()], at)) {
      const run = dueRuns.get(fact.run_id)!;
      this.#applyDeadline(fact, run.card_id, at);
    }
  }

  #schedule(at: number) {
    // Keep the slot snapshot and grants under one write lock. Individual facts get independent savepoints.
    return db.transaction(this.#db, () => {
      this.#assertOwner();
      this.#processDeadlines(db.listOpenRuns(this.#db), at);
      for (const { card_id, run_id, deadline_at } of db.listPublicationDeadlines(this.#db)) {
        if (this.#deadlineRetryAt(run_id, deadline_at) <= at) {
          this.#applyDeadline({ type: "PublicationDeadlinePassed", card_id, run_id, deadline_at }, card_id, at);
        }
      }
      for (const run of db.listPendingReportRuns(this.#db)) this.#consumeReport(run, at);
      this.#outbox.reviewFailedLabels(at);
      let { views, loads, slots } = buildSchedule(this.#db);
      let refreshed = false;
      for (const view of views) {
        const card = view.card;
        if (!card) continue;
        const needs = view.needs.filter((need) => need.resolved_at === null);
        if (needs.length === 0 && (card.hold === "owner" ||
          (card.stage === "merge" && card.hold === "none" && !view.core_merge && this.policyFor(card.project_id).merge === "owner"))) {
          // Reconcile a dismissed entry with the scheduling reason and the derived hold.
          if (this.#apply({ type: "RefreshWait", card_id: card.id }, at, "scheduler").reason === "applied") refreshed = true;
        } else if (needs.some((need) => need.kind === "cannot_place") &&
          canEverPlace(want(view, this.policyFor(card.project_id)), slots)) {
          this.#apply({ type: "PlacementRestored", card_id: card.id }, at, "scheduler");
          refreshed = true;
        }
      }
      if (refreshed) ({ views, loads, slots } = buildSchedule(this.#db));
      const policies = new Map<number, Policy>();
      const wants = views.map((view) => {
        const policy = this.policyFor(view.card?.project_id);
        if (view.card) policies.set(view.card.id, policy);
        return want(view, policy);
      });
      const result = assign(wants, slots, loads, (cardId) => policies.get(cardId)!);
      const pipelineBatches = new Set<number>();
      for (const { card, membership, merge_intent_open, core_merge } of views) {
        if (card && membership && (merge_intent_open || card.stage === "gate" ||
            (core_merge && (card.stage === "merge" || hasReportedMerge(card))))) pipelineBatches.add(membership.batch_id);
      }
      const dependencyWaits = trackedBatchDependencyWaits(this.#db, views);
      const stuck = result.stuck.filter((fact) => !pipelineBatches.has(fact.batch_id) &&
        !fact.cards.every(({ card_id, reason }) => reason === "dependency_open" && dependencyWaits.has(card_id)));
      const stuckIds = new Set(stuck.map((fact) => fact.batch_id));
      for (const { id, batch_id } of db.listOpenNeedsOwner(this.#db).filter((need) => need.kind === "batch_stuck")) {
        if (batch_id !== null && !stuckIds.has(batch_id) && db.getBatch(this.#db, batch_id)?.state === "running") {
          db.resolveNeedsOwner(this.#db, id, { resolution: "batch_progress", resolved_by: null, at });
        }
      }
      for (const fact of [...result.grants, ...result.impossible, ...stuck]) {
        const subject = "card_id" in fact ? { card_id: fact.card_id } : { batch_id: fact.batch_id };
        this.#tryItem({ type: "ProcessingFailed", item: "schedule", ...subject }, at,
          () => { this.#apply(fact, at, "scheduler"); });
      }
      return { views, result, pipelineBatches };
    });
  }

  /** True once this run has no pending report to protect from conflicting reconciliation. */
  #consumeReport(run: db.RunRow, at: number, externalRef?: string): boolean {
    const { report_id } = run;
    if (report_id === null || run.report_applied_at !== null || run.report_failed_at !== null) return true;
    const cancelling = run.cancel_requested_at !== null && db.isOpenRunState(run.state);
    const establishesStart = cancelling && (run.state === "starting" || run.state === "unknown") && hasStartReport(run);
    // A receipt can establish the start, but its task outcome cannot release a cancelling worker's slot.
    if (cancelling && !establishesStart) {
      this.#reportRetries.delete(run.id);
      return true;
    }
    if ((this.#reportRetries.get(run.id) ?? 0) > at) return false;
    if (run.report_apply_failures >= MAX_REPORT_ATTEMPTS) return this.#reviewReportFailure(run, report_id, at);

    this.#processDeadlines([run], at);
    try {
      db.transaction(this.#db, () => {
        if (establishesStart) {
          const result = this.#apply({ type: "ReportConfirmedStart", run_id: run.id, external_ref: externalRef }, at, "inbox");
          if (result.reason !== "applied") throw new Error("Stored report could not confirm the start.");
          return;
        }
        const current = db.getRun(this.#db, run.id)!;
        let fact: ReturnType<typeof reportedFact> | undefined;
        try {
          fact = reportedFact(readStoredAgentReport(current));
        } catch (error) {
          if (!(error instanceof InvalidStoredReport)) throw error;
          this.#apply({ type: "ProcessingFailed", item: "report", card_id: run.card_id }, at, "engine");
        }
        if (fact !== undefined) {
          const result = this.#apply({ ...fact, external_ref: externalRef }, at, "inbox");
          if (result.reason !== "late" && result.reason !== "applied") throw new Error("Stored report could not be applied.");
          if (result.reason === "late" && current.late_report_result === null) {
            db.recordEvent(this.#db, { kind: "RunReportedLate", actor: "engine", at, card_id: run.card_id, run_id: run.id });
          }
        }
        if (!db.markRunReportApplied(this.#db, report_id, at)) throw new Error("Could not mark the report handled.");
      });
    } catch (error) {
      this.#reportError(error);
      if (!this.#active) throw error;
      if (!db.recordRunReportApplyFailure(this.#db, report_id)) {
        throw new Error("Could not count the report application failure.", { cause: error });
      }
      if (run.report_apply_failures + 1 >= MAX_REPORT_ATTEMPTS) return this.#reviewReportFailure(run, report_id, at);
      this.#reportRetries.set(run.id, at + this.#retryBaseMs);
      return false;
    }
    this.#reportRetries.delete(run.id);
    return true;
  }

  #reviewReportFailure(run: db.RunRow, reportId: string, at: number): boolean {
    try {
      db.transaction(this.#db, () => {
        const result = this.#apply({ type: "ReportApplicationFailed", run_id: run.id }, at, "engine");
        if (result.reason !== "applied" || !db.markRunReportFailed(this.#db, reportId, at)) {
          throw new Error("Could not record the report application failure.");
        }
      });
      this.#reportRetries.delete(run.id);
      return true;
    } catch (error) {
      this.#reportError(error);
      if (!this.#active) throw error;
    }
    this.#reportRetries.set(run.id, at + this.#safetyInterval);
    return false;
  }

  async #check(): Promise<void> {
    // These reads have independent failures. A project or host that cannot answer must not hide the rest.
    const recent = recentlyFinishedRoutingRuns(this.#db, this.#clock.now() - 2 * this.#safetyInterval);
    for (const run of [...db.listOpenRuns(this.#db), ...recent]) {
      if (!this.#active) return;
      if ((run.state !== "running" && run.state !== "succeeded") || run.host_id === null) continue;
      await this.#tryRead(async () => {
        const found = await this.#runtime.status(run, this.#safetyInterval, run.state === "succeeded").catch((error: unknown) => {
          const conflict = runtimeConflictFact(run, error);
          if (this.#active && conflict) this.#acceptObservation(undefined, conflict);
          throw error;
        });
        if (!this.#active || found === undefined) return;
        this.#acceptObservation({ type: "RunObserved", run_id: run.id, observation_id: found.observation.id,
          status: observedStatus(found.observation), external_ref: found.handle.reference },
        observedSettingsFact(run.id, found.handle.reference, found.observation));
      });
    }
    for (const project of this.#options.taskSource === undefined ? [] : db.listProjects(this.#db)) {
      if (!this.#active) return;
      await this.#syncProject(project);
    }
    for (const host of db.listHosts(this.#db)) {
      if (!this.#active) return;
      if (!host.enabled) continue;
      await this.#checkIntegration(`poll:runtime:${host.id}`, `The runtime server ${host.name} needs attention in Settings.`,
        this.policyFor().deadlines.unknown, async () => {
        const { available, cancelConfirmation, warning, identityState } = await this.#runtime.health(host.id);
        const state = available ? "online" : "offline";
        if (!this.#active) return true;
        return db.transaction(this.#db, () => {
          this.#assertOwner();
          const at = this.#clock.now();
          db.setHostRuntimeHealth(this.#db, host.id, state, at, cancelConfirmation ?? null, identityState);
          this.#recordHostWarning(host, available, warning, at);
          // A warning with a run already has a specific entry and no second alert is needed.
          const namedRun = warning && db.listOpenRuns(this.#db).some((run) => run.host_id === host.id);
          return Boolean(namedRun || (available && !warning && identityState !== "unpaired" && identityState !== "mismatch"));
        });
      });
    }
  }

  async #pollPublication(projectIds: ReadonlySet<number>): Promise<void> {
    for (const id of projectIds) {
      if (!this.#active) return;
      const project = db.getProject(this.#db, id);
      if (!project?.enabled) continue;
      const at = this.#clock.now();
      if (db.listPublicationDeadlines(this.#db).some((wait) => wait.project_id === id && wait.deadline_at > at)) {
        await this.#syncProject(project, "pulls");
      }
    }
  }

  async #syncProject(project: db.ProjectRow, mode: "all" | "pulls" = "all"): Promise<void> {
    const { taskSource } = this.#options;
    if (!project.enabled || taskSource === undefined) return;
    const intervalMs = this.#safetyInterval;
    const polls = taskSource.separatePolls ? [{ lane: "pulls", intervalMs }, { lane: "issues", intervalMs }] as const : [undefined];
    for (const poll of polls) {
      if (!this.#active) return;
      if (mode === "pulls" && poll?.lane === "issues") continue;
      await this.#checkIntegration(`poll:source:${project.id}:${poll?.lane ?? "all"}`,
        `Task sync for ${project.name}: the ${poll?.lane === "issues" ? "issue poll"
          : poll?.lane === "pulls" ? "pull request poll" : "combined poll"} has not completed successfully.`,
        this.policyFor(project.id).deadlines.unknown, async () => {
          const at = this.#clock.now();
          await syncProjectTasks(this.#db, project.id, {
            readChanges: (repo, cursor, targets, _signal, _remainingMs, _poll, capturePull) => {
              const deadline = this.#clock.now() + this.#portTimeout;
              return this.#call((signal) => taskSource.readChanges(repo, cursor, targets, signal, () => deadline - this.#clock.now(), poll,
                capturePull && ((number) => {
                  signal.throwIfAborted();
                  const observePull = capturePull(number);
                  return (pull) => {
                    signal.throwIfAborted();
                    observePull(pull);
                  };
                })));
            },
          }, {
            at,
            beforeWrite: () => {
              this.#shutdown!.signal.throwIfAborted();
              this.#assertOwner();
            },
            applyFact: (fact) => applyTaskFact(this.#db, fact, at, this.policyFor),
          });
          return taskSource.isConfigured?.() ?? true;
        });
    }
  }

  #recordHostWarning(host: db.HostRow, available: boolean, warning: RuntimeHealth["warning"], at: number): void {
    const existing = db.one<{ id: number }>(this.#db, `SELECT n.id FROM needs_owner n JOIN run r ON r.id = n.run_id
      WHERE n.kind = 'host_unhealthy' AND n.resolved_at IS NULL AND r.host_id = :host`, { host: host.id });
    if (available && !warning && existing) {
      db.resolveNeedsOwner(this.#db, existing.id, { resolution: "host_recovered", resolved_by: null, at });
    }
    if (!warning || existing) return;
    const run = db.listOpenRuns(this.#db).find((candidate) => candidate.host_id === host.id);
    if (!run) return;
    const cause = db.recordEvent(this.#db, { at, actor: "engine", kind: "RuntimeHostWarning", run_id: run.id, card_id: run.card_id,
      data: { host_id: host.id, warning } });
    const reason = warning === "identity_changed" ? `${host.name} answered with a different runtime identity.`
      : `${host.name} could not find multiple known threads. Worker termination is unconfirmed.`;
    openAlertedNeed(this.#db, { card_id: run.card_id, run_id: run.id, kind: "host_unhealthy", reason,
      cause_event_id: cause, options: ["change_settings"] }, at);
  }

  async #checkIntegration(key: string, reason: string, timeout: number, read: () => Promise<boolean>): Promise<void> {
    const deadline = this.#clock.now() + timeout;
    let recovered = false;
    try {
      recovered = await read();
    } catch (error) {
      if (error instanceof StaleTaskSyncError) return;
      this.#reportError(error);
    }
    if (!this.#active) return;
    db.transaction(this.#db, () => {
      this.#assertOwner();
      recordIntegrationWait(this.#db, key, recovered ? null : { reason, deadline, repeatMs: timeout }, this.#clock.now());
    });
    this.wake();
  }

  async #tryRead(read: () => Promise<void>): Promise<void> {
    try {
      await read();
    } catch (error) {
      this.#reportError(error);
    }
  }
}

function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("Loop intervals and attempts must be positive integers");
  return value;
}
