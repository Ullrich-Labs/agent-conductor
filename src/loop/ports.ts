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
