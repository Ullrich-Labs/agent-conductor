import {
  RuntimeError, type AgentRuntime, type ReportReader, type RuntimeFailure, type RuntimeHandle,
  type RuntimeObservation, type RuntimeRun, type RuntimeStart, type RuntimeStatus,
} from "./runtime.ts";
import { T3CodeTransport, T3CodeTransportError, type T3CodeFailure, type T3CodeRun } from "./t3-code.ts";

interface FakeRun {
  readonly handle: RuntimeHandle;
  observation: RuntimeObservation;
}

export class FakeAgentRuntime implements AgentRuntime {
  readonly #runs = new Map<string, FakeRun>();
  readonly #readReport: ReportReader;
  #nextObservation = 0;
  #startFailure: RuntimeFailure | "lost-reply" | undefined;

  constructor(readReport: ReportReader = () => undefined) {
    this.#readReport = readReport;
  }

  failNextStart(failure: RuntimeFailure | "lost-reply"): void {
    this.#startFailure = failure;
  }

  get starts(): number {
    return this.#runs.size;
  }

  async start(request: RuntimeStart): Promise<RuntimeHandle> {
    const existing = this.#runs.get(request.launchKey);
    if (existing) return { ...existing.handle };
    const failure = this.#startFailure;
    this.#startFailure = undefined;
    if (failure && failure !== "lost-reply") throw new RuntimeError(failure);
    const handle = { launchKey: request.launchKey, reference: `run-${this.starts + 1}` };
    this.#runs.set(handle.launchKey, { handle, observation: this.#observe("running") });
    if (failure === "lost-reply") throw new RuntimeError("unclear");
    return { ...handle };
  }

  #observe(status: RuntimeStatus): RuntimeObservation {
    return { id: `observation-${++this.#nextObservation}`, status };
  }

  #get(handle: RuntimeHandle): FakeRun {
    const run = this.#runs.get(handle.launchKey);
    if (!run || run.handle.reference !== handle.reference) throw new RuntimeError("permanent");
    return run;
  }

  setStatus(handle: RuntimeHandle, status: RuntimeStatus): void {
    const run = this.#get(handle);
    if (run.observation.status === status) return;
    if (run.observation.status === "gone") throw new RuntimeError("permanent");
    run.observation = this.#observe(status);
  }

  async send(handle: RuntimeHandle, message: string): Promise<void> {
    if (!message) throw new RuntimeError("refused");
    this.setStatus(handle, "running");
  }

  async status(handle: RuntimeHandle): Promise<RuntimeObservation> {
    return { ...this.#get(handle).observation };
  }

  async result(handle: RuntimeHandle) {
    try {
      return this.#readReport(handle.launchKey);
    } catch {
      throw new RuntimeError("unclear");
    }
  }

  async cancel(handle: RuntimeHandle): Promise<void> {
    this.setStatus(handle, "gone");
  }

  async list(launchKey: string): Promise<readonly RuntimeRun[]> {
    const run = this.#runs.get(launchKey);
    return run ? [{ handle: { ...run.handle }, observation: { ...run.observation } }] : [];
  }

  async health(): Promise<{ readonly available: boolean }> {
    return { available: true };
  }
}

const PHASES = { running: "executing", idle: "waiting", errored: "failed", gone: "absent" } as const;
const FAILURES = {
  refused: "not-accepted", unclear: "outcome-unknown", permanent: "unsupported",
} as const satisfies Record<RuntimeFailure, T3CodeFailure>;

function transportObservation({ handle, observation }: RuntimeRun): T3CodeRun {
  return { reference: handle.reference, phase: PHASES[observation.status], revision: observation.id };
}

/** In-memory T3 Code bridge. Reuse the instance to simulate adapter restarts. */
export class FakeT3CodeTransport extends T3CodeTransport {
  readonly #backend = new FakeAgentRuntime();
  readonly #handles = new Map<string, RuntimeHandle>();

  get starts(): number {
    return this.#backend.starts;
  }

  failNextStart(failure: RuntimeFailure | "lost-reply"): void {
    this.#backend.failNextStart(failure);
  }

  setStatus(handle: RuntimeHandle, status: RuntimeStatus): void {
    this.#backend.setStatus(handle, status);
  }

  async ensureRun(request: RuntimeStart): Promise<string> {
    try {
      const handle = await this.#backend.start(request);
      this.#handles.set(handle.reference, handle);
      return handle.reference;
    } catch (error) {
      throw new T3CodeTransportError(error instanceof RuntimeError ? FAILURES[error.kind] : "outcome-unknown");
    }
  }

  #handle(reference: string): RuntimeHandle {
    const handle = this.#handles.get(reference);
    if (!handle) throw new T3CodeTransportError("unsupported");
    return handle;
  }

  async sendToRun(reference: string, message: string): Promise<void> {
    try {
      await this.#backend.send(this.#handle(reference), message);
    } catch (error) {
      if (error instanceof T3CodeTransportError) throw error;
      throw new T3CodeTransportError(error instanceof RuntimeError ? FAILURES[error.kind] : "outcome-unknown");
    }
  }

  async readRun(reference: string): Promise<T3CodeRun> {
    const handle = this.#handle(reference);
    return transportObservation({ handle, observation: await this.#backend.status(handle) });
  }

  async findRun(launchKey: string): Promise<T3CodeRun | undefined> {
    const [run] = await this.#backend.list(launchKey);
    if (!run) return;
    this.#handles.set(run.handle.reference, run.handle);
    return transportObservation(run);
  }

  async stopRun(reference: string): Promise<void> {
    await this.#backend.cancel(this.#handle(reference));
  }

  async checkHealth(): Promise<boolean> {
    return (await this.#backend.health()).available;
  }
}
