import { createHash } from "node:crypto";
import { checkHttpStatus, checkTransportError, type CheckOutcome } from "../connection-check.ts";
import {
  RuntimeError, type AgentRuntime, type ReportReader, type RuntimeCancellation, type RuntimeHandle, type RuntimeObservation,
  type RuntimeHealth, type RuntimeIdentityState, type RuntimeRun, type RuntimeStart, type RuntimeStatus, type RuntimeStatusCheck,
} from "./runtime.ts";

const STATUSES = {
  queued: "queued",
  executing: "running",
  waiting: "idle",
  failed: "errored",
  absent: "gone",
} as const satisfies Record<string, RuntimeStatus>;

export interface T3CodeRun {
  readonly reference: string;
  readonly phase: keyof typeof STATUSES;
  /** Durable identity of the current run occurrence, including a tombstone for an ended run. */
  readonly revision: string;
  readonly goneConfirmed?: boolean;
}

export interface T3CodeStop {
  readonly run: T3CodeRun;
  readonly workerProcess: RuntimeCancellation["workerProcess"];
}

export type T3CodeFailure = "not-accepted" | "outcome-unknown" | "unsupported" | "resume-unavailable";

export type ReportRelayRecovery = (launchKey: string) => RuntimeStart["reporting"];
export const REPORT_RELAY_RECOVERY_MS = 30_000;

const RECOVERY_HOOKS = ["restoreReportRelays", "recoverPendingStart"] as const;

export class T3CodeConfigurationError extends Error {
  constructor(hook: typeof RECOVERY_HOOKS[number]) {
    super(`T3 Code transport is missing required hook ${hook}.`);
    this.name = "T3CodeConfigurationError";
  }
}

export class T3CodeTransportError extends Error {
  readonly kind: T3CodeFailure;
  readonly retainedStartRefusal: boolean;

  constructor(kind: T3CodeFailure, retainedStartRefusal = false) {
    super("T3 Code transport request failed.");
    this.name = "T3CodeTransportError";
    this.kind = kind;
    this.retainedStartRefusal = retainedStartRefusal;
  }
}

/** Boundary for a T3 Code HTTP/CLI bridge. The bridge owns durable launch and message deduplication. */
export abstract class T3CodeTransport {
  abstract ensureRun(request: RuntimeStart, signal?: AbortSignal): Promise<string>;
  abstract recoverPendingStart(request: RuntimeStart, signal?: AbortSignal): Promise<string | undefined>;
  /** Return the launch keys whose report relays remain blocked after verification. */
  abstract restoreReportRelays(recover: ReportRelayRecovery, signal?: AbortSignal): Promise<readonly string[]>;
  abstract sendToRun(reference: string, message: string, dedupeKey: string, signal?: AbortSignal, reporting?: RuntimeStart["reporting"]): Promise<void>;
  abstract wasSentToRun(reference: string, dedupeKey: string, signal?: AbortSignal): Promise<boolean>;
  abstract readRun(reference: string, signal?: AbortSignal, safetyIntervalMs?: number): Promise<T3CodeRun>;
  abstract findRun(launchKey: string, signal?: AbortSignal): Promise<T3CodeRun | undefined>;
  abstract stopRun(reference: string, signal?: AbortSignal): Promise<T3CodeStop>;
  abstract checkHealth(signal?: AbortSignal): Promise<boolean>;
  readPairingIdentity?(signal?: AbortSignal): Promise<string | undefined>;
  verifyPairingIdentity?(expected: string, signal?: AbortSignal): Promise<boolean>;
  setPairingIdentitySource?(read: () => string | null): void;
  get pairingScope(): string | undefined { return undefined; }

  get cancelConfirmation(): "configured" | "unchecked" { return "unchecked"; }
  get healthWarning(): RuntimeHealth["warning"] { return undefined; }
  get identityState(): RuntimeIdentityState | undefined { return undefined; }

  /** Release or unreference sockets, timers, and other resources owned by this transport. */
  close(): void | Promise<void> {}
}

function observation(run: T3CodeRun): RuntimeObservation {
  if (!run || typeof run.reference !== "string" || !run.reference ||
    typeof run.revision !== "string" || !run.revision || !Object.hasOwn(STATUSES, run.phase)) {
    throw new RuntimeError("unclear");
  }
  const status = STATUSES[run.phase];
  const id = createHash("sha256").update(JSON.stringify([run.reference, run.revision, status])).digest("hex");
  return { id, status, ...(status === "gone" && { goneConfirmed: run.goneConfirmed === true }) };
}

async function call<T>(operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    // Transport messages and their causes may contain a request, token or provider response.
    if (error instanceof T3CodeTransportError) {
      const { retainedStartRefusal } = error;
      if (error.kind === "not-accepted") throw new RuntimeError("refused", { retainedStartRefusal });
      if (error.kind === "unsupported") throw new RuntimeError("permanent", { retainedStartRefusal });
      if (error.kind === "resume-unavailable") throw new RuntimeError("permanent", { retainedStartRefusal, reason: "resume-unavailable" });
    }
    throw new RuntimeError("unclear");
  }
}

/** Health checks need only the health operation of a T3 Code bridge. */
export function checkT3CodeHealth(transport: Pick<T3CodeTransport, "checkHealth">, signal?: AbortSignal): Promise<{ readonly available: boolean }> {
  return call(async () => {
    const available = await transport.checkHealth(signal);
    if (typeof available !== "boolean") throw new RuntimeError("unclear");
    return { available };
  });
}

/** Probe a transport bridge while retaining the distinction between health and request errors. */
export async function probeT3CodeHealth(endpoint: URL, bearer: string, fetcher: typeof fetch): Promise<CheckOutcome> {
  try {
    const response = await fetcher(endpoint, {
      redirect: "manual",
      headers: { authorization: `Bearer ${bearer}` },
      signal: AbortSignal.timeout(10_000),
    });
    void response.body?.cancel().catch(() => undefined);
    return checkHttpStatus(response.status);
  } catch (error) {
    return checkTransportError(error);
  }
}

export class T3CodeRuntime implements AgentRuntime {
  readonly #transport: T3CodeTransport;
  readonly #readReport: ReportReader;

  constructor(transport: T3CodeTransport, readReport: ReportReader) {
    for (const hook of RECOVERY_HOOKS) {
      if (typeof transport[hook] !== "function") throw new T3CodeConfigurationError(hook);
    }
    this.#transport = transport;
    this.#readReport = readReport;
  }

  async start(request: RuntimeStart, signal?: AbortSignal): Promise<RuntimeHandle> {
    return call(async () => {
      const reference = await this.#transport.ensureRun(request, signal);
      if (typeof reference !== "string" || !reference) throw new RuntimeError("unclear");
      return { reference, launchKey: request.launchKey };
    });
  }

  recoverPendingStart(request: RuntimeStart, signal?: AbortSignal): Promise<RuntimeHandle | undefined> {
    return call(async () => {
      const reference = await this.#transport.recoverPendingStart(request, signal);
      return reference === undefined ? undefined : { reference, launchKey: request.launchKey };
    });
  }

  send(handle: RuntimeHandle, message: string, dedupeKey: string, signal?: AbortSignal, reporting?: RuntimeStart["reporting"]): Promise<void> {
    return call(() => this.#transport.sendToRun(handle.reference, message, dedupeKey, signal, reporting));
  }

  wasSent(handle: RuntimeHandle, dedupeKey: string, signal?: AbortSignal): Promise<boolean> {
    return call(async () => {
      const sent = await this.#transport.wasSentToRun(handle.reference, dedupeKey, signal);
      if (typeof sent !== "boolean") throw new RuntimeError("unclear");
      return sent;
    });
  }

  status(handle: RuntimeHandle, signal?: AbortSignal, check?: RuntimeStatusCheck): Promise<RuntimeObservation> {
    return call(async () => {
      const run = check === "recovery" ? await this.#transport.findRun(handle.launchKey, signal)
        : await this.#transport.readRun(handle.reference, signal, check?.safetyIntervalMs);
      if (run?.reference !== handle.reference) throw new RuntimeError("unclear");
      return observation(run);
    });
  }

  result(handle: RuntimeHandle) {
    return call(() => this.#readReport(handle.launchKey));
  }

  cancel(handle: RuntimeHandle, signal?: AbortSignal): Promise<RuntimeCancellation> {
    return call(async () => {
      const { run, workerProcess } = await this.#transport.stopRun(handle.reference, signal);
      if (run?.reference !== handle.reference || ["running", "queued"].includes(observation(run).status) ||
        (workerProcess !== "stopped" && workerProcess !== "unchecked")) {
        throw new RuntimeError("unclear");
      }
      return { workerProcess, backgroundProcesses: "unchecked" };
    });
  }

  list(launchKey: string, signal?: AbortSignal): Promise<readonly RuntimeRun[]> {
    return call(async () => {
      const run = await this.#transport.findRun(launchKey, signal);
      if (run === undefined) return [];
      return [{ handle: { launchKey, reference: run.reference }, observation: observation(run) }];
    });
  }

  async health(signal?: AbortSignal) {
    const { available } = await checkT3CodeHealth(this.#transport, signal);
    const warning = this.#transport.healthWarning;
    const identityState = this.#transport.identityState;
    return { available, cancelConfirmation: this.#transport.cancelConfirmation, ...(warning && { warning }),
      ...(identityState && { identityState }) };
  }
}
