import type { HostState } from "../db/index.ts";
import type { AgentKind, ObservedStatus } from "../engine/index.ts";

export type { TaskSource } from "../task-source/source.ts";

export interface Clock {
  now(): number;
  /** Wake asynchronously at UTC milliseconds or after maxWaitMs, whichever comes first. Return a cancellation function. */
  at(time: number, wake: () => void, maxWaitMs?: number): () => void;
}

export interface AgentTarget {
  host_id: number;
  runtime: string;
  launch_key: string;
  external_ref: string | null;
}

export interface AgentStart extends AgentTarget {
  card_id: number;
  kind: AgentKind;
  repo: string;
  source_key: string;
  task_url: string;
  default_branch: string;
  base_sha: string | null;
  model: string;
  effort: string;
  findings: readonly { id: number; severity: string; title: string; location: string | null }[];
}

export type Delivery<T = void> =
  | { state: "sent"; value: T }
  | { state: "refused"; error_class: "transient" | "permanent" }
  | { state: "unclear" };

export type Lookup<T = void> =
  | { state: "found"; value: T }
  | { state: "not_found" }
  | { state: "unclear" };

export interface AgentObservation {
  external_ref: string;
  status: ObservedStatus;
  /** Stable across replays of one observation. */
  observation_id: string;
}

export type AgentStatus = Lookup<AgentObservation>;

export type AgentSend =
  | { kind: "fix"; request: AgentStart }
  | { kind: "report"; request: AgentTarget };

export type AgentAction = "start" | "send" | "cancel";

/**
 * A delivery key identifies the same outside action across retries. A fix message begins a new run, so it uses
 * that run's launch key as its delivery key. For status with an action, check that exact delivery (e.g. a fix
 * message, not just existence of the worker's thread). "not_found" requires authoritative absence, including
 * absence of an in-flight request that can still land. Return "unclear" while absence cannot be established.
 * Honor abort where possible. An aborted or thrown delivery is unclear until reconciled.
 */
export interface AgentRuntime {
  start(request: AgentStart, key: string, signal?: AbortSignal): Promise<Delivery<string>>;
  /** A sent fix returns the agent reference. A report reminder can return void. */
  send(message: AgentSend, key: string, signal?: AbortSignal): Promise<Delivery<string | void>>;
  cancel(target: AgentTarget, key: string, signal?: AbortSignal): Promise<Delivery>;
  status(target: AgentTarget, action?: { kind: AgentAction; key: string }, signal?: AbortSignal): Promise<AgentStatus>;
  /** Return a report for this launch key, or null if no report is available. */
  result(target: AgentTarget, signal?: AbortSignal): Promise<unknown>;
  list(hostId: number, signal?: AbortSignal): Promise<readonly (AgentObservation & { launch_key: string })[]>;
  health(hostId: number, signal?: AbortSignal): Promise<HostState>;
}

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
