import * as db from "../db/index.ts";
import type { PortCall } from "./call.ts";
import type { AgentKind, Fact } from "../engine/index.ts";
import type {
  AgentAction, AgentObservation, AgentRuntime, AgentSend, AgentStart, AgentTarget, Clock, Delivery, Lookup,
  Notifier, TaskSource,
} from "./ports.ts";

export type Checkpoint =
  | "before_claim" | "claim_written" | "claim_committed" | "delivery_returned" | "settlement_written" | "settlement_committed";

export interface OutboxOptions {
  db: db.Db;
  clock: Clock;
  call: PortCall;
  assertOwner(): void;
  runtime: AgentRuntime;
  notifier: Notifier;
  taskSource: TaskSource;
  apply(fact: Fact, at: number): boolean;
  retryBaseMs: number;
  maxAttempts: number;
  maxLookupAttempts: number;
  safetyIntervalMs: number;
  checkpoint?: (step: Checkpoint, row: db.OutboxRow) => void;
}

type StartAction = { kind: "launch" | "fix"; request: AgentStart };
type Action = StartAction
  | { kind: "nudge"; request: AgentTarget }
  | { kind: "cancel"; request: AgentTarget }
  | { kind: "alert"; need: db.NeedsOwnerRow }
  | { kind: "comment"; repo: string; issue: number; body: string }
  | { kind: "label"; repo: string; issue: number; label: string; present: boolean };

export type TaskStatus =
  | { kind: "comment"; body: string }
  | { kind: "label"; label: string; present: boolean };

type DeliveryResult = Delivery<string | void>;

export function targetForRun(run: db.RunRow): AgentTarget | null {
  const { host_id, runtime, launch_key, external_ref } = run;
  if (host_id === null || runtime === null) return null;
  return { host_id, runtime, launch_key, external_ref };
}

function startsRun(row: db.OutboxRow, run: db.RunRow): boolean {
  return row.kind === "launch" || (row.kind === "send" && row.dedupe_key === `send:${run.launch_key}`);
}

export function enqueueTaskStatus(conn: db.Db, cardId: number, key: string, status: TaskStatus, at: number): number | null {
  const card = db.getCard(conn, cardId);
  if (card === undefined) throw new Error("The task status has no card");
  const project = db.getProject(conn, card.project_id)!;
  return db.enqueueOutbox(conn, {
    kind: status.kind, dedupe_key: `task:${cardId}:${key}`, card_id: cardId,
    payload: { ...status, repo: project.repo, issue: issueNumber(card.source_key) },
  }, at);
}

function issueNumber(key: string): number {
  const issue = Number(key);
  if (!Number.isSafeInteger(issue) || issue < 1 || String(issue) !== key) throw new Error("Invalid issue number");
  return issue;
}

function readAction(conn: db.Db, row: db.OutboxRow, run: db.RunRow | undefined): Action | null {
  const payload = JSON.parse(row.payload) as Record<string, unknown> | null;
  switch (row.kind) {
    case "merge":
      return null; // Core merges arrive in slice 2.
    case "alert": {
      const need = typeof payload?.need === "number" ? db.getNeedsOwner(conn, payload.need) : undefined;
      return need === undefined ? null : { kind: "alert", need };
    }
    case "comment":
    case "label":
      if (typeof payload?.repo !== "string" || !Number.isSafeInteger(payload.issue) || Number(payload.issue) < 1) return null;
      if (row.kind === "comment" && typeof payload.body === "string") {
        return { kind: row.kind, repo: payload.repo, issue: Number(payload.issue), body: payload.body };
      }
      if (row.kind === "label" && typeof payload.label === "string" && typeof payload.present === "boolean") {
        return { kind: row.kind, repo: payload.repo, issue: Number(payload.issue), label: payload.label, present: payload.present };
      }
      return null;
    default: {
      const target = run === undefined ? null : targetForRun(run);
      if (run === undefined || target === null) return null;
      if (row.kind === "cancel") return { kind: "cancel", request: target };
      if (!startsRun(row, run)) return { kind: "nudge", request: target };

      const card = db.getCard(conn, run.card_id)!;
      const project = db.getProject(conn, card.project_id)!;
      const { source_key, url: task_url } = card;
      const findings = Array.isArray(payload?.findings) ? payload.findings as number[] : [];
      const external_ref = run.external_ref ?? (typeof payload?.agent_ref === "string" ? payload.agent_ref : null);
      return {
        kind: row.kind === "launch" ? "launch" : "fix",
        request: {
          ...target, external_ref, card_id: card.id, kind: run.kind as AgentKind, repo: project.repo,
          source_key, task_url, default_branch: project.default_branch, base_sha: run.base_sha,
          model: run.model!, effort: run.effort!,
          findings: db.listCardRuns(conn, card.id).flatMap((r) => db.listFindings(conn, r.id))
            .filter((finding) => findings.includes(finding.id)),
        },
      };
    }
  }
}

function isStart(action: Action): action is StartAction {
  return action.kind === "launch" || action.kind === "fix";
}

function stillNeeded(run: db.RunRow | undefined, action: Action): boolean {
  if (isStart(action)) return run?.state === "reserved";
  if (action.kind === "nudge") return run?.state === "running" && run.cancel_requested_at === null;
  if (action.kind === "cancel") return run?.state === "running" && run.cancel_requested_at !== null;
  return true;
}

function deliveryKey(row: db.OutboxRow, action: Action): string {
  if (isStart(action)) return action.request.launch_key;
  return row.dedupe_key;
}

export class Outbox {
  #options: OutboxOptions;

  constructor(options: OutboxOptions) {
    this.#options = options;
  }

  #write<T>(write: () => db.Synchronous<T>): db.Synchronous<T> {
    return db.transaction(this.#options.db, () => {
      this.#options.assertOwner();
      return write();
    });
  }

  /** Run at process start, before the sole sender can take work. */
  recover(): void {
    const { db: conn, clock, apply } = this.#options;
    const at = clock.now();
    this.#write(() => {
      for (const row of db.listOutboxInState(conn, "sending")) {
        const run = row.run_id === null ? undefined : db.getRun(conn, row.run_id);
        if (run !== undefined && startsRun(row, run)) {
          if (db.settleClosedStart(conn, run, at)) continue;
          if (run.state === "reserved") {
            // No StartSending committed. The run proves no send was permitted.
            db.moveOutbox(conn, row.id, "sending", "pending", { attempts: 0, next_attempt_at: null });
            continue;
          }
          if (run.state === "starting") apply({ type: "StartUnclear", run_id: run.id }, at);
        }
        db.moveOutbox(conn, row.id, "sending", "unknown", { next_attempt_at: at, last_error: "interrupted" });
      }
    });
  }

  defer(row: db.OutboxRow): void {
    const { db: conn, clock, retryBaseMs, safetyIntervalMs } = this.#options;
    this.#write(() => {
      const current = db.getOutbox(conn, row.id);
      if (current === undefined || !["pending", "sending", "unknown"].includes(current.state)) return;
      const next = current.state === "sending" ? "unknown" : current.state;
      db.moveOutbox(conn, current.id, current.state, next, {
        next_attempt_at: clock.now() + Math.min(retryBaseMs, safetyIntervalMs), last_error: "processing_error",
      });
    });
  }

  async process(row: db.OutboxRow): Promise<void> {
    const { db: conn, clock, apply, checkpoint } = this.#options;
    if (row.state === "unknown") {
      await this.#reconcile(row);
      return;
    }
    checkpoint?.("before_claim", row);
    const claim = this.#write(() => {
      const at = clock.now();
      const current = db.getOutbox(conn, row.id);
      if (current?.state !== "pending" || (current.next_attempt_at ?? at) > at) return;
      const attempts = current.attempts + 1;
      if (!db.moveOutbox(conn, row.id, "pending", "sending", { attempts, next_attempt_at: null })) return;
      const run = row.run_id === null ? undefined : db.getRun(conn, row.run_id);
      const action = readAction(conn, row, run);
      if (action === null || attempts > this.#options.maxAttempts) {
        db.moveOutbox(conn, row.id, "sending", "failed", {
          attempts: current.attempts, last_error: action === null ? "unsupported_action" : "attempts_used",
        });
        return;
      }
      if (action.kind === "label" && db.hasNewerLabelIntent(conn, row.id, action.repo, action.issue, action.label)) {
        db.moveOutbox(conn, row.id, "sending", "cancelled", { attempts: current.attempts, last_error: "superseded" });
        return;
      }
      if (!stillNeeded(run, action) || (isStart(action) && !apply({ type: "StartSending", run_id: run!.id }, at))) {
        db.moveOutbox(conn, row.id, "sending", "cancelled", { attempts: current.attempts });
        return;
      }
      checkpoint?.("claim_written", row);
      return { action, attempts };
    });
    if (claim === undefined) return;

    checkpoint?.("claim_committed", row);
    const result = await this.#deliver(row, claim.action);
    checkpoint?.("delivery_returned", row);

    this.#write(() => {
      const at = clock.now();
      const id = row.run_id!;
      if (isStart(claim.action)) {
        if (result.state === "sent" && typeof result.value === "string" && result.value.trim() !== "") {
          apply({ type: "StartConfirmed", run_id: id, external_ref: result.value }, at);
        } else if (result.state === "refused") {
          if (db.getRun(conn, id)?.state === "unknown") {
            apply({ type: "LookupNotFound", run_id: id, refusal: result.error_class }, at);
          } else {
            apply({ type: "StartRefused", run_id: id, error_class: result.error_class }, at);
          }
        } else {
          apply({ type: "StartUnclear", run_id: id }, at);
        }
      }
      const unclear = result.state === "unclear" ||
        (isStart(claim.action) && result.state === "sent" && !(typeof result.value === "string" && result.value.trim()));
      if (unclear) {
        db.moveOutbox(conn, row.id, "sending", "unknown", { next_attempt_at: at, last_error: "delivery_unclear" });
      } else if (result.state === "refused") {
        this.#retry(row, "sending", at, claim.attempts, isStart(claim.action) || result.error_class === "permanent", result.error_class);
      } else {
        if (claim.action.kind === "cancel") apply({ type: "CancelConfirmed", run_id: id }, at);
        db.moveOutbox(conn, row.id, "sending", "sent", { sent_at: at, last_error: null });
      }
      checkpoint?.("settlement_written", row);
    });
    checkpoint?.("settlement_committed", row);
  }

  async #deliver(row: db.OutboxRow, action: Action): Promise<DeliveryResult> {
    const { call, runtime, notifier, taskSource } = this.#options;
    const marker = deliveryKey(row, action);
    try {
      switch (action.kind) {
        case "launch":
          return await call((signal) => runtime.start(action.request, marker, signal));
        case "fix":
        case "nudge": {
          const message: AgentSend = action.kind === "fix"
            ? { kind: "fix", request: action.request } : { kind: "report", request: action.request };
          return await call((signal) => runtime.send(message, marker, signal));
        }
        case "cancel":
          return await call((signal) => runtime.cancel(action.request, marker, signal));
        case "alert": {
          const { id: need_id, card_id, batch_id, kind, reason } = action.need;
          return await call((signal) => notifier.send({ need_id, card_id, batch_id, kind, reason }, marker, signal));
        }
        case "comment":
          await call((signal) => taskSource.postComment(action.repo, action.issue, action.body, marker, signal));
          return { state: "sent", value: undefined };
        case "label":
          await call((signal) => taskSource.setLabel(action.repo, action.issue, action.label, action.present, signal));
          return { state: "sent", value: undefined };
      }
    } catch {
      return { state: "unclear" };
    }
  }

  async #reconcile(row: db.OutboxRow): Promise<void> {
    const { db: conn, clock, call, apply, runtime } = this.#options;
    const action = this.#write(() => {
      const at = clock.now();
      const current = db.getOutbox(conn, row.id);
      if (current?.state !== "unknown" || (current.next_attempt_at ?? at) > at) return;
      const run = row.run_id === null ? undefined : db.getRun(conn, row.run_id);
      if (run !== undefined && startsRun(row, run) && db.settleClosedStart(conn, run, at)) return;
      const action = readAction(conn, current, run);
      if (action === null) {
        db.moveOutbox(conn, row.id, "unknown", "failed", { next_attempt_at: null, last_error: "unsupported_action" });
        return;
      }
      if (isStart(action) && run?.state === "starting") apply({ type: "StartUnclear", run_id: run.id }, at);
      return action;
    });
    if (action === undefined) return;

    const lookup = await this.#lookup(row, action);
    const found = lookup.state === "found" ? lookup.value : undefined;
    let report: unknown = null;
    let reportUnavailable = false;
    if (isStart(action) && found !== undefined) {
      const { external_ref } = found;
      try {
        report = await call((signal) => runtime.result({ ...action.request, external_ref }, signal));
      } catch {
        // An idle or ended agent may have a report. Give the report endpoint another chance before closing it.
        reportUnavailable = found.status !== "active";
      }
    }

    this.#write(() => {
      const at = clock.now();
      const current = db.getOutbox(conn, row.id);
      if (current?.state !== "unknown") return;
      const run = row.run_id === null ? undefined : db.getRun(conn, row.run_id);
      const start = isStart(action);
      if (start && run !== undefined && db.settleClosedStart(conn, run, at)) return;

      if (lookup.state === "found" && !reportUnavailable) {
        if (start && found !== undefined) {
          const { card_id, launch_key } = action.request;
          const { external_ref, status } = found;
          const reported = report !== null && apply({ type: "RunReported", card_id, launch_key, result: report, external_ref }, at);
          if (!reported) apply({ type: "LookupFound", run_id: run!.id, external_ref, status }, at);
        }
        if (action.kind === "cancel") apply({ type: "CancelConfirmed", run_id: run!.id }, at);
        db.moveOutbox(conn, row.id, "unknown", "sent", { sent_at: at, next_attempt_at: null, last_error: null });
        return;
      }

      if (start && run?.state === "running" && run.external_ref !== null && !reportUnavailable) {
        db.moveOutbox(conn, row.id, "unknown", "sent", { sent_at: at, next_attempt_at: null, last_error: null });
        return;
      }
      if (!start && !stillNeeded(run, action)) {
        db.moveOutbox(conn, row.id, "unknown", "cancelled", { next_attempt_at: null });
        return;
      }
      if (lookup.state === "unclear" || reportUnavailable || (start && run?.state === "running")) {
        this.#deferLookup(current, action, at);
        return;
      }
      if (start) apply({ type: "LookupNotFound", run_id: run!.id }, at);
      this.#retry(current, "unknown", at, current.attempts, start, "not_found");
    });
  }

  #deferLookup(row: db.OutboxRow, action: Action, at: number): void {
    const { db: conn, apply, maxLookupAttempts, safetyIntervalMs } = this.#options;
    if (isStart(action)) {
      db.moveOutbox(conn, row.id, "unknown", "unknown", { next_attempt_at: at + safetyIntervalMs });
      return;
    }
    const lookup_attempts = row.lookup_attempts + 1;
    const exhausted = lookup_attempts >= maxLookupAttempts;
    db.moveOutbox(conn, row.id, "unknown", exhausted ? "failed" : "unknown", {
      lookup_attempts, next_attempt_at: exhausted ? null : at + safetyIntervalMs, last_error: "lookup_unclear",
    });
    // The alert already points to an owner entry. A failed alert must never generate another alert about itself.
    if (exhausted && action.kind !== "alert" && row.card_id !== null) {
      apply({ type: "OutboxLookupExhausted", card_id: row.card_id, outbox_id: row.id, kind: action.kind }, at);
    }
  }

  async #lookup(row: db.OutboxRow, action: Action): Promise<Lookup<AgentObservation | void>> {
    const { call, runtime, notifier, taskSource } = this.#options;
    const marker = deliveryKey(row, action);
    try {
      if (action.kind === "alert") return await call((signal) => notifier.lookup(marker, signal));
      if (action.kind === "comment") {
        const found = await call((signal) => taskSource.findComment(action.repo, action.issue, marker, signal));
        return found === null ? { state: "not_found" } : { state: "found", value: undefined };
      }
      if (action.kind === "label") {
        const { issues } = await call((signal) => taskSource.readChanges(action.repo, null, { issues: [action.issue], pullRequests: [] }, signal));
        const labels = issues.find((issue) => issue.number === action.issue)?.labels;
        if (labels === undefined) return { state: "unclear" };
        const present = labels.some((label) => label.toLowerCase() === action.label.toLowerCase());
        return present === action.present ? { state: "found", value: undefined } : { state: "not_found" };
      }
      const kind: AgentAction = action.kind === "launch" ? "start" : action.kind === "cancel" ? "cancel" : "send";
      const lookup = await call((signal) => runtime.status(action.request, { kind, key: marker }, signal));
      if (isStart(action) && lookup.state === "found" && !lookup.value?.external_ref?.trim()) return { state: "unclear" };
      return lookup;
    } catch {
      return { state: "unclear" };
    }
  }

  #retry(
    row: db.OutboxRow, from: "sending" | "unknown", at: number, attempts: number, final: boolean, reason: string,
  ): void {
    const { db: conn, maxAttempts, retryBaseMs, safetyIntervalMs } = this.#options;
    const retry = !final && attempts < maxAttempts;
    const delay = Math.min(safetyIntervalMs, retryBaseMs * 2 ** Math.max(0, attempts - 1));
    db.moveOutbox(conn, row.id, from, retry ? "pending" : "failed", {
      next_attempt_at: retry ? at + delay : null, last_error: reason,
    });
  }
}
