import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { transaction } from "../db/connection.ts";
import { bridgeReportDigest } from "./reports.ts";
import type { RuntimeHandle, RuntimeStart } from "./runtime.ts";
import { cleanStaleReportRelays, openReportRelay } from "./t3-code-report.ts";
import { T3CodeTransport, T3CodeTransportError, type T3CodeRun, type T3CodeStop } from "./t3-code.ts";

const PHASE = {
  preparing: "executing", queued: "executing", starting: "executing", running: "executing", waiting: "executing",
  completed: "waiting", failed: "failed", interrupted: "absent", cancelled: "absent", rolled_back: "absent",
} as const satisfies Record<string, T3CodeRun["phase"]>;
const REQUEST_MS = 10_000;

interface Intent {
  reference: string;
  project: string;
  thread_id: string;
  terminal_run: string | null;
  terminal_phase: Exclude<T3CodeRun["phase"], "executing"> | null;
}

interface NativeRun {
  id: string;
  threadId: string;
  userMessageId: string;
  status: keyof typeof PHASE;
  completedAt: string | null;
}

interface ThreadProjection {
  thread: { id: string; projectId: string; archivedAt?: string | null; deletedAt?: string | null };
  runs: NativeRun[];
}

interface BridgeOptions {
  readonly endpoint: URL;
  readonly bearer: string;
  /** Dedicated, durable database for this T3 Code environment. */
  readonly store: DatabaseSync;
  /** Use the stable ID from the app database. */
  readonly installationId: string;
  /** Private, host-local directory shared with the report command. */
  readonly reportDirectory: string;
  readonly runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  /** Trusted run-specific process evidence, when available. Undefined means no evidence source for this run. */
  readonly workerHasStopped?: (target: { threadId: string; runId: string }) => Promise<boolean | undefined>;
}

function unknownOutcome(): never {
  throw new T3CodeTransportError("outcome-unknown");
}

/** One independently tracked T3 Code turn per logical run. */
export class T3CodeBridge extends T3CodeTransport {
  readonly #options: BridgeOptions;
  readonly #reportRelays = new Map<string, () => void>();

  constructor(options: BridgeOptions) {
    super();
    if (!options.installationId) throw new Error("T3 Code bridge requires an installation ID.");
    this.#options = options;
    transaction(options.store, () => {
      options.store.exec(`CREATE TABLE IF NOT EXISTS t3_bridge_launch (
        launch_key TEXT PRIMARY KEY, reference TEXT UNIQUE NOT NULL, project TEXT NOT NULL,
        terminal_run TEXT, terminal_phase TEXT, thread_id TEXT, report_digest TEXT
      ) STRICT`);
      const columns = options.store.prepare("PRAGMA table_info(t3_bridge_launch)").all();
      if (!columns.some((column) => column.name === "thread_id")) {
        options.store.exec("ALTER TABLE t3_bridge_launch ADD COLUMN thread_id TEXT");
      }
      if (!columns.some((column) => column.name === "report_digest")) {
        options.store.exec("ALTER TABLE t3_bridge_launch ADD COLUMN report_digest TEXT");
      }
      options.store.exec("CREATE UNIQUE INDEX IF NOT EXISTS t3_bridge_report_digest ON t3_bridge_launch(report_digest)");
    });
    cleanStaleReportRelays(options.reportDirectory);
  }

  #intent(column: "launch_key" | "reference", value: string) {
    return this.#options.store.prepare(`SELECT reference, project, terminal_run, terminal_phase,
      coalesce(thread_id, 'bridge:' || reference) AS thread_id
      FROM t3_bridge_launch WHERE ${column} = ?`).get(value) as Intent | undefined;
  }

  #reference(launchKey: string): string {
    return createHash("sha256").update(JSON.stringify([this.#options.installationId, launchKey])).digest("hex");
  }

  #http(path: string, method = "GET") {
    return fetch(new URL(path, this.#options.endpoint), {
      method, redirect: "error", signal: AbortSignal.timeout(REQUEST_MS),
      headers: { authorization: `Bearer ${this.#options.bearer}`, "x-t3-orchestration-protocol": "2" },
    });
  }

  async #rpc(tag: string, payload: object): Promise<void> {
    const response = await this.#http("/api/auth/websocket-ticket/rpc", "POST");
    if (!response.ok) return unknownOutcome();
    const { ticket } = await response.json() as { ticket?: string };
    if (typeof ticket !== "string" || !ticket) return unknownOutcome();
    const url = new URL("/ws", this.#options.endpoint);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("orchestrationProtocol", "2");
    url.searchParams.set("wsTicket", ticket);
    const socket = new WebSocket(url);
    const signal = AbortSignal.timeout(REQUEST_MS);
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = () => reject(new T3CodeTransportError("outcome-unknown"));
        signal.addEventListener("abort", fail, { once: true });
        socket.addEventListener("error", fail, { once: true });
        socket.addEventListener("close", fail, { once: true });
        socket.addEventListener("open", () => {
          try {
            socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
          } catch {
            fail();
          }
        }, { once: true });
        socket.addEventListener("message", ({ data }) => {
          try {
            const reply = JSON.parse(String(data));
            if (reply._tag !== "Exit" || reply.requestId !== "1") return;
            if (reply.exit?._tag === "Success") resolve();
            else fail();
          } catch {
            fail();
          }
        });
      });
    } finally {
      socket.close();
    }
  }

  async ensureRun(request: RuntimeStart): Promise<string> {
    const { launchKey, project, resume, model, reporting } = request;
    const reference = this.#reference(launchKey);
    const recover = () => {
      const intent = this.#intent("launch_key", launchKey);
      return intent && this.#recover(intent, reference, project);
    };
    const existing = recover();
    if (existing) return existing;
    if (!resume && !model) throw new T3CodeTransportError("unsupported");
    const reportDigest = reporting && bridgeReportDigest(reporting.token);
    if (reporting && (!reportDigest || request.prompt.includes(reporting.token))) {
      throw new T3CodeTransportError("not-accepted");
    }

    let threadId = `bridge:${reference}`;
    if (resume) {
      try {
        threadId = await this.#resumeThread(resume, project);
      } catch (error) {
        const concurrent = recover();
        if (concurrent) return concurrent;
        throw error;
      }
    }
    const { changes } = this.#options.store.prepare(`INSERT INTO t3_bridge_launch
      (launch_key, reference, project, thread_id, report_digest) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(launch_key) DO NOTHING ON CONFLICT(report_digest) DO NOTHING`)
      .run(launchKey, reference, project, threadId, reportDigest ?? null);
    if (!changes) {
      const concurrent = recover();
      if (concurrent) return concurrent;
      // The reporting credential already belongs to another launch.
      throw new T3CodeTransportError("not-accepted");
    }

    let prompt = request.prompt;
    try {
      if (reporting) {
        const relay = await openReportRelay(this.#options.reportDirectory, reporting,
          () => this.#intent("reference", reference)?.terminal_run === null);
        this.#reportRelays.set(reference, relay.close);
        prompt += `\n\n${relay.instruction}`;
      }
    } catch {
      this.#options.store.prepare("DELETE FROM t3_bridge_launch WHERE reference = ?").run(reference);
      throw new T3CodeTransportError("not-accepted");
    }

    const message = { messageId: `bridge:message:${reference}`, text: prompt, attachments: [] };
    const modelSelection = model && { instanceId: model.provider, model: model.name, options: model.options };
    if (resume) {
      await this.#rpc("orchestration.dispatchCommand", {
        type: "message.dispatch", commandId: `bridge:send:${reference}`, threadId, ...message,
        createdBy: "user", creationSource: "mcp", modelSelection, dispatchMode: { type: "queue_after_active" },
      });
    } else {
      await this.#rpc("orchestration.launchThread", {
        commandId: `bridge:launch:${reference}`, threadId, projectId: project,
        title: "Agent run", generateTitle: false, creationSource: "mcp", modelSelection,
        runtimeMode: this.#options.runtimeMode ?? "approval-required", interactionMode: "default",
        workspaceStrategy: request.worktree
          ? { type: "worktree", baseRef: request.worktree.base, branch: request.worktree.branch }
          : { type: "root" },
        initialMessage: message,
      });
    }
    return reference;
  }

  async #recover(intent: Intent, reference: string, project: string): Promise<string> {
    if (intent.project !== project || intent.reference !== reference) throw new T3CodeTransportError("unsupported");
    return (await this.#read(intent)).reference;
  }

  async #resumeThread(handle: RuntimeHandle, project: string): Promise<string> {
    const parent = this.#intent("launch_key", handle.launchKey);
    if (!parent || parent.project !== project || parent.reference !== handle.reference ||
      parent.reference !== this.#reference(handle.launchKey)) throw new T3CodeTransportError("unsupported");
    const projection = await this.#projection(parent, true);
    if (projection.thread.archivedAt != null || projection.thread.deletedAt != null) {
      throw new T3CodeTransportError("unsupported");
    }
    // A cached terminal record already proves ownership of the original turn.
    if (parent.terminal_run === null) this.#matchingRun(parent, projection);
    return parent.thread_id;
  }

  async #projection(intent: Intent, forResume = false): Promise<ThreadProjection> {
    const threadId = intent.thread_id;
    const response = await this.#http(`/api/orchestration/threads/${encodeURIComponent(threadId)}`);
    if (forResume && response.status === 404) throw new T3CodeTransportError("unsupported");
    if (!response.ok) return unknownOutcome();
    const { projection } = await response.json() as { projection?: ThreadProjection };
    if (projection?.thread?.id !== threadId || !Array.isArray(projection.runs) ||
      typeof projection.thread.projectId !== "string") return unknownOutcome();
    if (projection.thread.projectId !== intent.project) {
      if (forResume) throw new T3CodeTransportError("unsupported");
      return unknownOutcome();
    }
    return projection;
  }

  #matchingRun(intent: Intent, projection: ThreadProjection): NativeRun {
    const messageId = `bridge:message:${intent.reference}`;
    const matches = projection.runs.filter((run) => run.userMessageId === messageId);
    const [run] = matches;
    if (matches.length !== 1 || run.threadId !== intent.thread_id || typeof run.id !== "string" || !run.id ||
      !Object.hasOwn(PHASE, run.status)) return unknownOutcome();
    return run;
  }

  async #nativeRun(intent: Intent): Promise<NativeRun> {
    return this.#matchingRun(intent, await this.#projection(intent));
  }

  #closeReportRelay(reference: string): void {
    this.#reportRelays.get(reference)?.();
    this.#reportRelays.delete(reference);
  }

  #observe(intent: Intent, run: NativeRun): T3CodeRun {
    const phase = PHASE[run.status];
    if (phase !== "executing") {
      if (typeof run.completedAt !== "string" || !run.completedAt) return unknownOutcome();
      this.#options.store.prepare(`UPDATE t3_bridge_launch SET terminal_run = ?, terminal_phase = ?
        WHERE reference = ? AND terminal_run IS NULL`).run(run.id, phase, intent.reference);
      this.#closeReportRelay(intent.reference);
    }
    return { reference: intent.reference, phase, revision: run.id };
  }

  async #read(intent: Intent): Promise<T3CodeRun> {
    if (intent.terminal_run && intent.terminal_phase) {
      this.#closeReportRelay(intent.reference);
      return { reference: intent.reference, revision: intent.terminal_run, phase: intent.terminal_phase };
    }
    return this.#observe(intent, await this.#nativeRun(intent));
  }

  async findRun(launchKey: string): Promise<T3CodeRun | undefined> {
    const intent = this.#intent("launch_key", launchKey);
    return intent ? this.#read(intent) : undefined;
  }

  #byReference(reference: string): Intent {
    const intent = this.#intent("reference", reference);
    if (!intent) throw new T3CodeTransportError("unsupported");
    return intent;
  }

  async readRun(reference: string): Promise<T3CodeRun> {
    return this.#read(this.#byReference(reference));
  }

  async #confirmStop(intent: Intent, run: T3CodeRun): Promise<T3CodeStop> {
    const threadId = intent.thread_id;
    const stopped = await this.#options.workerHasStopped?.({ threadId, runId: run.revision });
    if (stopped === false) return unknownOutcome();
    return { run, workerProcess: stopped === true ? "stopped" : "unchecked" };
  }

  override get cancelConfirmation(): "configured" | "unchecked" {
    return this.#options.workerHasStopped === undefined ? "unchecked" : "configured";
  }

  async stopRun(reference: string): Promise<T3CodeStop> {
    const intent = this.#byReference(reference);
    if (intent.terminal_run) return this.#confirmStop(intent, await this.#read(intent));
    const run = await this.#nativeRun(intent);
    if (PHASE[run.status] !== "executing") return this.#confirmStop(intent, this.#observe(intent, run));

    await this.#rpc("orchestration.dispatchCommand", {
      type: run.status === "queued" ? "queued-run.cancel" : "run.interrupt",
      commandId: randomUUID(), threadId: run.threadId, runId: run.id,
    });
    const deadline = Date.now() + REQUEST_MS;
    while (Date.now() < deadline) {
      const current = await this.#nativeRun(intent);
      if (current.id !== run.id) return unknownOutcome();
      if (PHASE[current.status] !== "executing") return this.#confirmStop(intent, this.#observe(intent, current));
      await delay(100);
    }
    return unknownOutcome();
  }

  async sendToRun(): Promise<never> {
    throw new T3CodeTransportError("unsupported");
  }

  async wasSentToRun(reference: string): Promise<boolean> {
    this.#byReference(reference);
    return false;
  }

  async checkHealth(): Promise<boolean> {
    try {
      const response = await this.#http("/api/orchestration/shell");
      void response.body?.cancel().catch(() => undefined);
      return response.ok;
    } catch {
      return false;
    }
  }

  close(): void {
    for (const close of this.#reportRelays.values()) close();
    this.#reportRelays.clear();
  }
}
