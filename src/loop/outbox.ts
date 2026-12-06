import * as db from "../db/index.ts";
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
  runtime: AgentRuntime;
  notifier: Notifier;
  taskSource: TaskSource;
  apply(fact: Fact, at: number): boolean;
  retryBaseMs: number;
  maxAttempts: number;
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

  /** Run at process start, before the sole sender can take work. */
  recover(): void {
    const { db: conn, clock, apply } = this.#options;
    const at = clock.now();
    db.transaction(conn, () => {
      for (const row of db.listOutboxInState(conn, "sending")) {
        const run = row.run_id === null ? undefined : db.getRun(conn, row.run_id);
        if (run !== undefined && startsRun(row, run)) {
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

  async process(row: db.OutboxRow): Promise<void> {
    const { db: conn, clock, apply, checkpoint } = this.#options;
    if (row.state === "unknown") {
      await this.#reconcile(row);
      return;
    }
    checkpoint?.("before_claim", row);
    const claim = db.transaction(conn, () => {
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

    db.transaction(conn, () => {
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
    const { runtime, notifier, taskSource } = this.#options;
    const marker = deliveryKey(row, action);
    try {
      switch (action.kind) {
        case "launch":
          return await runtime.start(action.request, marker);
        case "fix":
        case "nudge": {
          const message: AgentSend = action.kind === "fix"
            ? { kind: "fix", request: action.request } : { kind: "report", request: action.request };
          return await runtime.send(message, marker);
        }
        case "cancel":
          return await runtime.cancel(action.request, marker);
        case "alert": {
          const { id: need_id, card_id, batch_id, kind, reason } = action.need;
          return await notifier.send({ need_id, card_id, batch_id, kind, reason }, marker);
        }
        case "comment":
          await taskSource.postComment(action.repo, action.issue, action.body, marker);
          return { state: "sent", value: undefined };
        case "label":
          await taskSource.setLabel(action.repo, action.issue, action.label, action.present);
          return { state: "sent", value: undefined };
      }
    } catch {
      return { state: "unclear" };
    }
  }

  async #reconcile(row: db.OutboxRow): Promise<void> {
    const { db: conn, clock, apply, runtime, safetyIntervalMs } = this.#options;
    const run = row.run_id === null ? undefined : db.getRun(conn, row.run_id);
    const action = readAction(conn, row, run);
    if (action === null) {
      db.moveOutbox(conn, row.id, "unknown", "failed", { next_attempt_at: null, last_error: "unsupported_action" });
      return;
    }

    const lookup = await this.#lookup(row, action);
    let report: unknown = null;
    if (isStart(action) && lookup.state === "found" && lookup.value !== undefined) {
      try {
        report = await runtime.result({ ...action.request, external_ref: lookup.value.external_ref });
      } catch {
        // The lookup can settle delivery even when the report endpoint is temporarily unavailable.
        if (lookup.value.status === "idle" || lookup.value.status === "errored" || lookup.value.status === "gone") {
          db.moveOutbox(conn, row.id, "unknown", "unknown", { next_attempt_at: clock.now() + safetyIntervalMs });
          return;
        }
      }
    }

    db.transaction(conn, () => {
      const at = clock.now();
      const current = run === undefined ? undefined : db.getRun(conn, run.id);
      if (isStart(action) && current !== undefined &&
          (current.state === "running" || current.result !== null || current.external_ref !== null)) {
        db.moveOutbox(conn, row.id, "unknown", "sent", { sent_at: at, next_attempt_at: null, last_error: null });
        return;
      }
      if (lookup.state === "unclear") {
        db.moveOutbox(conn, row.id, "unknown", "unknown", { next_attempt_at: at + safetyIntervalMs });
        return;
      }
      if (lookup.state === "found") {
        if (isStart(action) && lookup.value !== undefined) {
          const { card_id, launch_key } = action.request;
          if (report !== null) apply({
            type: "RunReported", card_id, launch_key, result: report,
          }, at);
          apply({ type: "LookupFound", run_id: run!.id, external_ref: lookup.value.external_ref, status: lookup.value.status }, at);
        }
        if (action.kind === "cancel") apply({ type: "CancelConfirmed", run_id: run!.id }, at);
        db.moveOutbox(conn, row.id, "unknown", "sent", { sent_at: at, next_attempt_at: null, last_error: null });
        return;
      }
      if (isStart(action)) {
        apply({ type: "LookupNotFound", run_id: run!.id }, at);
      } else if (!stillNeeded(current, action)) {
        db.moveOutbox(conn, row.id, "unknown", "cancelled", { next_attempt_at: null });
        return;
      }
      this.#retry(row, "unknown", at, row.attempts, isStart(action), "not_found");
    });
  }

  async #lookup(row: db.OutboxRow, action: Action): Promise<Lookup<AgentObservation | void>> {
    const { runtime, notifier, taskSource } = this.#options;
    const marker = deliveryKey(row, action);
    try {
      if (action.kind === "alert") return await notifier.lookup(marker);
      if (action.kind === "comment") {
        const found = await taskSource.findComment(action.repo, action.issue, marker);
        return found === null ? { state: "not_found" } : { state: "found", value: undefined };
      }
      if (action.kind === "label") {
        const { issues } = await taskSource.readChanges(action.repo, null, { issues: [action.issue], pullRequests: [] });
        const labels = issues.find((issue) => issue.number === action.issue)?.labels;
        if (labels === undefined) return { state: "unclear" };
        return labels.includes(action.label) === action.present ? { state: "found", value: undefined } : { state: "not_found" };
      }
      const kind: AgentAction = action.kind === "launch" ? "start" : action.kind === "cancel" ? "cancel" : "send";
      return await runtime.status(action.request, { kind, key: marker });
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
