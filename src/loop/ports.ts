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
  reason: string;
}

export interface Notifier {
  send(alert: Alert, key: string, signal?: AbortSignal): Promise<Delivery>;
  /** Look up this exact alert. Absence must mean the previous request cannot still deliver it. */
  lookup(key: string, signal?: AbortSignal): Promise<Lookup>;
}

import type { GateAttempt, GateResult, MergeCandidate, MergeResult, PullRequestState } from "../engine/gate.ts";

export interface GitHubAdmission {
  inspect(repo: string, prNumber: number, signal: AbortSignal): Promise<PullRequestState>;
  /**
   * Admit only this exact candidate, atomically checking the PR, expected head SHA, target and base.
   * Acceptance and confirmation must come from GitHub. A head-only REST merge cannot implement this.
   * A changed result can carry the target observed at rejection. Without it, approval expires.
   */
  merge(repo: string, candidate: MergeCandidate, key: string, signal: AbortSignal): Promise<MergeResult>;
  /**
   * Reconcile the recorded request and its candidate. "absent" requires proof that the request
   * cannot still land. An open PR or unreadable GitHub response leaves delivery unknown.
   */
  lookup(repo: string, candidate: MergeCandidate, key: string, signal: AbortSignal): Promise<MergeResult>;
}

export interface GateRunner {
  run(repo: string, attempt: GateAttempt, signal: AbortSignal): Promise<GateResult>;
}

export interface CorePipelinePorts {
  github: GitHubAdmission;
  runner: GateRunner;
  gateTimeoutMs?: number;
  waitTimeoutMs?: number;
}
