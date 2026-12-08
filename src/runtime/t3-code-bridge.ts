import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { transaction } from "../db/connection.ts";
import { bridgeReportDigest } from "./reports.ts";
import { DEFAULT_SAFETY_INTERVAL_MS, type RuntimeHandle, type RuntimeStart } from "./runtime.ts";
import { T3ThreadEvidence, type ThreadAbsence } from "./t3-thread-evidence.ts";
import { cleanStaleReportRelays, openReportRelay } from "./t3-code-report.ts";
import {
  REPORT_RELAY_RECOVERY_MS, T3CodeTransport, T3CodeTransportError,
  type ReportRelayRecovery, type T3CodeFailure, type T3CodeRun, type T3CodeStop,
} from "./t3-code.ts";

const PHASE = {
  preparing: "executing", queued: "queued", starting: "executing", running: "executing", waiting: "executing",
  completed: "waiting", failed: "failed", interrupted: "absent", cancelled: "absent", rolled_back: "absent",
} as const satisfies Record<string, T3CodeRun["phase"]>;
const REQUEST_MS = 10_000;
const RELAY_VERIFY_CONCURRENCY = 4;
const RELAY_VERIFY_REQUEST_MS = 3_000;
const FINAL_REFUSALS = ["not-accepted", "unsupported", "resume-unavailable"] as const;
type Refusal = typeof FINAL_REFUSALS[number];
type DeliveryState = "pending" | "dispatching" | "accepted" | Refusal;
type Reporting = NonNullable<RuntimeStart["reporting"]>;

interface Intent {
  launch_key: string;
  reference: string;
  project: string;
  thread_id: string;
  delivery: DeliveryState;
  parent_ref: string | null;
  report_digest: string | null;
  native_run: string | null;
  terminal_run: string | null;
  terminal_phase: T3CodeRun["phase"] | null;
  nudge: number | null;
  report_only: number | null;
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
  readonly workerHasStopped?: (target: { threadId: string; runId: string }) => Promise<
    { threadId: string; runId?: string; stopped: boolean } | undefined
  >;
}

function unknownOutcome(): never {
  throw new T3CodeTransportError("outcome-unknown");
}

function isRefusal(state: T3CodeFailure | DeliveryState): state is Refusal {
  return FINAL_REFUSALS.some((kind) => kind === state);
}

function isActive(phase: T3CodeRun["phase"]): boolean {
  return phase === "queued" || phase === "executing";
}

function unavailable(projection: ThreadProjection): boolean {
  return projection.thread.archivedAt != null || projection.thread.deletedAt != null;
}

function recoveryCredential(recover: ReportRelayRecovery, key: string): Reporting | undefined | null {
  try {
    return recover(key);
  } catch {
    return null;
  }
}

/** The v2 dispatch RPC wraps several errors in one tag. Only definite rejection evidence is safe to settle. */
function rpcRefusal(exit: { _tag?: string; cause?: unknown }, payload: { commandId: string; threadId: string }): Refusal | undefined {
  if (exit._tag !== "Failure" || !Array.isArray(exit.cause) || exit.cause.length !== 1) return;
  const [cause] = exit.cause;
  if (cause?._tag !== "Fail" || !cause.error) return;
  const error = cause.error;
  if (error._tag === "EnvironmentAuthorizationError") return "unsupported";
  if (error._tag !== "OrchestrationV2DispatchCommandError" || error.commandId !== payload.commandId ||
    typeof error.message !== "string") return;
  if (error.cause?._tag === "ThreadManagementProviderInstanceDisabledError" ||
    /^Provider instance "[^"]+" is disabled for project [^.]+\.$/u.test(error.message)) return "unsupported";
  if (error.message === `Orchestration command ${error.commandType} (${payload.commandId}) was rejected before commit.`) {
    return "unsupported";
  }
  const prefix = `Thread ${payload.threadId} `;
  if (!error.message.startsWith(prefix)) return;
  const reason = error.message.slice(prefix.length);
  if (/^(?:is (?:archived|deleted)\b|was not found\b)/u.test(reason)) return "resume-unavailable";
  if (reason === "has an active turn. Wait for it to finish, then retry the provider selection change.") return "unsupported";
}

/** One independently tracked T3 Code turn per logical run. */
export class T3CodeBridge extends T3CodeTransport {
  readonly #options: BridgeOptions;
  readonly #evidence: T3ThreadEvidence;
  readonly #reportRelays = new Map<string, () => void>();
  readonly #openingRelays = new Map<string, Promise<string>>();
  readonly #relayShutdown = new AbortController();
  #relaySweep?: NodeJS.Timeout;
  #readCommittedIdentity?: () => string | null;

  constructor(options: BridgeOptions) {
    super();
    if (!options.installationId) throw new Error("T3 Code bridge requires an installation ID.");
    this.#options = options;
    this.#evidence = transaction(options.store, () => {
      options.store.exec(`CREATE TABLE IF NOT EXISTS t3_bridge_launch (
        launch_key TEXT PRIMARY KEY, reference TEXT UNIQUE NOT NULL, project TEXT NOT NULL,
        terminal_run TEXT, terminal_phase TEXT, thread_id TEXT, report_digest TEXT,
        delivery TEXT, parent_ref TEXT, native_run TEXT
      ) STRICT`);
      const columns = options.store.prepare("PRAGMA table_info(t3_bridge_launch)").all();
      for (const name of ["thread_id", "report_digest", "delivery", "parent_ref", "native_run"]) {
        if (!columns.some((column) => column.name === name)) {
          options.store.exec(`ALTER TABLE t3_bridge_launch ADD COLUMN ${name} TEXT`);
        }
      }
      for (const name of ["nudge", "cancel_started", "report_only"]) {
        if (!columns.some((column) => column.name === name)) {
          options.store.exec(`ALTER TABLE t3_bridge_launch ADD COLUMN ${name} INTEGER`);
        }
      }
      options.store.exec("CREATE UNIQUE INDEX IF NOT EXISTS t3_bridge_report_digest ON t3_bridge_launch(report_digest)");
      return new T3ThreadEvidence(options.store);
    });
    cleanStaleReportRelays(options.reportDirectory);
  }

  #intent(column: "launch_key" | "reference", value: string) {
    return this.#options.store.prepare(`SELECT launch_key, reference, project, terminal_run, terminal_phase,
      parent_ref, native_run, report_digest, nudge, report_only, coalesce(delivery, 'dispatching') AS delivery,
      coalesce(thread_id, 'bridge:' || reference) AS thread_id
      FROM t3_bridge_launch WHERE ${column} = ?`).get(value) as Intent | undefined;
  }

  #reference(launchKey: string): string {
    return createHash("sha256").update(JSON.stringify([this.#options.installationId, launchKey])).digest("hex");
  }

  #http(path: string, method = "GET", signal = AbortSignal.timeout(REQUEST_MS)) {
    return fetch(new URL(path, this.#options.endpoint), {
      method, redirect: "error", signal,
      headers: { authorization: `Bearer ${this.#options.bearer}`, "x-t3-orchestration-protocol": "2" },
    });
  }

  async #rpc(tag: string, payload: { commandId: string; threadId: string } & Record<string, unknown>,
    beforeSend?: () => void, caller?: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([AbortSignal.timeout(REQUEST_MS), ...(caller ? [caller] : [])]);
    const response = await this.#http("/api/auth/websocket-ticket/rpc", "POST", signal);
    if ([400, 401, 403, 404, 409, 422].includes(response.status)) throw new T3CodeTransportError("unsupported");
    if (!response.ok) return unknownOutcome();
    const { ticket } = await response.json() as { ticket?: string };
    if (typeof ticket !== "string" || !ticket) return unknownOutcome();
    signal.throwIfAborted();
    const url = new URL("/ws", this.#options.endpoint);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("orchestrationProtocol", "2");
    url.searchParams.set("wsTicket", ticket);
    const socket = new WebSocket(url);
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = () => reject(new T3CodeTransportError("outcome-unknown"));
        signal.addEventListener("abort", fail, { once: true });
        socket.addEventListener("error", fail, { once: true });
        socket.addEventListener("close", fail, { once: true });
        socket.addEventListener("open", () => {
          try {
            const message = JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] });
            beforeSend?.();
            socket.send(message);
          } catch {
            fail();
          }
        }, { once: true });
        socket.addEventListener("message", ({ data }) => {
          try {
            const reply = JSON.parse(String(data));
            if (reply._tag !== "Exit" || reply.requestId !== "1") return;
            if (reply.exit?._tag === "Success") resolve();
            else {
              const refusal = reply.exit && rpcRefusal(reply.exit, payload);
              if (refusal) reject(new T3CodeTransportError(refusal));
              else fail();
            }
          } catch {
            fail();
          }
        });
      });
    } finally {
      socket.close();
    }
  }

  async ensureRun(request: RuntimeStart, signal?: AbortSignal): Promise<string> {
    return this.#ensureRun(request, signal);
  }

  async #ensureRun(request: RuntimeStart, signal?: AbortSignal, nudge = false): Promise<string> {
    const { launchKey, project, resume, reporting, reportOnly } = request;
    if (reportOnly && (resume || request.worktree || !reporting)) throw new T3CodeTransportError("unsupported");
    const reference = this.#reference(launchKey);
    let intent = this.#intent("launch_key", launchKey);
    if (intent) {
      this.#checkIntent(intent, reference, project);
      if (Boolean(intent.report_only) !== Boolean(reportOnly)) throw new T3CodeTransportError("unsupported");
      if (intent.delivery !== "pending") return (await this.#read(intent)).reference;
    }

    const reportDigest = reporting && bridgeReportDigest(reporting.token);
    if (reporting && (!reportDigest || request.prompt.includes(reporting.token))) {
      throw new T3CodeTransportError("not-accepted");
    }
    const parent = resume && this.#intent("launch_key", resume.launchKey);
    if (nudge && parent?.report_digest !== (reportDigest ?? null)) throw new T3CodeTransportError("unsupported");
    const storedDigest = nudge ? null : reportDigest ?? null;
    if (!intent) {
      const threadId = parent?.thread_id ?? `bridge:${reference}`;
      // Lookup must see this reservation before any operation that can yield to another connection.
      this.#options.store.prepare(`INSERT INTO t3_bridge_launch
        (launch_key, reference, project, thread_id, report_digest, delivery, parent_ref, nudge, report_only)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)
        ON CONFLICT(launch_key) DO NOTHING ON CONFLICT(report_digest) DO NOTHING`)
        .run(launchKey, reference, project, threadId, storedDigest, resume?.reference ?? null, nudge ? 1 : null, reportOnly ? 1 : null);
      intent = this.#intent("launch_key", launchKey);
      if (!intent) throw new T3CodeTransportError("not-accepted");
      this.#checkIntent(intent, reference, project);
    }
    if (Boolean(intent.report_only) !== Boolean(reportOnly)) throw new T3CodeTransportError("unsupported");
    if (intent.delivery !== "pending") return (await this.#read(intent)).reference;
    if (intent.parent_ref !== (resume?.reference ?? null) || intent.report_digest !== storedDigest || Boolean(intent.nudge) !== nudge) {
      // The caller supplied different inputs for an existing pre-dispatch reservation.
      return unknownOutcome();
    }

    let sent = false;
    const beforeSend = () => {
      if (nudge) {
        const claimed = this.#options.store.prepare(`UPDATE t3_bridge_launch SET delivery = 'dispatching'
          WHERE reference = ? AND delivery = 'pending' AND EXISTS
            (SELECT 1 FROM t3_bridge_launch WHERE reference = ? AND cancel_started IS NULL)`);
        if (signal?.aborted || !claimed.run(reference, intent.parent_ref).changes) return unknownOutcome();
        sent = true;
        return;
      }
      if (signal?.aborted || !this.#moveDelivery(reference, "pending", "dispatching")) return unknownOutcome();
      sent = true;
    };
    try {
      if (resume) await this.#validateParent(resume, parent, intent);
      else if (!request.model) throw new T3CodeTransportError("unsupported");

      const relay = reporting && await this.#reportInstruction(intent, reporting).catch(() => {
        throw new T3CodeTransportError("not-accepted");
      });
      const text = relay ? request.prompt + "\n\n" + relay : request.prompt;
      await this.#dispatchStart(request, intent, text, beforeSend);
      this.#moveDelivery(reference, "dispatching", "accepted");
    } catch (error) {
      if (error instanceof T3CodeTransportError && isRefusal(error.kind)) {
        if (!this.#moveDelivery(reference, sent ? "dispatching" : "pending", error.kind)) {
          return (await this.#read(this.#byReference(reference))).reference;
        }
        this.#closeReportRelay(reference);
        this.#retireReportWorkspace(intent);
        throw new T3CodeTransportError(error.kind, true);
      }
      throw error;
    }
    // An accepted message can precede its queued run record. The engine keeps its start deadline
    // until the bridge can identify the exact turn by message ID.
    if (resume && !nudge) return (await this.#read(this.#byReference(reference), signal)).reference;
    return reference;
  }

  async recoverPendingStart(request: RuntimeStart, signal?: AbortSignal): Promise<string | undefined> {
    const intent = this.#intent("launch_key", request.launchKey);
    if (intent?.delivery !== "pending") return;
    return this.ensureRun(request, signal);
  }

  #moveDelivery(reference: string, from: DeliveryState, to: DeliveryState): boolean {
    return Boolean(this.#options.store.prepare(`UPDATE t3_bridge_launch SET delivery = ?
      WHERE reference = ? AND delivery = ?`).run(to, reference, from).changes);
  }

  #dispatchStart(request: RuntimeStart, intent: Intent, text: string, beforeSend: () => void) {
    const { reference, thread_id: threadId, project } = intent;
    const { model, resume, worktree, reportOnly } = request;
    const message = { messageId: `bridge:message:${reference}`, text, attachments: [] };
    const modelSelection = model && { instanceId: model.provider, model: model.name, options: model.options };
    if (resume) {
      return this.#rpc("orchestration.dispatchCommand", {
        type: "message.dispatch", commandId: `bridge:send:${reference}`, threadId, ...message,
        createdBy: "user", creationSource: "mcp", modelSelection, dispatchMode: { type: "queue_after_active" },
      }, beforeSend);
    }
    // T3 binds existing_worktree directly to the supplied cwd. The bridge gives it a new empty directory.
    const workspaceStrategy = reportOnly ? { type: "existing_worktree", worktreePath: this.#prepareReportWorkspace(intent) }
      : worktree ? { type: "worktree", baseRef: worktree.base, branch: worktree.branch }
      : { type: "root" };
    return this.#rpc("orchestration.launchThread", {
      commandId: `bridge:launch:${reference}`, threadId, projectId: project,
      title: "Agent run", generateTitle: false, creationSource: "mcp", modelSelection,
      runtimeMode: reportOnly ? "approval-required" : this.#options.runtimeMode ?? "approval-required", interactionMode: "default",
      workspaceStrategy,
      initialMessage: message,
    }, beforeSend);
  }

  #reportWorkspace(intent: Intent): string {
    return resolve(this.#options.reportDirectory, `triage-workspace-${intent.reference}`);
  }

  #prepareReportWorkspace(intent: Intent): string {
    const workspace = this.#reportWorkspace(intent);
    try {
      mkdirSync(workspace, { recursive: true, mode: 0o700 });
      const info = lstatSync(workspace);
      if (info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0 &&
          readdirSync(workspace).length === 0) return workspace;
    } catch {
      // Failure to prepare a workspace has no effect at the T3 Code boundary.
    }
    throw new T3CodeTransportError("not-accepted");
  }

  #retireReportWorkspace(intent: Intent): void {
    if (!intent.report_only) return;
    try {
      rmdirSync(this.#reportWorkspace(intent));
    } catch {
      // Leave an unavailable directory or any files an operator placed there alone.
    }
  }

  #checkIntent(intent: Intent, reference: string, project: string): void {
    if (intent.project !== project || intent.reference !== reference) throw new T3CodeTransportError("unsupported");
  }

  async #validateParent(handle: RuntimeHandle, parent: Intent | undefined, intent: Intent): Promise<void> {
    if (!parent || parent.project !== intent.project || parent.reference !== handle.reference ||
      parent.reference !== this.#reference(handle.launchKey) || parent.thread_id !== intent.thread_id ||
      isRefusal(parent.delivery)) throw new T3CodeTransportError("unsupported");
    const projection = await this.#projection(parent, true);
    if (!projection || unavailable(projection)) throw new T3CodeTransportError("resume-unavailable");
    if (parent.terminal_run) this.#cachedTerminal(parent);
    else this.#observe(parent, this.#matchingRun(parent, projection));
  }

  async #projection(intent: Intent, forResume = false, signal?: AbortSignal): Promise<ThreadProjection | undefined> {
    const threadId = intent.thread_id;
    const response = await this.#http(`/api/orchestration/threads/${encodeURIComponent(threadId)}`, "GET", signal);
    if (response.status === 404) {
      void response.body?.cancel().catch(() => undefined);
      return;
    }
    if (forResume && [400, 401, 403, 409, 422].includes(response.status)) throw new T3CodeTransportError("unsupported");
    if (!response.ok) return unknownOutcome();
    const { projection } = await response.json() as { projection?: ThreadProjection };
    if (projection?.thread?.id !== threadId || !Array.isArray(projection.runs) ||
      typeof projection.thread.projectId !== "string") return unknownOutcome();
    if (projection.thread.projectId !== intent.project) {
      if (forResume) throw new T3CodeTransportError("unsupported");
      return unknownOutcome();
    }
    if (!unavailable(projection) && this.#evidence.warning !== "identity_changed") this.#evidence.healthyThread(threadId, Date.now());
    return projection;
  }

  #matchingRun(intent: Intent, projection: ThreadProjection): NativeRun {
    return this.#projectedRun(intent, projection) ?? unknownOutcome();
  }

  #projectedRun(intent: Intent, projection: ThreadProjection): NativeRun | undefined {
    const messageId = `bridge:message:${intent.reference}`;
    const matches = projection.runs.filter((run) => run.userMessageId === messageId);
    const [run] = matches;
    if (matches.length === 0) return;
    if (matches.length !== 1 || run.threadId !== intent.thread_id || typeof run.id !== "string" || !run.id ||
      !Object.hasOwn(PHASE, run.status)) return unknownOutcome();
    return run;
  }

  #reportInstruction(intent: Intent, reporting: Reporting, signal = this.#relayShutdown.signal): Promise<string> {
    const { reference } = intent;
    const opening = this.#openingRelays.get(reference);
    if (opening) return opening;
    const relay = openReportRelay(this.#options.store, this.#options.reportDirectory, reference, reporting, () => {
      const current = this.#intent("reference", reference);
      return current !== undefined && current.terminal_run === null && !isRefusal(current.delivery);
    }, signal, intent.report_only === 1).then(({ instruction, close }) => {
      if (close) {
        this.#reportRelays.set(reference, close);
        this.#relaySweep ??= setInterval(() => {
          for (const key of this.#reportRelays.keys()) {
            const current = this.#intent("reference", key);
            if (current?.terminal_run || (current && isRefusal(current.delivery))) this.#closeReportRelay(key);
          }
        }, 1_000).unref();
      }
      return instruction;
    }).finally(() => this.#openingRelays.delete(reference));
    this.#openingRelays.set(reference, relay);
    return relay;
  }

  async restoreReportRelays(recover: ReportRelayRecovery, signal?: AbortSignal): Promise<readonly string[]> {
    const shutdown = this.#relayShutdown.signal;
    const deadline = AbortSignal.any([shutdown, AbortSignal.timeout(REPORT_RELAY_RECOVERY_MS), ...(signal ? [signal] : [])]);
    const rows = this.#options.store.prepare(`SELECT launch_key, reference FROM t3_bridge_launch
      WHERE terminal_run IS NULL AND (report_digest IS NOT NULL OR nudge = 1) AND delivery IN ('dispatching', 'accepted')
      ORDER BY launch_key`).all();
    const pending = new Set(rows.filter(({ launch_key, reference }) => reference === this.#reference(String(launch_key)))
      .map(({ launch_key }) => String(launch_key)));
    const credentialBlocked = new Set<string>();
    let backoff = 100;
    let foundTerminal = false;
    while (pending.size > 0 && !deadline.aborted) {
      const remaining = pending.values();
      const workers = Math.min(RELAY_VERIFY_CONCURRENCY, pending.size);
      // Process every eligible turn before retrying so a slow turn cannot monopolize a verification slot.
      await Promise.all(Array.from({ length: workers }, async () => {
        for (let item = remaining.next(); !item.done && !deadline.aborted; item = remaining.next()) {
          const result = await this.#verifyReportRelay(item.value, recover, deadline);
          if (result === "terminal") foundTerminal = true;
          if (result === "credential-blocked") {
            const intent = this.#intent("launch_key", item.value);
            if (intent) credentialBlocked.add(this.#reportOwner(intent).launch_key);
          }
          if (result !== "pending") pending.delete(item.value);
        }
      }));
      if (pending.size === 0 || deadline.aborted) break;
      await delay(backoff, undefined, { signal: deadline }).catch((error: unknown) => {
        if (!deadline.aborted) throw error;
      });
      backoff = Math.min(backoff * 2, 2_000);
    }
    if (shutdown.aborted) return [];
    if (foundTerminal) console.info("T3 Code report relay recovery found terminal turns. Their relays remain closed.");
    if (credentialBlocked.size) {
      console.error("T3 Code report relay recovery could not verify stored credentials. Affected relays remain closed.");
    }
    const timedOut = [...pending].map((key) => this.#reportOwner(this.#intent("launch_key", key)!).launch_key)
      .filter((key) => recoveryCredential(recover, key) !== undefined);
    if (timedOut.length) console.error("T3 Code report relay recovery timed out. Unverified relays remain closed.");
    return [...new Set([...credentialBlocked, ...timedOut])];
  }

  #reportOwner(intent: Intent): Intent {
    return intent.nudge ? this.#byReference(intent.parent_ref!) : intent;
  }

  async #verifyReportRelay(key: string, recover: ReportRelayRecovery, deadline: AbortSignal) {
    const intent = this.#intent("launch_key", key);
    if (!intent) return "done";
    const owner = this.#reportOwner(intent);
    if (!owner.report_digest) return "done";
    const reporting = recoveryCredential(recover, owner.launch_key);
    if (reporting === undefined) return "done";
    if (reporting === null || bridgeReportDigest(reporting.token) !== owner.report_digest) {
      this.#closeReportRelay(intent.reference);
      return "credential-blocked";
    }
    try {
      const probe = AbortSignal.any([deadline, AbortSignal.timeout(RELAY_VERIFY_REQUEST_MS)]);
      const turn = await this.#read(intent, probe);
      if (!isActive(turn.phase)) return "terminal";
      const current = recoveryCredential(recover, owner.launch_key);
      if (current === undefined) return "done";
      if (current === null || current.token !== reporting.token) {
        this.#closeReportRelay(intent.reference);
        return "credential-blocked";
      }
      deadline.throwIfAborted();
      await this.#reportInstruction(intent, reporting, deadline);
      return "done";
    } catch {
      if (!this.#relayShutdown.signal.aborted) this.#closeReportRelay(intent.reference);
      return "pending";
    }
  }

  #closeReportRelay(reference: string): void {
    this.#reportRelays.get(reference)?.();
    this.#reportRelays.delete(reference);
    if (this.#reportRelays.size === 0) {
      clearInterval(this.#relaySweep);
      this.#relaySweep = undefined;
    }
  }

  #terminal(intent: Intent, revision: string, phase: T3CodeRun["phase"]): T3CodeRun {
    this.#options.store.prepare(`UPDATE t3_bridge_launch SET terminal_run = ?, terminal_phase = ?
      WHERE reference = ? AND terminal_run IS NULL`).run(revision, phase, intent.reference);
    return this.#cachedTerminal(this.#byReference(intent.reference));
  }

  #cachedTerminal(intent: Intent): T3CodeRun {
    if (!intent.terminal_run || !intent.terminal_phase) return unknownOutcome();
    this.#closeReportRelay(intent.reference);
    this.#retireReportWorkspace(intent);
    return { reference: intent.reference, phase: intent.terminal_phase, revision: intent.terminal_run,
      ...(intent.terminal_phase === "absent" && { goneConfirmed: true }) };
  }

  #observe(intent: Intent, run: NativeRun): T3CodeRun {
    intent = this.#byReference(intent.reference);
    if (intent.native_run && intent.native_run !== run.id) return unknownOutcome();
    if (intent.terminal_run) return this.#cachedTerminal(intent);
    const phase = PHASE[run.status];
    if (!isActive(phase)) {
      if (typeof run.completedAt !== "string" || !run.completedAt) return unknownOutcome();
      return this.#terminal(intent, run.id, phase);
    }
    if (!intent.native_run) {
      const { changes } = this.#options.store.prepare(`UPDATE t3_bridge_launch SET native_run = ?
        WHERE reference = ? AND native_run IS NULL AND terminal_run IS NULL`).run(run.id, intent.reference);
      if (!changes) {
        const current = this.#byReference(intent.reference);
        if (current.terminal_run) return this.#cachedTerminal(current);
        if (current.native_run !== run.id) return unknownOutcome();
      }
    }
    return { reference: intent.reference, phase, revision: run.id };
  }

  async #read(intent: Intent, signal?: AbortSignal, check?: number | "cancel"): Promise<T3CodeRun> {
    this.#syncCommittedIdentity();
    intent = this.#byReference(intent.reference);
    if (isRefusal(intent.delivery)) throw new T3CodeTransportError(intent.delivery, true);
    if (intent.delivery === "pending") return unknownOutcome();
    if (intent.terminal_run) return this.#cachedTerminal(intent);
    const projection = await this.#projection(intent, false, signal);
    signal?.throwIfAborted();
    if (!projection) return this.#readAbsence(intent, "missing", check, signal);
    if (this.#evidence.warning === "identity_changed") return unknownOutcome();
    if (unavailable(projection)) {
      const run = projection.runs.find((item) => item.userMessageId === `bridge:message:${intent.reference}`);
      if (run && Object.hasOwn(PHASE, run.status) && !isActive(PHASE[run.status]) && run.completedAt) {
        return this.#observe(intent, this.#matchingRun(intent, projection));
      }
      return this.#readAbsence(intent, "archived", check, signal);
    }
    const run = this.#matchingRun(intent, projection);
    return this.#observe(intent, run);
  }

  async #readAbsence(intent: Intent, kind: ThreadAbsence, check?: number | "cancel", signal?: AbortSignal): Promise<T3CodeRun> {
    if (kind === "archived" && check === "cancel") throw new T3CodeTransportError("resume-unavailable");
    if (typeof check !== "number" || (intent.delivery !== "accepted" && !intent.native_run)) return unknownOutcome();
    const identity = await this.#environmentFingerprint(signal);
    return transaction(this.#options.store, () => {
      this.#syncCommittedIdentity();
      const verified = identity !== undefined && this.#evidence.verifyIdentity(identity);
      const current = this.#byReference(intent.reference);
      if (current.terminal_run) return this.#cachedTerminal(current);
      if (!this.#evidence.absent(current.thread_id, kind, check, Date.now(), verified)) return undefined;
      return this.#terminal(current, `gone:${current.reference}`, "absent");
    }) ?? unknownOutcome();
  }

  async findRun(launchKey: string, signal?: AbortSignal): Promise<T3CodeRun | undefined> {
    const intent = this.#intent("launch_key", launchKey);
    return intent ? this.#readLogicalRun(intent, signal) : undefined;
  }

  #byReference(reference: string): Intent {
    const intent = this.#intent("reference", reference);
    if (!intent) throw new T3CodeTransportError("unsupported");
    return intent;
  }

  #currentTurn(intent: Intent): Intent {
    const latest = this.#options.store.prepare(`SELECT reference FROM t3_bridge_launch
      WHERE parent_ref = ? AND nudge = 1 AND delivery = 'accepted' ORDER BY rowid DESC LIMIT 1`)
      .get(intent.reference);
    return latest ? this.#byReference(String(latest.reference)) : intent;
  }

  async #readLogicalRun(intent: Intent, signal?: AbortSignal, safetyIntervalMs?: number): Promise<T3CodeRun> {
    const turn = await this.#read(this.#currentTurn(intent), signal, safetyIntervalMs);
    return { ...turn, reference: intent.reference };
  }

  async readRun(reference: string, signal?: AbortSignal, safetyIntervalMs = DEFAULT_SAFETY_INTERVAL_MS): Promise<T3CodeRun> {
    return this.#readLogicalRun(this.#byReference(reference), signal, safetyIntervalMs);
  }

  async #confirmStop(intent: Intent, run: T3CodeRun): Promise<T3CodeStop> {
    const { thread_id: threadId } = intent;
    const runId = run.revision;
    const evidence = runId === `gone:${intent.reference}` ? undefined
      : await this.#options.workerHasStopped?.({ threadId, runId });
    const targeted = evidence?.threadId === threadId && evidence.runId === runId;
    if (targeted && evidence.stopped === false) return unknownOutcome();
    return { run, workerProcess: targeted && evidence.stopped === true ? "stopped" : "unchecked" };
  }

  override get cancelConfirmation(): "configured" | "unchecked" {
    return this.#options.workerHasStopped === undefined ? "unchecked" : "configured";
  }

  async stopRun(reference: string, signal?: AbortSignal): Promise<T3CodeStop> {
    const parent = this.#byReference(reference);
    const reminders = transaction(this.#options.store, () => {
      this.#options.store.prepare("UPDATE t3_bridge_launch SET cancel_started = 1 WHERE reference = ?").run(reference);
      return this.#options.store.prepare(`SELECT reference FROM t3_bridge_launch
        WHERE parent_ref = ? AND nudge = 1 AND delivery IN ('dispatching', 'accepted') ORDER BY rowid`).all(reference)
        .map((row) => this.#byReference(String(row.reference)));
    });
    // Start the parent's interrupt without waiting for any reminder projection.
    const [work, ...results] = await Promise.allSettled([this.#stopTurn(parent, signal),
      ...reminders.map((reminder) => this.#stopTurn(reminder, signal))]);
    signal?.throwIfAborted();
    if (work.status === "rejected") throw work.reason;
    const allStopped = results.every((result) => result.status === "fulfilled" && result.value.workerProcess === "stopped");
    return { ...work.value, workerProcess: allStopped ? work.value.workerProcess : "unchecked" };
  }

  async #stopTurn(intent: Intent, signal?: AbortSignal): Promise<T3CodeStop> {
    const run = await this.#read(intent, signal, "cancel");
    if (!isActive(run.phase)) return this.#confirmStop(intent, run);

    await this.#rpc("orchestration.dispatchCommand", {
      type: run.phase === "queued" ? "queued-run.cancel" : "run.interrupt",
      commandId: randomUUID(), threadId: intent.thread_id, runId: run.revision,
    }, undefined, signal);
    const deadline = Date.now() + REQUEST_MS;
    while (Date.now() < deadline) {
      const current = await this.#read(intent, signal, "cancel");
      if (!isActive(current.phase)) return this.#confirmStop(intent, current);
      if (current.revision !== run.revision) return unknownOutcome();
      await delay(100, undefined, { signal });
    }
    return unknownOutcome();
  }

  #nudgeKey(reference: string, dedupeKey: string): string {
    return `nudge:${createHash("sha256").update(JSON.stringify([reference, dedupeKey])).digest("hex")}`;
  }

  async sendToRun(reference: string, message: string, dedupeKey: string, signal?: AbortSignal, reporting?: Reporting): Promise<void> {
    const parent = this.#byReference(reference);
    if (parent.nudge || !message || !dedupeKey) throw new T3CodeTransportError("unsupported");
    const launchKey = this.#nudgeKey(reference, dedupeKey);
    if (await this.wasSentToRun(reference, dedupeKey, signal)) return;
    await this.#ensureRun({ launchKey, project: parent.project, prompt: message, reporting,
      resume: { reference, launchKey: parent.launch_key } }, signal, true);
  }

  async wasSentToRun(reference: string, dedupeKey: string, signal?: AbortSignal): Promise<boolean> {
    this.#byReference(reference);
    const intent = this.#intent("launch_key", this.#nudgeKey(reference, dedupeKey));
    if (!intent || intent.delivery === "pending" || isRefusal(intent.delivery)) return false;
    if (intent.delivery === "accepted") return true;
    await this.#confirmReminder(intent, signal);
    return true;
  }

  async #confirmReminder(intent: Intent, signal?: AbortSignal): Promise<void> {
    const turn = await this.#read(intent, signal);
    if (turn.revision === `gone:${intent.reference}`) return unknownOutcome();
    this.#moveDelivery(intent.reference, "dispatching", "accepted");
  }

  async checkHealth(signal?: AbortSignal): Promise<boolean> {
    const available = await this.#shellHealthy(signal);
    const identity = available ? await this.#environmentFingerprint(signal) : undefined;
    signal?.throwIfAborted();
    return transaction(this.#options.store, () => {
      this.#syncCommittedIdentity();
      const verified = identity !== undefined && this.#evidence.verifyIdentity(identity);
      return this.#evidence.hostHealth(available, Date.now(), verified);
    });
  }

  override get healthWarning() { return this.#evidence.warning; }
  override get identityState() {
    return this.healthWarning === "identity_changed" ? "mismatch" as const : this.#evidence.identity ? "paired" as const : "unpaired" as const;
  }

  override get pairingScope(): string {
    return createHash("sha256").update(this.#options.endpoint.origin).digest("hex");
  }

  setPairingIdentitySource(read: () => string | null): void {
    this.#readCommittedIdentity = read;
  }

  #syncCommittedIdentity(): void {
    const identity = this.#readCommittedIdentity?.();
    if (identity && identity !== this.#evidence.identity) this.#evidence.useCommittedIdentity(identity);
  }

  readPairingIdentity(signal?: AbortSignal): Promise<string | undefined> {
    return this.#environmentFingerprint(signal);
  }

  async verifyPairingIdentity(expected: string, signal?: AbortSignal): Promise<boolean> {
    return await this.#environmentFingerprint(signal) === expected && await this.#shellHealthy(signal) &&
      await this.#environmentFingerprint(signal) === expected;
  }

  async #shellHealthy(signal?: AbortSignal): Promise<boolean> {
    try {
      const response = await this.#http("/api/orchestration/shell", "GET", signal);
      void response.body?.cancel().catch(() => undefined);
      return response.ok;
    } catch {
      return false;
    }
  }

  async #environmentFingerprint(signal?: AbortSignal): Promise<string | undefined> {
    let identity: unknown;
    try {
      const response = await this.#http("/.well-known/t3/environment", "GET", signal);
      if (response.ok) ({ environmentId: identity } = await response.json() as { environmentId?: unknown });
      else void response.body?.cancel().catch(() => undefined);
    } catch {
      // Transport or descriptor failure cannot authorize a terminal observation.
    }
    signal?.throwIfAborted();
    if (typeof identity !== "string" || !/^[\w.-]{1,128}$/.test(identity)) return;
    return createHash("sha256").update(identity).digest("hex");
  }

  close(): void {
    this.#relayShutdown.abort();
    for (const reference of this.#reportRelays.keys()) this.#closeReportRelay(reference);
  }
}
