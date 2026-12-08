import type { RunRow } from "../db/index.ts";
import type { ObservedStatus, RunSettingsFact } from "../engine/index.ts";
import {
  RuntimeError, type AgentRuntime, type RuntimeHandle, type RuntimeObservation, type RuntimeRun, type RuntimeStart, type RuntimeStartResult,
} from "../runtime/runtime.ts";
import type { PortCall } from "./call.ts";

export type RuntimeProvider = AgentRuntime | ((hostId: number) => AgentRuntime);

export function runtimeModel(model: string | null, effort: string | null): RuntimeStart["model"] {
  const [provider, name] = model?.split("/", 2) ?? [];
  if (provider && name) return { provider, name, options: effort && effort !== "default" ? { reasoningEffort: effort } : undefined };
}

export function runtimeHandle(run: Pick<RunRow, "external_ref" | "launch_key">): RuntimeHandle | undefined {
  return run.external_ref ? { reference: run.external_ref, launchKey: run.launch_key } : undefined;
}

export function observedStatus(observation: RuntimeObservation): ObservedStatus {
  return observation.status === "running" || observation.status === "queued" ? "active" : observation.status;
}

export function observedSettingsFact(runId: number, reference: string, observation: RuntimeObservation): RunSettingsFact | undefined {
  const target = { run_id: runId, external_ref: reference };
  if (observation.conflictingSettings) return { ...target, type: "RunSettingsConflicted", effective: observation.conflictingSettings };
  if (observation.effective) return { ...target, type: "RunSettingsObserved", effective: observation.effective };
}

export function runtimeConflictFact(run: RunRow, error: unknown): RunSettingsFact | undefined {
  const conflict = error instanceof RuntimeError ? error.settingsConflict : undefined;
  if (conflict?.handle.launchKey === run.launch_key) {
    return { type: "RunSettingsConflicted", run_id: run.id, external_ref: conflict.handle.reference, effective: conflict.effective };
  }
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

  async start(run: RunRow, request: RuntimeStart): Promise<RuntimeStartResult> {
    const started = await this.#invoke(run.host_id, async (runtime, signal) =>
      runtime.startObserved ? runtime.startObserved(request, signal) : { handle: await runtime.start(request, signal) });
    const { handle } = started;
    if (handle.launchKey !== run.launch_key || !handle.reference?.trim()) throw new RuntimeError("unclear");
    return started;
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

  async status(run: RunRow, safetyIntervalMs: number, evidenceOnly = false): Promise<RuntimeRun | undefined> {
    const handle = runtimeHandle(run);
    if (handle === undefined) return evidenceOnly ? undefined : this.lookup(run);
    const observation = await this.#invoke(run.host_id, (runtime, signal) =>
      evidenceOnly && !runtime.startObserved ? Promise.resolve(undefined) : runtime.status(handle, signal, { safetyIntervalMs }));
    if (observation !== undefined) return { handle, observation: requireConfirmedObservation(observation) };
  }

  health(hostId: number) {
    return this.#invoke(hostId, (runtime, signal) => runtime.health(signal));
  }
}
