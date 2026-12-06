import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { acquireLoopOwner, ownsLoop, releaseLoopOwner, renewLoopOwner } from "../db/loop-owner.ts";
import * as db from "../db/index.ts";
import { assign, defaultPolicy, due, want, type ApplyResult, type Fact, type Policy } from "../engine/index.ts";
import { syncProjectTasks } from "../task-source/sync.ts";
import { callPort, type PortCall } from "./call.ts";
import { applyFact, applyTaskFact } from "./facts.ts";
import { enqueueTaskStatus, Outbox, targetForRun, type Checkpoint, type OutboxOptions, type TaskStatus } from "./outbox.ts";
import type { AgentRuntime, Clock, Notifier, TaskSource } from "./ports.ts";
import { buildSchedule } from "./view.ts";

export { buildBatch, buildSlots, buildView } from "./view.ts";
export type * from "./ports.ts";
export type { TaskStatus } from "./outbox.ts";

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
  runtime: AgentRuntime;
  taskSource: TaskSource;
  notifier: Notifier;
  /** Read the latest routing and limits. The supplied installation id must remain the launch-key namespace. */
  policy?: (installationId: string) => Policy;
  /** Stable id for a conclusive missing-agent observation when the adapter has no observation id. */
  missingObservationId?: (launchKey: string) => string;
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
  #safetyInterval: number;
  #nextSafety = 0;
  #senderRetryAt = 0;
  #active = false;
  #queued = false;
  #cancelTimer?: () => void;
  #sender?: Promise<void>;
  #safety?: Promise<void>;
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
    this.#safetyInterval = positive(options.safetyIntervalMs ?? 5 * 60_000);
    this.#leaseMs = positive(options.ownerLeaseMs ?? 30_000);
    if (this.#leaseMs < 3) throw new RangeError("The engine loop lease must last at least 3 ms");
    const timeout = positive(options.portTimeoutMs ?? 30_000);
    this.#call = (call) => callPort(this.#clock, timeout, this.#shutdown!.signal, (signal) => {
      this.#assertOwner();
      return call(signal);
    });
    const sender: OutboxOptions = {
      ...options,
      call: this.#call,
      assertOwner: () => this.#assertOwner(),
      safetyIntervalMs: this.#safetyInterval,
      retryBaseMs: positive(options.retryBaseMs ?? 1_000),
      maxAttempts: positive(options.maxOutboxAttempts ?? 4),
      maxLookupAttempts: positive(options.maxLookupAttempts ?? 4),
      apply: (fact, at) => this.#apply(fact, at, this.#policy(), "outbox").reason === "applied",
    };
    this.#outbox = new Outbox(sender);
  }

  start(): void {
    if (this.#active) return;
    if (this.#db.isTransaction) throw new Error("Start the engine loop outside a database transaction");
    if (this.#stopping !== undefined) throw new Error("Wait for the loop to stop");
    const acquiredAt = db.transaction(this.#db, () => {
      const at = this.#clock.now();
      if (!acquireLoopOwner(this.#db, this.#ownerId, at, at + this.#leaseMs)) {
        throw new Error("This database already has a running engine loop");
      }
      this.#outbox.recover();
      return at;
    });
    this.#renewAt = acquiredAt + Math.floor(this.#leaseMs / 3);
    this.#shutdown = new AbortController();
    this.#wakeContext = new AsyncResource("EngineLoop");
    this.#senderRetryAt = 0;
    this.#nextSafety = this.#clock.now();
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
        await Promise.allSettled([this.#sender, this.#safety]);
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
    if (!ownsLoop(this.#db, this.#ownerId, this.#clock.now())) throw new LoopLeaseLost();
  }

  #heartbeat(at: number): void {
    if (at < this.#renewAt) return;
    const renewedAt = db.transaction(this.#db, () => {
      const now = this.#clock.now();
      if (!renewLoopOwner(this.#db, this.#ownerId, now, now + this.#leaseMs)) throw new LoopLeaseLost();
      return now;
    });
    this.#renewAt = renewedAt + Math.floor(this.#leaseMs / 3);
  }

  #acceptSafety(fact: Fact): ApplyResult {
    const result = db.transaction(this.#db, () => {
      this.#shutdown!.signal.throwIfAborted();
      this.#assertOwner();
      return this.#apply(fact, this.#clock.now(), this.#policy(), "safety");
    });
    this.wake();
    return result;
  }

  accept(fact: Fact, actor = "input"): ApplyResult {
    const result = db.transaction(this.#db, () => this.#apply(fact, this.#clock.now(), this.#policy(), actor));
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

  #policy(): Policy {
    const id = db.getInstallationId(this.#db);
    return { ...(this.#options.policy ?? defaultPolicy)(id), installation_id: id };
  }

  #apply(fact: Fact, at: number, policy: Policy, actor: string): ApplyResult {
    return applyFact(this.#db, fact, at, policy, actor);
  }

  #pass(): void {
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
    const at = this.#clock.now();
    try {
      this.#heartbeat(at);
      this.#schedule(at);
      if (this.#safety === undefined && this.#nextSafety <= at) {
        this.#safety = this.#check()
          .catch((error: unknown) => this.#reportError(error))
          .finally(() => {
            this.#safety = undefined;
            this.#nextSafety = this.#clock.now() + this.#safetyInterval;
            this.wake();
          });
      }

      if (this.#sender === undefined && this.#senderRetryAt <= at) {
        if (this.#senderRetryAt !== 0) {
          this.#outbox.recover();
          this.#senderRetryAt = 0;
        }
        const row = db.nextDueOutbox(this.#db, at);
        if (row !== undefined) {
          this.#sender = this.#outbox.process(row)
            .catch((error: unknown) => {
              this.#reportError(error);
              if (!this.#active) return;
              try {
                this.#outbox.defer(row);
              } catch (deferError) {
                this.#senderRetryAt = this.#clock.now() + this.#safetyInterval;
                this.#reportError(deferError);
              }
            })
            .finally(() => {
              this.#sender = undefined;
              this.wake();
            });
        }
      }

      const deadline = db.listOpenRuns(this.#db).reduce((first, r) => Math.min(first, r.deadline_at ?? Infinity), Infinity);
      const nextSend = this.#sender === undefined
        ? Math.max(this.#senderRetryAt, db.nextOutboxTime(this.#db, at) ?? (this.#senderRetryAt || Infinity)) : Infinity;
      const nextSafety = this.#safety === undefined ? this.#nextSafety : Infinity;
      const next = Math.min(deadline, nextSafety, nextSend, this.#renewAt);
      if (this.#active && Number.isFinite(next)) this.#arm(next);
    } catch (error) {
      this.#reportError(error);
      if (this.#active) this.#arm(Math.min(at + this.#safetyInterval, Math.max(at + 1_000, this.#renewAt)));
    }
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

  #schedule(at: number): void {
    // Keep the slot snapshot and its grants under one write lock. Each fact writes its own audit and change list.
    db.transaction(this.#db, () => {
      this.#assertOwner();
      const policy = this.#policy();
      for (const fact of due(db.listOpenRuns(this.#db), at)) this.#apply(fact, at, policy, "timer");
      const { views, slots, loads } = buildSchedule(this.#db);
      const result = assign(views.map((view) => want(view, policy)), slots, loads, policy);
      for (const fact of [...result.grants, ...result.impossible, ...result.stuck]) this.#apply(fact, at, policy, "scheduler");
    });
  }

  async #check(): Promise<void> {
    const { runtime, taskSource } = this.#options;
    // These reads have independent failures. A project or host that cannot answer must not hide the rest.
    for (const run of db.listOpenRuns(this.#db)) {
      if (!this.#active) return;
      // Reports prove a run exists. Only the outbox can establish absence of an exact start or fix delivery.
      if (run.state !== "running" && run.state !== "unknown") continue;
      const target = targetForRun(run);
      if (target === null) continue;
      await this.#tryRead(async () => {
        const { launch_key, card_id } = run;
        const result = await this.#call((signal) => runtime.result(target, signal));
        if (this.#active && result !== null && this.#acceptSafety({
          type: "RunReported", card_id, launch_key, result,
        }).reason === "applied") return;
        if (!this.#active) return;
        const current = db.getRun(this.#db, run.id);
        const statusTarget = current?.state === "running" ? targetForRun(current) : null;
        if (statusTarget === null) return;
        const observation = await this.#call((signal) => runtime.status(statusTarget, undefined, signal));
        if (!this.#active) return;
        if (observation.state === "found") {
          this.#acceptSafety({ type: "RunObserved", run_id: run.id, ...observation.value });
        } else if (observation.state === "not_found") {
          const id = this.#options.missingObservationId?.(launch_key) ?? `missing:${launch_key}`;
          this.#acceptSafety({ type: "RunObserved", run_id: run.id, observation_id: id, status: "gone" });
        }
      });
    }
    for (const project of db.listProjects(this.#db)) {
      if (!this.#active) return;
      if (!project.enabled) continue;
      await this.#tryRead(async () => {
        const at = this.#clock.now();
        await syncProjectTasks(this.#db, project.id, {
          readChanges: (repo, cursor, targets) => this.#call((signal) => taskSource.readChanges(repo, cursor, targets, signal)),
        }, {
          at,
          beforeWrite: () => {
            this.#shutdown!.signal.throwIfAborted();
            this.#assertOwner();
          },
          applyFact: (fact) => applyTaskFact(this.#db, fact, at, this.#policy()),
        });
        this.wake();
      });
    }
    for (const host of db.listHosts(this.#db)) {
      if (!this.#active) return;
      if (!host.enabled) continue;
      await this.#tryRead(async () => {
        const state = await this.#call((signal) => runtime.health(host.id, signal));
        if (!this.#active) return;
        db.transaction(this.#db, () => {
          this.#assertOwner();
          if (db.getHost(this.#db, host.id)?.state !== state) db.setHostState(this.#db, host.id, state);
        });
        this.wake();
      });
    }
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
