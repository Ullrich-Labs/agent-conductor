import type { RunRow } from "../db/index.ts";
import type { ObservedStatus } from "../engine/index.ts";
import {
  RuntimeError, type AgentRuntime, type RuntimeHandle, type RuntimeObservation, type RuntimeRun, type RuntimeStart,
} from "../runtime/runtime.ts";
import type { PortCall } from "./call.ts";

export type RuntimeProvider = AgentRuntime | ((hostId: number) => AgentRuntime);

export function runtimeHandle(run: Pick<RunRow, "external_ref" | "launch_key">): RuntimeHandle | undefined {
  return run.external_ref ? { reference: run.external_ref, launchKey: run.launch_key } : undefined;
}

export function observedStatus(observation: RuntimeObservation): ObservedStatus {
  return observation.status === "running" || observation.status === "queued" ? "active" : observation.status;
}

function requireConfirmedObservation(observation: RuntimeObservation): RuntimeObservation {
  if (observation.status === "gone" && observation.goneConfirmed !== true) throw new RuntimeError("unclear");
  return observation;
}

/** Resolve the host and bound every invocation through the loop's port call. */
export class RunRuntime {
  readonly #provider: RuntimeProvider;
  readonly #call: PortCall;

  constructor(provider: RuntimeProvider, call: PortCall) {
    this.#provider = provider;
    this.#call = call;
  }

  #invoke<T>(hostId: number | null, invoke: (runtime: AgentRuntime, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (hostId === null) throw new RuntimeError("permanent");
    return this.#call((signal) => invoke(typeof this.#provider === "function" ? this.#provider(hostId) : this.#provider, signal));
  }

  async start(run: RunRow, request: RuntimeStart): Promise<string> {
    const handle = await this.#invoke(run.host_id, (runtime, signal) => runtime.start(request, signal));
    if (handle.launchKey !== run.launch_key || !handle.reference?.trim()) throw new RuntimeError("unclear");
    return handle.reference;
  }

  async lookup(run: RunRow): Promise<RuntimeRun | undefined> {
    const matches = await this.#invoke(run.host_id, (runtime, signal) => runtime.list(run.launch_key, signal));
    if (matches.length === 0) return;
    const [match] = matches;
    if (matches.length !== 1 || match?.handle.launchKey !== run.launch_key || !match.handle.reference?.trim()) {
      throw new RuntimeError("unclear");
    }
    requireConfirmedObservation(match.observation);
    return match;
  }

  async recoverPendingStart(run: RunRow, request: RuntimeStart): Promise<RuntimeRun | undefined> {
    const handle = await this.#invoke(run.host_id, (runtime, signal) =>
      runtime.recoverPendingStart?.(request, signal) ?? Promise.resolve(undefined));
    if (handle === undefined) return;
    if (handle.launchKey !== run.launch_key || !handle.reference?.trim()) throw new RuntimeError("unclear");
    // Recovery already observed the turn. Read its actual phase before the outbox confirms it.
    const observation = await this.#invoke(run.host_id, (runtime, signal) => runtime.status(handle, signal, "recovery"));
    return { handle, observation: requireConfirmedObservation(observation) };
  }

  async #target(run: RunRow): Promise<RuntimeHandle> {
    const handle = runtimeHandle(run) ?? (await this.lookup(run))?.handle;
    if (handle === undefined) throw new RuntimeError("unclear");
    return handle;
  }

  async send(run: RunRow, message: string, marker: string, reporting?: RuntimeStart["reporting"]): Promise<void> {
    const handle = await this.#target(run);
    await this.#invoke(run.host_id, (runtime, signal) => runtime.send(handle, message, marker, signal, reporting));
  }

  async wasSent(run: RunRow, marker: string): Promise<boolean> {
    const handle = await this.#target(run);
    return this.#invoke(run.host_id, (runtime, signal) => runtime.wasSent(handle, marker, signal));
  }

  async recoverPendingReminder(run: RunRow, message: string, marker: string, reporting?: RuntimeStart["reporting"]): Promise<boolean> {
    const handle = await this.#target(run);
    return this.#invoke(run.host_id, (runtime, signal) =>
      runtime.recoverPendingReminder?.(handle, message, marker, signal, reporting) ?? Promise.resolve(false));
  }

  async cancel(run: RunRow): Promise<void> {
    const handle = await this.#target(run).catch(() => {
      // Failure to find the target gives no evidence that the worker stopped. Retry the keyed lookup.
      throw new RuntimeError("unclear");
    });
    const confirmation = await this.#invoke(run.host_id, (runtime, signal) => runtime.cancel(handle, signal));
    if (confirmation?.workerProcess !== "stopped") {
      throw new RuntimeError("unclear");
    }
  }

  async status(run: RunRow, safetyIntervalMs: number): Promise<RuntimeRun | undefined> {
    const handle = runtimeHandle(run);
    if (handle === undefined) return this.lookup(run);
    const observation = await this.#invoke(run.host_id, (runtime, signal) => runtime.status(handle, signal, { safetyIntervalMs }));
    return { handle, observation: requireConfirmedObservation(observation) };
  }

  health(hostId: number) {
    return this.#invoke(hostId, (runtime, signal) => runtime.health(signal));
  }
}
