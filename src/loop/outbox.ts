import * as db from "../db/index.ts";
import type { PortCall } from "./call.ts";
import type { Fact } from "../engine/index.ts";
import { reportInstructions } from "../runtime/report-instructions.ts";
import { isReportRole } from "../runtime/report-schema.ts";
import { GitHubRateLimitError, GitHubRequestError } from "../task-source/github.ts";
import { RuntimeError, type RuntimeRun, type RuntimeStart } from "../runtime/runtime.ts";
import { observedStatus, runtimeHandle, type RunRuntime } from "./runtime.ts";
import type {
  Clock, Delivery, Lookup, Notifier, TaskSource,
} from "./ports.ts";

export type Checkpoint =
  | "before_claim" | "claim_written" | "claim_committed" | "delivery_returned" | "settlement_written" | "settlement_committed";

export interface OutboxOptions {
  db: db.Db;
  clock: Clock;
  call: PortCall;
  assertOwner(): void;
  runtime: RunRuntime;
  notifier?: Notifier;
  taskSource?: TaskSource;
  reporting?: { url: string; credential(runId: number): string };
  consumeReport(run: db.RunRow, at: number, externalRef?: string): boolean;
  apply(fact: Fact, at: number): boolean;
  retryBaseMs: number;
  maxAttempts: number;
  maxLookupAttempts: number;
  safetyIntervalMs: number;
  checkpoint?: (step: Checkpoint, row: db.OutboxRow) => void;
}

type StartAction = { kind: "start"; run: db.RunRow; request: RuntimeStart };
type Action = StartAction
  | { kind: "nudge"; run: db.RunRow }
  | { kind: "cancel"; run: db.RunRow }
  | { kind: "alert"; need: db.NeedsOwnerRow }
  | { kind: "comment"; repo: string; issue: number; body: string }
  | { kind: "label"; repo: string; issue: number; label: string; present: boolean };

export type TaskStatus =
  | { kind: "comment"; body: string }
  | { kind: "label"; label: string; present: boolean };

type DeliveryResult = Delivery<string | void>;
type Refusal = Extract<DeliveryResult, { state: "refused" }>["error_class"];
type LookupResult = Lookup<RuntimeRun | void> | { state: "not_found"; refusal: Refusal };

function runtimeRefusal(error: RuntimeError): Refusal {
  if (error.kind === "refused") return "transient";
  return error.reason === "resume-unavailable" ? "resume_unavailable" : "permanent";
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
    case "settings_test":
    case "merge":
      return null; // Each has its own sender.
    case "alert": {
      const id = payload?.needs_owner_id ?? payload?.need;
      const need = typeof id === "number" ? db.getNeedsOwner(conn, id) : undefined;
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
      if (run === undefined || run.host_id === null || run.runtime === null) return null;
      if (row.kind === "cancel") return { kind: "cancel", run };
      if (!startsRun(row, run)) return { kind: "nudge", run };
      if (!isReportRole(run.kind)) return null;

      const card = db.getCard(conn, run.card_id)!;
      const project = db.getProject(conn, card.project_id)!;
      const parent = run.parent_run_id === null ? undefined : db.getRun(conn, run.parent_run_id);
      const resume = row.kind === "send" && parent !== undefined && parent.external_ref === payload?.agent_ref
        ? runtimeHandle(parent) : undefined;
      const findingIds = new Set(Array.isArray(payload?.findings) ? payload.findings : []);
      const findings = db.listCardRuns(conn, card.id).flatMap((r) => db.listFindings(conn, r.id))
        .filter((finding) => findingIds.has(finding.id))
        .map(({ id, severity, title, location }) => ({ id, severity, title, location }));
      const { launch_key } = run;
      const pr = run.review_pr_number ?? card.pr_number;
      const instructions = [
        `Perform ${run.kind} for issue ${card.source_key} in ${project.repo}.`,
        `Issue: ${card.url}`,
        ...(pr === null ? [] : [`Pull request: #${pr}`]),
        ...(run.base_sha === null ? [] : [`Base commit: ${run.base_sha}`]),
        ...(findings.length === 0 ? [] : [`Review findings: ${JSON.stringify(findings)}`]),
        ...(run.kind === "fix" ? [
          "Use the head branch and remote repository of the card's pull request. Push your fix commit to that branch before reporting, and report the full pushed head.",
        ] : run.kind === "work" ? [
          "Push your commit to your work branch and use that branch for the pull request. Report the pull request number and the full pushed head.",
        ] : []),
        reportInstructions({ run_id: run.id, card_id: card.id, launch_key, role: run.kind }),
      ];
      const [provider, name] = run.model?.split("/", 2) ?? [];
      return {
        kind: "start", run,
        request: {
          launchKey: run.launch_key, project: project.repo, prompt: instructions.join("\n\n"), resume,
          worktree: resume === undefined ? { base: run.base_sha ?? project.default_branch } : undefined,
          model: provider && name ? { provider, name, options: run.effort && run.effort !== "default"
            ? { reasoningEffort: run.effort } : undefined } : undefined,
        },
      };
    }
  }
}

function isStart(action: Action): action is StartAction {
  return action.kind === "start";
}

function stillNeeded(run: db.RunRow | undefined, action: Action): boolean {
  if (isStart(action)) return run?.state === "reserved";
  if (action.kind === "nudge") return run?.state === "running" && run.cancel_requested_at === null;
  if (action.kind === "cancel") return run?.state === "running" && run.cancel_requested_at !== null;
  return true;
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
  recover(lane?: db.OutboxLane): void {
    const { db: conn, clock, apply } = this.#options;
    const at = clock.now();
    this.#write(() => {
      for (const row of db.interruptedEngineActions(conn, lane)) {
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

  reviewFailedReminders(at: number): void {
    const { db: conn, apply } = this.#options;
    const failed = db.all<{ id: number; run_id: number; last_error: string | null }>(conn, `SELECT o.id, o.run_id, o.last_error
      FROM outbox o JOIN run r ON r.id = o.run_id
      WHERE o.kind = 'send' AND o.dedupe_key LIKE 'nudge:%' AND o.state = 'failed'
        AND r.state = 'running' AND r.cancel_requested_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM event e WHERE e.run_id = r.id AND e.kind = 'ReminderRefused')
      ORDER BY o.id`);
    const reviewed = new Set<number>();
    for (const row of failed) {
      if (reviewed.has(row.run_id)) continue;
      reviewed.add(row.run_id);
      const reason = row.last_error === "transient" ? "attempts_exhausted"
        : row.last_error === "lookup_unclear" ? "delivery_unclear" : "refused";
      apply({ type: "ReminderRefused", run_id: row.run_id, outbox_id: row.id, reason }, at);
    }
  }

  reviewFailedLabels(at: number): void {
    const { db: conn, apply } = this.#options;
    for (const row of db.labelsAwaitingOwner(conn)) {
      const action = readAction(conn, row, undefined);
      if (action?.kind !== "label" || row.card_id === null) continue;
      apply({ type: "OutboxLookupExhausted", card_id: row.card_id, outbox_id: row.id, kind: "label",
        label: { repo: action.repo, issue: action.issue, name: action.label, present: action.present } }, at);
    }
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
        if (action?.kind === "cancel" && stillNeeded(run, action)) this.#escalate(row, "cancel", at);
        return;
      }
      if (action.kind === "label" && db.hasNewerLabelIntent(conn, row.id, action.repo, action.issue, action.label)) {
        db.moveOutbox(conn, row.id, "sending", "cancelled", { attempts: current.attempts, last_error: "superseded" });
        return;
      }
      if (!stillNeeded(run, action) || (isStart(action) && (!apply({ type: "StartSending", run_id: action.run.id }, at) ||
          db.getRun(conn, action.run.id)?.state !== "starting"))) {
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
        this.#retry(row, "sending", at, claim.attempts, isStart(claim.action) || result.error_class !== "transient", result.error_class);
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
    const marker = row.dedupe_key;
    try {
      switch (action.kind) {
        case "start": {
          return { state: "sent", value: await runtime.start(action.run, this.#startRequest(action)) };
        }
        case "nudge": {
          await runtime.send(action.run, "Send the terminal report for this run to the app.", marker, this.#reportingFor(action.run.id));
          break;
        }
        case "cancel":
          await runtime.cancel(action.run);
          break;
        case "alert": {
          if (notifier === undefined) return { state: "refused", error_class: "permanent" };
          const { id: need_id, card_id, batch_id, kind, reason } = action.need;
          return await call((signal) => notifier.send({ need_id, card_id, batch_id, kind, reason }, marker, signal));
        }
        case "comment":
          if (taskSource === undefined) return { state: "refused", error_class: "permanent" };
          await call((signal) => taskSource.postComment(action.repo, action.issue, action.body, marker, signal));
          break;
        case "label":
          if (taskSource === undefined) return { state: "refused", error_class: "permanent" };
          await call((signal) => taskSource.setLabel(action.repo, action.issue, action.label, action.present, signal));
          break;
      }
      return { state: "sent", value: undefined };
    } catch (error) {
      if (error instanceof RuntimeError && error.kind !== "unclear") {
        return { state: "refused", error_class: runtimeRefusal(error) };
      }
      if ((action.kind === "comment" || action.kind === "label") && error instanceof GitHubRequestError) {
        if (error instanceof GitHubRateLimitError || error.status === 429) return { state: "refused", error_class: "transient" };
        if ([400, 401, 403, 404, 422].includes(error.status)) return { state: "refused", error_class: "permanent" };
      }
      return { state: "unclear" };
    }
  }

  async #reconcile(row: db.OutboxRow): Promise<void> {
    const { db: conn, clock, apply, consumeReport } = this.#options;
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
      if (action.kind === "cancel") {
        if (stillNeeded(run, action)) {
          // Runtime status can describe a terminal thread while its worker is still alive.
          // Repeating cancel for this logical run is safe and asks for fresh stop confirmation.
          this.#retry(current, "unknown", at, current.attempts, false, "cancel_unconfirmed");
        } else {
          db.moveOutbox(conn, row.id, "unknown", "cancelled", { next_attempt_at: null });
        }
        return;
      }
      if (isStart(action) && run?.state === "starting") apply({ type: "StartUnclear", run_id: run.id }, at);
      return action;
    });
    if (action === undefined) return;

    const lookup = await this.#lookup(row, action);
    const found = lookup.state === "found" ? lookup.value ?? undefined : undefined;
    this.#write(() => {
      const at = clock.now();
      let run = row.run_id === null ? undefined : db.getRun(conn, row.run_id);
      if (run !== undefined && run.report_id !== null && run.report_applied_at === null) {
        if (!consumeReport(run, at, found?.handle.reference)) {
          db.moveOutbox(conn, row.id, "unknown", "unknown", { next_attempt_at: at + this.#options.retryBaseMs });
          return;
        }
        run = db.getRun(conn, run.id);
      }
      const current = db.getOutbox(conn, row.id);
      const start = isStart(action);
      if (current?.state !== "unknown") {
        // A report can settle delivery while the keyed lookup is still returning the handle.
        if (start && current?.state === "sent" && found !== undefined && run?.state === "running" && run.external_ref === null) {
          apply({ type: "LookupFound", run_id: run.id, external_ref: found.handle.reference,
            status: observedStatus(found.observation) }, at);
        }
        return;
      }
      if (start && run !== undefined && db.settleClosedStart(conn, run, at)) return;

      if (lookup.state === "found") {
        if (start && found !== undefined) {
          apply({ type: "LookupFound", run_id: run!.id, external_ref: found.handle.reference,
            status: observedStatus(found.observation) }, at);
        }
        db.moveOutbox(conn, row.id, "unknown", "sent", { sent_at: at, next_attempt_at: null, last_error: null });
        return;
      }

      if (start && run?.state === "running" && run.external_ref !== null) {
        db.moveOutbox(conn, row.id, "unknown", "sent", { sent_at: at, next_attempt_at: null, last_error: null });
        return;
      }
      if (!start && !stillNeeded(run, action)) {
        db.moveOutbox(conn, row.id, "unknown", "cancelled", { next_attempt_at: null });
        return;
      }
      if (lookup.state === "unclear" || (start && run?.state === "running")) {
        this.#deferLookup(current, action, at);
        return;
      }
      const refusal = "refusal" in lookup ? lookup.refusal : undefined;
      if (start) apply({ type: "LookupNotFound", run_id: run!.id, refusal }, at);
      this.#retry(current, "unknown", at, current.attempts, start, refusal ?? "not_found");
    });
  }

  #deferLookup(row: db.OutboxRow, action: Action, at: number): void {
    const { db: conn, maxLookupAttempts, safetyIntervalMs } = this.#options;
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
    if (exhausted && action.kind === "nudge" && row.run_id !== null) {
      this.#options.apply({ type: "ReminderRefused", run_id: row.run_id, outbox_id: row.id, reason: "delivery_unclear" }, at);
    }
    if (exhausted && action.kind === "comment") this.#escalate(row, "comment", at);
  }

  #escalate(row: db.OutboxRow, kind: "comment" | "cancel", at: number): void {
    if (row.card_id !== null) {
      this.#options.apply({ type: "OutboxLookupExhausted", card_id: row.card_id, outbox_id: row.id, kind }, at);
    }
  }

  #startRequest(action: StartAction): RuntimeStart {
    const reporting = this.#reportingFor(action.run.id);
    return reporting === undefined ? action.request : { ...action.request, reporting };
  }

  #reportingFor(runId: number): RuntimeStart["reporting"] {
    const { reporting } = this.#options;
    if (reporting === undefined) return;
    const bearer = reporting.credential(runId);
    return { url: reporting.url, token: bearer };
  }

  async #lookup(row: db.OutboxRow, action: Exclude<Action, { kind: "cancel" }>): Promise<LookupResult> {
    const { call, runtime, notifier, taskSource } = this.#options;
    const marker = row.dedupe_key;
    try {
      if (action.kind === "alert") return notifier === undefined ? { state: "unclear" } : await call((signal) => notifier.lookup(marker, signal));
      if (action.kind === "comment") {
        if (taskSource === undefined) return { state: "unclear" };
        const found = await call((signal) => taskSource.findComment(action.repo, action.issue, marker, signal));
        return found === null ? { state: "unclear" } : { state: "found", value: undefined };
      }
      // An issue snapshot cannot prove an older label write completed, even when the label already matches.
      if (action.kind === "label") return { state: "unclear" };
      if (action.kind === "start") {
        const found = await runtime.lookup(action.run).catch(async (error) => {
          if (!(error instanceof RuntimeError) || error.kind !== "unclear") throw error;
          const recovered = await runtime.recoverPendingStart(action.run, this.#startRequest(action));
          if (recovered === undefined) throw error;
          return recovered;
        });
        return found === undefined ? { state: "not_found" } : { state: "found", value: found };
      }
      return await runtime.wasSent(action.run, marker) ? { state: "found", value: undefined } : { state: "not_found" };
    } catch (error) {
      if (isStart(action) && error instanceof RuntimeError && error.retainedStartRefusal) {
        return { state: "not_found", refusal: runtimeRefusal(error) };
      }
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
    if (!retry && row.kind === "cancel") this.#escalate(row, "cancel", at);
    if (!retry && row.kind === "send" && row.dedupe_key.startsWith("nudge:") && row.run_id !== null) {
      this.#options.apply({ type: "ReminderRefused", run_id: row.run_id, outbox_id: row.id,
        reason: final ? "refused" : "attempts_exhausted" }, at);
    }
  }
}
