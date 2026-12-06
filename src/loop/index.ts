import { AsyncResource } from "node:async_hooks";
import * as db from "../db/index.ts";
import { assign, defaultPolicy, due, want, type ApplyResult, type Fact, type Policy } from "../engine/index.ts";
import { syncProjectTasks } from "../task-source/sync.ts";
import { applyFact, applyTaskFact } from "./facts.ts";
import { enqueueTaskStatus, Outbox, targetForRun, type Checkpoint, type OutboxOptions, type TaskStatus } from "./outbox.ts";
import type { AgentRuntime, Clock, Notifier, TaskSource } from "./ports.ts";
import { buildSchedule } from "./view.ts";

export { buildBatch, buildSlots, buildView } from "./view.ts";
export type * from "./ports.ts";
export type { TaskStatus } from "./outbox.ts";

const activeDatabases = new Set<db.Db | string>();

export const systemClock: Clock = {
  now: Date.now,
  at(time, wake) {
    const delay = Math.min(2 ** 31 - 1, Math.max(0, time - Date.now()));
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
  retryBaseMs?: number;
  maxOutboxAttempts?: number;
  onError?: (error: unknown) => void;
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
  #recoverAt = 0;
  #active = false;
  #queued = false;
  #cancelTimer?: () => void;
  #sender?: Promise<void>;
  #safety?: Promise<void>;
  #senderKey: db.Db | string;
  #wakeContext?: AsyncResource;

  constructor(options: LoopOptions) {
    this.#options = options;
    this.#db = options.db;
    this.#senderKey = this.#db.location() ?? this.#db;
    this.#clock = options.clock;
    this.#safetyInterval = positive(options.safetyIntervalMs ?? 5 * 60_000);
    const sender: OutboxOptions = {
      ...options,
      safetyIntervalMs: this.#safetyInterval,
      retryBaseMs: positive(options.retryBaseMs ?? 1_000),
      maxAttempts: positive(options.maxOutboxAttempts ?? 4),
      apply: (fact, at) => this.#apply(fact, at, this.#policy(), "outbox").reason === "applied",
    };
    this.#outbox = new Outbox(sender);
  }

  start(): void {
    if (this.#active) return;
    if (this.#db.isTransaction) throw new Error("Start the engine loop outside a database transaction");
    if (this.#sender !== undefined || this.#safety !== undefined) throw new Error("Wait for the loop to stop");
    if (activeDatabases.has(this.#senderKey)) throw new Error("This database already has a running engine loop");
    this.#outbox.recover();
    activeDatabases.add(this.#senderKey);
    this.#wakeContext = new AsyncResource("EngineLoop");
    this.#recoverAt = 0;
    this.#nextSafety = this.#clock.now();
    this.#active = true;
    this.wake();
  }

  /** Stops taking work and waits for operations already handed to ports to settle. */
  async stop(): Promise<void> {
    const owned = this.#active;
    this.#active = false;
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
    try {
      await Promise.all([this.#sender, this.#safety]);
    } finally {
      if (owned) {
        this.#wakeContext?.emitDestroy();
        this.#wakeContext = undefined;
        activeDatabases.delete(this.#senderKey);
      }
    }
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
      this.#schedule(at);
      if (this.#safety === undefined && this.#nextSafety <= at) {
        this.#safety = this.#check()
          .catch((error: unknown) => this.#options.onError?.(error))
          .finally(() => {
            this.#safety = undefined;
            this.#nextSafety = this.#clock.now() + this.#safetyInterval;
            this.wake();
          });
      }

      if (this.#sender === undefined && this.#recoverAt <= at) {
        if (this.#recoverAt !== 0) {
          this.#outbox.recover();
          this.#recoverAt = 0;
        }
        const row = db.nextDueOutbox(this.#db, at);
        if (row !== undefined) {
          this.#sender = this.#outbox.process(row)
            .catch((error: unknown) => {
              this.#recoverAt = this.#clock.now() + this.#safetyInterval;
              this.#options.onError?.(error);
            })
            .finally(() => {
              this.#sender = undefined;
              this.wake();
            });
        }
      }

      const deadline = db.listOpenRuns(this.#db).reduce((first, r) => Math.min(first, r.deadline_at ?? Infinity), Infinity);
      const nextSend = this.#sender === undefined
        ? Math.max(this.#recoverAt, db.nextOutboxTime(this.#db, at) ?? (this.#recoverAt || Infinity)) : Infinity;
      const nextSafety = this.#safety === undefined ? this.#nextSafety : Infinity;
      const next = Math.min(deadline, nextSafety, nextSend);
      if (this.#active && Number.isFinite(next)) this.#cancelTimer = this.#clock.at(next, () => this.wake());
    } catch (error) {
      this.#options.onError?.(error);
      if (this.#active) this.#cancelTimer = this.#clock.at(at + this.#safetyInterval, () => this.wake());
    }
  }

  #schedule(at: number): void {
    // Keep the slot snapshot and its grants under one write lock. Each fact writes its own audit and change list.
    db.transaction(this.#db, () => {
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
      // Starts are reconciled by the outbox. A status check racing a start could mistake it for a missing agent.
      if (run.state !== "running") continue;
      const target = targetForRun(run);
      if (target === null) continue;
      await this.#tryRead(async () => {
        const { launch_key, card_id } = run;
        const result = await runtime.result(target);
        if (result !== null && this.accept({
          type: "RunReported", card_id, launch_key, result,
        }, "safety").reason === "applied") return;
        if (!this.#active || db.getRun(this.#db, run.id)?.state !== "running") return;
        const observation = await runtime.status(target);
        if (observation.state === "found") {
          this.accept({ type: "RunObserved", run_id: run.id, ...observation.value }, "safety");
        } else if (observation.state === "not_found") {
          const id = this.#options.missingObservationId?.(launch_key) ?? `missing:${launch_key}`;
          this.accept({ type: "RunObserved", run_id: run.id, observation_id: id, status: "gone" }, "safety");
        }
      });
    }
    for (const project of db.listProjects(this.#db)) {
      if (!this.#active) return;
      if (!project.enabled) continue;
      await this.#tryRead(async () => {
        const at = this.#clock.now();
        await syncProjectTasks(this.#db, project.id, taskSource, {
          at,
          applyFact: (fact) => applyTaskFact(this.#db, fact, at, this.#policy()),
        });
        this.wake();
      });
    }
    for (const host of db.listHosts(this.#db)) {
      if (!this.#active) return;
      if (!host.enabled) continue;
      await this.#tryRead(async () => {
        const state = await runtime.health(host.id);
        if (db.getHost(this.#db, host.id)?.state === state) return;
        db.setHostState(this.#db, host.id, state);
        this.wake();
      });
    }
  }

  async #tryRead(read: () => Promise<void>): Promise<void> {
    try {
      await read();
    } catch (error) {
      this.#options.onError?.(error);
    }
  }
}

function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("Loop intervals and attempts must be positive integers");
  return value;
}
