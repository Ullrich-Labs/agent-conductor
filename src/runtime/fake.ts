import {
  RuntimeError, type AgentRuntime, type ReportReader, type RuntimeCancellation, type RuntimeFailure, type RuntimeHandle,
  type RuntimeObservation, type RuntimeRun, type RuntimeStart, type RuntimeStatus,
} from "./runtime.ts";
import { bridgeReportDigest } from "./reports.ts";
import {
  T3CodeTransport, T3CodeTransportError, type ReportRelayRecovery, type T3CodeFailure, type T3CodeRun, type T3CodeStop,
} from "./t3-code.ts";

interface FakeRun {
  readonly handle: RuntimeHandle;
  readonly thread: { readonly project: string; archived: boolean };
  readonly sent: Set<string>;
  observation: RuntimeObservation;
}

type FakeFailure = RuntimeFailure | "lost-reply";

export class FakeAgentRuntime implements AgentRuntime {
  readonly #runs = new Map<string, FakeRun>();
  readonly #reportDigests = new Set<string>();
  readonly #readReport: ReportReader;
  #nextObservation = 0;
  #startFailure: FakeFailure | undefined;
  #sendFailure: FakeFailure | undefined;

  constructor(readReport: ReportReader = () => undefined) {
    this.#readReport = readReport;
  }

  failNextStart(failure: FakeFailure): void {
    this.#startFailure = failure;
  }

  failNextSend(failure: FakeFailure): void {
    this.#sendFailure = failure;
  }

  get starts(): number {
    return this.#runs.size;
  }

  async start(request: RuntimeStart): Promise<RuntimeHandle> {
    const existing = this.#runs.get(request.launchKey);
    if (existing) {
      if (existing.thread.project !== request.project) throw new RuntimeError("permanent");
      return { ...existing.handle };
    }
    const thread = request.resume ? this.#get(request.resume).thread : { project: request.project, archived: false };
    if (thread.project !== request.project) throw new RuntimeError("permanent");
    if (thread.archived) throw new RuntimeError("permanent", { reason: "resume-unavailable" });
    const bearer = request.reporting?.token;
    const digest = bearer === undefined ? undefined : bridgeReportDigest(bearer);
    if (bearer !== undefined && digest && (this.#reportDigests.has(digest) || request.prompt.includes(bearer))) {
      throw new RuntimeError("refused");
    }
    const failure = this.#startFailure;
    this.#startFailure = undefined;
    if (failure && failure !== "lost-reply") throw new RuntimeError(failure);
    const handle = { launchKey: request.launchKey, reference: `run-${this.starts + 1}` };
    this.#runs.set(handle.launchKey, { handle, thread, sent: new Set(), observation: this.#observe("running") });
    if (digest) this.#reportDigests.add(digest);
    if (failure === "lost-reply") throw new RuntimeError("unclear");
    return { ...handle };
  }

  #observe(status: RuntimeStatus): RuntimeObservation {
    return { id: `observation-${++this.#nextObservation}`, status, ...(status === "gone" && { goneConfirmed: true }) };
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

  archiveThread(handle: RuntimeHandle): void {
    this.#get(handle).thread.archived = true;
  }

  async send(handle: RuntimeHandle, message: string, dedupeKey: string): Promise<void> {
    const run = this.#get(handle);
    if (run.sent.has(dedupeKey)) return;
    if (!message || !dedupeKey) throw new RuntimeError("refused");
    const failure = this.#sendFailure;
    this.#sendFailure = undefined;
    if (failure && failure !== "lost-reply") throw new RuntimeError(failure);
    this.setStatus(handle, "running");
    run.sent.add(dedupeKey);
    if (failure === "lost-reply") throw new RuntimeError("unclear");
  }

  async wasSent(handle: RuntimeHandle, dedupeKey: string): Promise<boolean> {
    return this.#get(handle).sent.has(dedupeKey);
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

  async cancel(handle: RuntimeHandle): Promise<RuntimeCancellation> {
    this.setStatus(handle, "gone");
    return { workerProcess: "stopped", backgroundProcesses: "unchecked" };
  }

  async list(launchKey: string): Promise<readonly RuntimeRun[]> {
    const run = this.#runs.get(launchKey);
    return run ? [{ handle: { ...run.handle }, observation: { ...run.observation } }] : [];
  }

  async health() {
    return { available: true, cancelConfirmation: "configured" as const };
  }
}

const PHASES = { queued: "queued", running: "executing", idle: "waiting", errored: "failed", gone: "absent" } as const;
const FAILURES = {
  refused: "not-accepted", unclear: "outcome-unknown", permanent: "unsupported",
} as const satisfies Record<RuntimeFailure, T3CodeFailure>;

function transportObservation({ handle, observation }: RuntimeRun): T3CodeRun {
  return { reference: handle.reference, phase: PHASES[observation.status], revision: observation.id,
    ...(observation.goneConfirmed && { goneConfirmed: true }) };
}

async function transportCall<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof T3CodeTransportError) throw error;
    if (error instanceof RuntimeError && error.reason === "resume-unavailable") {
      throw new T3CodeTransportError("resume-unavailable");
    }
    throw new T3CodeTransportError(error instanceof RuntimeError ? FAILURES[error.kind] : "outcome-unknown");
  }
}

/** In-memory T3 Code bridge. Reuse the instance to simulate adapter restarts. */
export class FakeT3CodeTransport extends T3CodeTransport {
  readonly #backend: FakeAgentRuntime;
  readonly #handles = new Map<string, RuntimeHandle>();

  constructor(backend = new FakeAgentRuntime()) {
    super();
    this.#backend = backend;
  }

  get starts(): number {
    return this.#backend.starts;
  }

  override get cancelConfirmation(): "configured" {
    return "configured";
  }

  failNextStart(failure: FakeFailure): void {
    this.#backend.failNextStart(failure);
  }

  failNextSend(failure: FakeFailure): void {
    this.#backend.failNextSend(failure);
  }

  setStatus(handle: RuntimeHandle, status: RuntimeStatus): void {
    this.#backend.setStatus(handle, status);
  }

  archiveThread(handle: RuntimeHandle): void {
    this.#backend.archiveThread(handle);
  }

  ensureRun(request: RuntimeStart): Promise<string> {
    return transportCall(async () => {
      const handle = await this.#backend.start(request);
      this.#handles.set(handle.reference, handle);
      return handle.reference;
    });
  }

  async recoverPendingStart(): Promise<undefined> {
    // The in-memory fake records only starts that reached dispatch.
    return undefined;
  }

  restoreReportRelays(recover: ReportRelayRecovery): Promise<readonly string[]>;
  async restoreReportRelays(): Promise<readonly string[]> {
    // The in-memory fake has no report sockets.
    return [];
  }

  #handle(reference: string): RuntimeHandle {
    const handle = this.#handles.get(reference);
    if (!handle) throw new T3CodeTransportError("unsupported");
    return handle;
  }

  sendToRun(reference: string, message: string, dedupeKey: string): Promise<void> {
    return transportCall(() => this.#backend.send(this.#handle(reference), message, dedupeKey));
  }

  wasSentToRun(reference: string, dedupeKey: string): Promise<boolean> {
    return transportCall(() => this.#backend.wasSent(this.#handle(reference), dedupeKey));
  }

  readRun(reference: string): Promise<T3CodeRun> {
    return transportCall(async () => {
      const handle = this.#handle(reference);
      return transportObservation({ handle, observation: await this.#backend.status(handle) });
    });
  }

  findRun(launchKey: string): Promise<T3CodeRun | undefined> {
    return transportCall(async () => {
      const [run] = await this.#backend.list(launchKey);
      if (!run) return;
      this.#handles.set(run.handle.reference, run.handle);
      return transportObservation(run);
    });
  }

  stopRun(reference: string): Promise<T3CodeStop> {
    return transportCall(async () => {
      const { workerProcess } = await this.#backend.cancel(this.#handle(reference));
      return { run: await this.readRun(reference), workerProcess };
    });
  }

  checkHealth(): Promise<boolean> {
    return transportCall(async () => (await this.#backend.health()).available);
  }
}
