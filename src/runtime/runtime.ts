import type { AgentReport } from "./report-schema.ts";

export const DEFAULT_SAFETY_INTERVAL_MS = 5 * 60_000;
export type RuntimeStatusCheck = { readonly safetyIntervalMs: number } | "recovery";

export interface RuntimeHandle {
  /** One logical run, even when a later run reuses its thread. Safe to persist. */
  readonly reference: string;
  readonly launchKey: string;
}

export interface RuntimeRoutingSettings {
  readonly runtime: string;
  readonly model: string;
  readonly effort: string;
  readonly speed: string;
}

export interface ReportedRoutingSettings {
  readonly runtime: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly speed: string | null;
  /** A provider reported without a model name. */
  readonly provider?: string | null;
}

export interface RuntimeStartResult {
  readonly handle: RuntimeHandle;
  /** Observed settings for this dispatch, when execution and the exact profile are verified. */
  readonly effective?: RuntimeRoutingSettings;
}

export interface RuntimeStart {
  readonly launchKey: string;
  readonly project: string;
  readonly prompt: string;
  readonly model?: {
    readonly provider: string;
    readonly name: string;
    readonly options?: Readonly<Record<string, string | boolean>>;
  };
  /** Use a private, empty working directory and the scoped report relay. */
  readonly reportOnly?: true;
  readonly worktree?: { readonly base: string; readonly branch?: string };
  /** Start a new logical run in an existing thread, for example for a fix round. */
  readonly resume?: RuntimeHandle;
  /** Give these to the run's report tool through a private channel. */
  readonly reporting?: { readonly url: string; readonly token: string };
}

export type RuntimeStatus = "queued" | "running" | "idle" | "errored" | "gone";
export type RuntimeIdentityState = "unpaired" | "paired" | "mismatch";

export interface RuntimeObservation {
  /** Stable across reads of the same occurrence, distinct when a later occurrence returns to this status. */
  readonly id: string;
  readonly status: RuntimeStatus;
  /** Termination evidence required before the loop can release the run's slot. */
  readonly goneConfirmed?: boolean;
  readonly effective?: RuntimeRoutingSettings;
  /** Unverified settings for the addressed dispatch, potentially contradicting prior evidence. */
  readonly conflictingSettings?: ReportedRoutingSettings;
}

export interface RuntimeSettingsConflict {
  readonly handle: RuntimeHandle;
  readonly effective: ReportedRoutingSettings;
}

export interface RuntimeRun {
  readonly handle: RuntimeHandle;
  readonly observation: RuntimeObservation;
}

export interface RuntimeCancellation {
  readonly workerProcess: "stopped" | "unchecked";
  readonly backgroundProcesses: "unchecked";
}

export interface RuntimeHealth {
  readonly available: boolean;
  /** Whether this runtime is configured to obtain worker-stop evidence. */
  readonly cancelConfirmation?: "configured" | "unchecked";
  readonly warning?: "missing_threads" | "identity_changed";
  readonly identityState?: RuntimeIdentityState;
}

export type ReportReader = (launchKey: string) => AgentReport | undefined;

export interface AgentRuntime {
  /** The same launch key always identifies the same run, including after lost replies and cancellation. */
  start(request: RuntimeStart, signal?: AbortSignal): Promise<RuntimeHandle>;
  /** Same keyed start, with any execution evidence returned alongside the handle. */
  startObserved?(request: RuntimeStart, signal?: AbortSignal): Promise<RuntimeStartResult>;
  /** Resume a stored start that demonstrably has not been sent. Otherwise leave reconciliation to lookup. */
  recoverPendingStart?(request: RuntimeStart, signal?: AbortSignal): Promise<RuntimeHandle | undefined>;
  /** Retrying an outbox dedupe key delivers at most one message to this run. */
  send(handle: RuntimeHandle, message: string, dedupeKey: string, signal?: AbortSignal, reporting?: RuntimeStart["reporting"]): Promise<void>;
  /** Resume only a reminder that has a durable, unclaimed reservation for this request. */
  recoverPendingReminder?(handle: RuntimeHandle, message: string, dedupeKey: string, signal?: AbortSignal,
    reporting?: RuntimeStart["reporting"]): Promise<boolean>;
  /** False means the runtime can rule out acceptance, including a still-pending send. */
  wasSent(handle: RuntimeHandle, dedupeKey: string, signal?: AbortSignal): Promise<boolean>;
  status(handle: RuntimeHandle, signal?: AbortSignal, check?: RuntimeStatusCheck): Promise<RuntimeObservation>;
  /** The explicit agent report, if accepted by the app. */
  result(handle: RuntimeHandle): Promise<AgentReport | undefined>;
  /** Idempotent stop of this logical run. Only `workerProcess: "stopped"` confirms worker termination. */
  cancel(handle: RuntimeHandle, signal?: AbortSignal): Promise<RuntimeCancellation>;
  /** An empty result is definitive. An unresolved or failed lookup throws. Includes retained ended runs. */
  list(launchKey: string, signal?: AbortSignal): Promise<readonly RuntimeRun[]>;
  health(signal?: AbortSignal): Promise<RuntimeHealth>;
}

const FAILURE_MESSAGES = {
  refused: "The runtime refused the request before taking effect.",
  unclear: "The runtime could not confirm the outcome.",
  permanent: "The runtime cannot perform the request with its current configuration or target.",
} as const;

export type RuntimeFailure = keyof typeof FAILURE_MESSAGES;
type RuntimeFailureReason = "resume-unavailable" | "codex-session-provisioner-required";

export class RuntimeError extends Error {
  readonly kind: RuntimeFailure;
  readonly reason?: RuntimeFailureReason;
  readonly retainedStartRefusal?: boolean;
  readonly settingsConflict?: RuntimeSettingsConflict;

  constructor(kind: RuntimeFailure, options?: { reason?: RuntimeFailureReason; retainedStartRefusal?: boolean; settingsConflict?: RuntimeSettingsConflict }) {
    super(options?.reason === "codex-session-provisioner-required"
      ? "new Codex sessions need a native session provisioner; not supported yet"
      : FAILURE_MESSAGES[kind]);
    this.name = "RuntimeError";
    this.kind = kind;
    if (options?.reason) this.reason = options.reason;
    if (options?.retainedStartRefusal) this.retainedStartRefusal = true;
    if (options?.settingsConflict) this.settingsConflict = options.settingsConflict;
  }
}
