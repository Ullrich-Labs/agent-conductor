export type { AgentRuntime, RuntimeHandle, RuntimeObservation, RuntimeRun, RuntimeStart } from "../runtime/runtime.ts";
export type { TaskSource } from "../task-source/source.ts";

export interface Clock {
  now(): number;
  /** Wake asynchronously at UTC milliseconds or after maxWaitMs, whichever comes first. Return a cancellation function. */
  at(time: number, wake: () => void, maxWaitMs?: number): () => void;
}

export type Delivery<T = void> =
  | { state: "sent"; value: T }
  | { state: "refused"; error_class: "transient" | "permanent" | "resume_unavailable" }
  | { state: "unclear" };

export type Lookup<T = void> =
  | { state: "found"; value: T }
  | { state: "not_found" }
  | { state: "unclear" };

export interface Alert {
  need_id: number;
  card_id: number | null;
  batch_id: number | null;
  kind: string;
  title: string;
  card_name: string | null;
  path: string;
}

export interface Notifier {
  enabledSince?(): number | null;
  destination?: string;
  minPublishIntervalMs?: number;
  send(alert: Alert, key: string, signal?: AbortSignal): Promise<AlertDelivery>;
  /** Look up this exact alert. Absence must mean the previous request cannot still deliver it. */
  lookup(key: string, signal?: AbortSignal, attempt?: AlertAttempt): Promise<AlertLookup>;
}

export type AlertAttempt = { at: number; destination: string | null };
export type AlertPreSendRefusal = { state: "refused"; error_class: "transient"; beforeSend: true };
export type AlertLookupDeferred = { state: "deferred"; reason: "alert_cache_settling"; until: number };
export type AlertRateLimit = { state: "rate_limited"; retryAt: number };
export type AlertLookupUnavailable = { state: "unavailable" };
export type AlertDelivery = Delivery | AlertPreSendRefusal | AlertRateLimit |
  { state: "refused"; error_class: "permanent"; detail: "alert_token_unreadable" };
export type AlertLookup = Lookup | AlertRateLimit | AlertLookupDeferred | AlertLookupUnavailable;

import type { GateAttempt, GateResult, MergeCandidate, MergeResult, PullHeadObservation, PullRequestState } from "../engine/gate.ts";

/** Report the PR head as soon as it is read, before waiting on any further GitHub evidence. */
export type ObservePullHead = (head: PullHeadObservation) => void;

export interface GitHubAdmission {
  /** Repository configured to prepare queue entries only at the train front. */
  readonly queueRepository?: string;
  inspect(repo: string, prNumber: number, signal: AbortSignal, observeHead?: ObservePullHead): Promise<PullRequestState>;
  /** Publish the reviewed head's recorded pass and prepare or recover its queue entry. */
  prepareQueue?(repo: string, head: GateAttempt, signal: AbortSignal, stillEligible: () => boolean,
    observeHead?: ObservePullHead): Promise<MergeCandidate | null>;
  /**
   * Admit only this exact candidate, atomically checking the PR, expected head SHA, target and base.
   * Acceptance and confirmation must come from GitHub. A head-only REST merge cannot implement this.
   * A changed result can carry the target observed at rejection. Without it, approval expires.
   * Call stillEligible synchronously immediately before every physical send, after any asynchronous preparation.
   * Return absent for a definitive refusal that cannot still land.
   */
  merge(repo: string, candidate: MergeCandidate, key: string, signal: AbortSignal, stillEligible: () => boolean,
    observeHead?: ObservePullHead): Promise<MergeResult>;
  /**
   * Reconcile the recorded request and its candidate. "absent" requires proof that the request
   * cannot still land. An open PR or unreadable GitHub response leaves delivery unknown.
   */
  lookup(repo: string, candidate: MergeCandidate, key: string, signal: AbortSignal,
    observeHead?: ObservePullHead): Promise<MergeResult>;
}

export interface GateRunner {
  /** Settle after stopping the command and releasing the attempt resources, including on abort. */
  run(repo: string, attempt: GateAttempt, signal: AbortSignal): Promise<GateResult>;
}

export interface CorePipelinePorts {
  github: GitHubAdmission;
  runner: GateRunner;
  gateTimeoutMs?: number;
  waitTimeoutMs?: number;
}
