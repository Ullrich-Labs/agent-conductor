import { createHash } from "node:crypto";
import { CLI_ID, cliRecord, type CliHost, type CliProfile } from "./cli-config.ts";
import type { AgentReportRole } from "./report-schema.ts";
import { REPORT_PATH } from "./reports.ts";
import {
  RuntimeError, type AgentRuntime, type ReportedRoutingSettings, type ReportReader, type RuntimeHandle, type RuntimeHealth, type RuntimeObservation,
  type RuntimeRoutingSettings, type RuntimeStart, type RuntimeStartResult, type RuntimeStatus, type RuntimeStatusCheck,
} from "./runtime.ts";

export interface CliCommand {
  readonly executable: "claude" | "codex";
  /** The runner substitutes the journaled session ID, checked as an opaque UUID, for null. */
  readonly args: readonly (string | null)[];
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin: string;
  readonly expected: CliEffectiveProfile;
}

type CliPermissionMode = "plan" | "acceptEdits" | "read-only" | "workspace-write";
type VerifiedProfile = CliProfile & { readonly speed: "standard" };
export type CliEffectiveProfile = VerifiedProfile & { readonly permissionMode: CliPermissionMode };
export type DispatchEvidence = { readonly dedupeKey: string;
  readonly effective: Omit<CliEffectiveProfile, "speed"> & { readonly speed: "standard" | "fast" } };

export interface CliRuntimeContext {
  /** When binding is requested, atomically store the configured identity if the host has no pin. */
  identity(bind: boolean): string | null;
  role(launchKey: string): AgentReportRole | undefined;
  reporting(launchKey: string): RuntimeStart["reporting"];
}

type CliStartTarget =
  | { readonly worktree: NonNullable<RuntimeStart["worktree"]> }
  | { readonly resume: RuntimeHandle };

export type CliSshRequest =
  | { readonly operation: "health" }
  | ({
    readonly operation: "start" | "recover";
    readonly handle: RuntimeHandle;
    readonly project: string;
    readonly repository: string;
    readonly command: CliCommand;
  } & CliStartTarget)
  | { readonly operation: "lookup" | "status" | "cancel"; readonly handle: RuntimeHandle }
  | { readonly operation: "send" | "recover-reminder"; readonly handle: RuntimeHandle; readonly dedupeKey: string; readonly command: CliCommand }
  | { readonly operation: "was-sent"; readonly handle: RuntimeHandle; readonly dedupeKey: string }
  | { readonly operation: "enable-relay"; readonly handle: RuntimeHandle; readonly dedupeKey: string };

export interface CliSshRun extends RuntimeHandle {
  readonly revision: string;
  readonly status: RuntimeStatus;
  readonly workerStopped?: boolean;
}

export type CliSshReply = { readonly identity: string } & (
  | { readonly kind: "ready"; readonly effective: CliProfile & { readonly speed: "standard" }; readonly cancelConfirmation: boolean }
  | { readonly kind: "run"; readonly run: CliSshRun; readonly dispatch?: DispatchEvidence; readonly currentDispatch?: DispatchEvidence | null }
  | { readonly kind: "absent"; readonly reference: string; readonly dedupeKey?: string }
  | { readonly kind: "sent"; readonly reference: string; readonly dedupeKey: string; readonly dispatch: DispatchEvidence }
  | { readonly kind: "relay-open" | "relay-closed"; readonly reference: string; readonly dedupeKey: string }
  | { readonly kind: "not-pending"; readonly reference: string; readonly dedupeKey?: string }
  | { readonly kind: "unclear" }
  | { readonly kind: "refused" | "permanent" | "resume-unavailable"; readonly reference: string;
    readonly dedupeKey?: string; readonly retained?: boolean; readonly reason?: "codex-session-provisioner-required" }
);

/** The transport verifies the SSH host key and runner identity before dispatch.
 * Only enable-relay receives reporting credentials, through private stdin. */
export interface CliSshTransport {
  exchange(host: CliHost, request: CliSshRequest, reporting: RuntimeStart["reporting"], signal?: AbortSignal): Promise<unknown>;
  close?(): void | Promise<void>;
}

const TERMINAL = new Set(["idle", "errored", "gone"]);
export const CLI_LAUNCH_KEY = /^[\w:.-]{1,240}$/;
const REPORT_RELAY = 'agent-report < "$REPORT_FILE"';

function hash(values: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

export function safeCliRef(ref: string): boolean {
  return Boolean(ref) && Buffer.byteLength(ref) <= 1024 && !ref.startsWith("-") &&
    !ref.endsWith(".") && !ref.includes("..") && !ref.includes("@{") && ref !== "@" &&
    !ref.includes("[") && !/[\s\p{Cc}~^:?*\\]/u.test(ref) &&
    ref.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"));
}

function profileMatches(model: NonNullable<RuntimeStart["model"]>, profile: CliProfile): boolean {
  return model.provider === profile.provider && model.name === profile.model &&
    Object.entries(model.options ?? {}).every(([option, value]) =>
      (option === "reasoningEffort" && value === profile.effort) ||
      (profile.provider === "claude" && ((option === "effort" && value === profile.effort) ||
        (option === "fastMode" && value === false))) ||
      (profile.provider === "codex" && option === "serviceTier" && value === "default"));
}

export function verifiedCliProfile(evidence: unknown, profile: CliProfile | CliEffectiveProfile): evidence is VerifiedProfile {
  const actual = cliRecord(evidence);
  return actual?.provider === profile.provider && actual.model === profile.model &&
    actual.effort === profile.effort && actual.speed === "standard" &&
    (!("permissionMode" in profile) || actual.permissionMode === profile.permissionMode);
}

function routingSettings(profile: CliProfile & { readonly speed: "standard" | "fast" }): RuntimeRoutingSettings {
  return { runtime: "cli-ssh", model: `${profile.provider}/${profile.model}`, effort: profile.effort, speed: profile.speed };
}

function reportedRoutingSettings(evidence: unknown): ReportedRoutingSettings | undefined {
  const reported = cliRecord(evidence);
  const token = (value: unknown) => typeof value === "string" && /^[\w.-]{1,100}$/.test(value) &&
    value !== "default" && value !== "unknown" ? value : null;
  const provider = token(reported?.provider);
  const model = token(reported?.model);
  const effort = token(reported?.effort);
  const speed = token(reported?.speed);
  if (provider || model || effort || speed) {
    return { runtime: "cli-ssh", model: provider && model ? `${provider}/${model}` : model, effort, speed,
      ...(provider && !model && { provider }) };
  }
}

function permissionMode(provider: CliProfile["provider"], role: AgentReportRole): CliPermissionMode {
  if (provider === "claude") return role === "review" ? "plan" : "acceptEdits";
  return role === "review" ? "read-only" : "workspace-write";
}

export function cliRunReference(identity: string, launchKey: string): string {
  return hash([identity, launchKey]);
}

export function cliPermissionFor(provider: CliProfile["provider"], value: unknown): value is CliPermissionMode {
  return provider === "claude" ? value === "plan" || value === "acceptEdits" : value === "read-only" || value === "workspace-write";
}

export function cliCommand(expected: CliEffectiveProfile, prompt: string, resume: boolean, reporting?: RuntimeStart["reporting"]): CliCommand {
  if (!prompt.trim() || prompt.includes("\0") || /\p{Cs}/u.test(prompt)) throw new RuntimeError("refused");
  let stdin = prompt;
  if (reporting) {
    const url = URL.parse(reporting.url);
    const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (!reporting.token || prompt.includes(reporting.token) || !url || url.pathname !== REPORT_PATH ||
        url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
      throw new RuntimeError("refused");
    }
    stdin += `\n\nSubmit the report using this command after setting REPORT_FILE to the JSON path:\n${REPORT_RELAY}`;
  }
  if (Buffer.byteLength(stdin) > 128 * 1024) throw new RuntimeError("refused");
  const { model, effort, provider, permissionMode } = expected;
  if (provider === "claude") {
    return {
      executable: "claude",
      args: ["--print", "--output-format", "stream-json", "--verbose", "--model", model, "--effort", effort,
        "--permission-mode", permissionMode, "--permission-prompts", "none",
        ...(resume ? ["--resume", null] : [])],
      env: { CLAUDE_CODE_DISABLE_FAST_MODE: "1" },
      stdin,
      expected,
    };
  }
  return {
    executable: "codex",
    args: ["--ask-for-approval", "never", "exec", "--json", "--model", model, "--sandbox", permissionMode,
      "-c", `model_reasoning_effort="${effort}"`, "-c", 'service_tier="default"', "-c", "sandbox_workspace_write.network_access=false",
      ...(resume ? ["resume", null] : []), "-"],
    stdin,
    expected,
  };
}

export class CliSshRuntime implements AgentRuntime {
  readonly #host: CliHost;
  readonly #transport: CliSshTransport;
  readonly #readReport: ReportReader;
  readonly #context: CliRuntimeContext;

  constructor(host: CliHost, transport: CliSshTransport, readReport: ReportReader, context: CliRuntimeContext) {
    this.#host = host;
    this.#transport = transport;
    this.#readReport = readReport;
    this.#context = context;
  }

  #handle(launchKey: string): RuntimeHandle {
    if (!CLI_LAUNCH_KEY.test(launchKey)) throw new RuntimeError("permanent");
    return { launchKey, reference: cliRunReference(this.#host.identity, launchKey) };
  }

  #checkHandle(handle: RuntimeHandle): void {
    if (this.#handle(handle.launchKey).reference !== handle.reference) throw new RuntimeError("permanent");
  }

  async #exchange(request: CliSshRequest, signal?: AbortSignal, reporting?: RuntimeStart["reporting"]) {
    let envelope: unknown;
    try {
      signal?.throwIfAborted();
      // Lookup can bind an unused host after a crash between the outbox claim and the first start.
      const bind = request.operation === "start" || request.operation === "lookup";
      if (request.operation !== "health" && this.#context.identity(bind) !== this.#host.identity) {
        throw new RuntimeError("unclear");
      }
      envelope = await this.#transport.exchange(this.#host, request, reporting, signal);
      signal?.throwIfAborted();
    } catch {
      // Transport errors may contain raw input, CLI output, or credentials.
      throw new RuntimeError("unclear");
    }
    const reply = cliRecord(envelope);
    if (!reply || reply.identity !== this.#host.identity) throw new RuntimeError("unclear");
    if (reply.kind === "refused" || reply.kind === "permanent" || reply.kind === "resume-unavailable") {
      if (!("handle" in request) || reply.reference !== request.handle.reference ||
          ("dedupeKey" in request && reply.dedupeKey !== request.dedupeKey)) throw new RuntimeError("unclear");
      const retainedStartRefusal = reply.retained === true &&
        (request.operation === "lookup" || request.operation === "start" || request.operation === "recover");
      const provisionerRequired = reply.kind === "permanent" && reply.reason === "codex-session-provisioner-required" &&
        (request.operation === "start" || request.operation === "recover") && !("resume" in request) &&
        this.#host.profile.provider === "codex";
      throw new RuntimeError(reply.kind === "refused" ? "refused" : "permanent", {
        retainedStartRefusal, reason: reply.kind === "resume-unavailable" ? "resume-unavailable"
          : provisionerRequired ? "codex-session-provisioner-required" : undefined,
      });
    }
    return reply;
  }

  #expected(launchKey: string): CliEffectiveProfile {
    const role = this.#context.role(launchKey);
    if (role === undefined) throw new RuntimeError("unclear");
    return { ...this.#host.profile, speed: "standard", permissionMode: permissionMode(this.#host.profile.provider, role) };
  }

  #verifiedDispatch(dispatch: Record<string, unknown> | undefined, handle: RuntimeHandle) {
    const { dedupeKey, effective } = dispatch ?? {};
    if (typeof dedupeKey === "string" && CLI_LAUNCH_KEY.test(dedupeKey) &&
        verifiedCliProfile(effective, this.#expected(handle.launchKey))) return { dedupeKey, effective };
  }

  async #enableRelay(handle: RuntimeHandle, dedupeKey: string, signal?: AbortSignal, reporting?: RuntimeStart["reporting"]) {
    try {
      reporting ??= this.#context.reporting(handle.launchKey);
      if (!reporting) return;
      const reply = await this.#exchange({ operation: "enable-relay", handle, dedupeKey }, signal, reporting);
      if ((reply.kind === "relay-open" || reply.kind === "relay-closed") && reply.reference === handle.reference &&
          reply.dedupeKey === dedupeKey) return;
    } catch {
      // Relay delivery follows dispatch acceptance. Even a definite relay refusal leaves the dispatch to reconcile.
    }
    throw new RuntimeError("unclear");
  }

  async #cancelUnverified(handle: RuntimeHandle, signal?: AbortSignal, conflictingSettings?: ReportedRoutingSettings): Promise<never> {
    // The dispatch may already be running. Reconcile its journal even if the stop request fails.
    await this.cancel(handle, signal).catch(() => undefined);
    throw new RuntimeError("unclear", conflictingSettings && { settingsConflict: { handle, effective: conflictingSettings } });
  }

  async #verifiedObservation(reply: Record<string, unknown>, handle: RuntimeHandle, operation: "start" | "recover" | "lookup" | "status",
    signal?: AbortSignal, reporting?: RuntimeStart["reporting"]): Promise<RuntimeObservation> {
    const observation = this.#observation(reply, handle);
    const dispatch = cliRecord(reply.dispatch);
    if (operation !== "status" && dispatch?.dedupeKey !== handle.launchKey) throw new RuntimeError("unclear");
    const original = this.#verifiedDispatch(dispatch, handle);
    const current = operation === "lookup" && Object.hasOwn(reply, "currentDispatch") ? cliRecord(reply.currentDispatch) : dispatch;
    const verified = current === dispatch ? original : original && this.#verifiedDispatch(current, handle);
    if (verified !== undefined) {
      const { dedupeKey, effective } = verified;
      if (!TERMINAL.has(observation.status)) await this.#enableRelay(handle, dedupeKey, signal, reporting);
      if (dedupeKey === handle.launchKey && observation.status !== "queued" && observation.status !== "gone") {
        return { ...observation, effective: routingSettings(effective) };
      }
      return observation;
    }
    const unverified = original === undefined ? dispatch : current;
    const conflictingSettings = unverified?.dedupeKey === handle.launchKey && observation.status !== "queued" && observation.status !== "gone"
      ? reportedRoutingSettings(unverified.effective) : undefined;
    if (observation.status === "queued" && current === undefined) throw new RuntimeError("unclear");
    if (!TERMINAL.has(observation.status)) return this.#cancelUnverified(handle, signal, conflictingSettings);
    if (operation === "start" || operation === "recover") {
      throw new RuntimeError("unclear", conflictingSettings && { settingsConflict: { handle, effective: conflictingSettings } });
    }
    return { id: observation.id, status: "errored", ...(conflictingSettings && { conflictingSettings }) };
  }

  #observation(reply: Record<string, unknown>, handle: RuntimeHandle): RuntimeObservation {
    const run = cliRecord(reply.run);
    if (reply.kind !== "run" || !run || run.launchKey !== handle.launchKey || run.reference !== handle.reference ||
        typeof run.revision !== "string" || !CLI_ID.test(run.revision)) throw new RuntimeError("unclear");
    const status = run.status;
    const id = hash([handle.reference, run.revision]);
    if (status === "queued" || status === "running") return { id, status };
    if ((status === "idle" || status === "errored" || status === "gone") && run.workerStopped === true) {
      return { id, status, ...(status === "gone" && { goneConfirmed: true }) };
    }
    throw new RuntimeError("unclear");
  }

  async #start(operation: "start" | "recover", request: RuntimeStart, signal?: AbortSignal) {
    const { launchKey, model, reporting, resume, worktree } = request;
    const project = request.project.toLowerCase();
    const { projects, profile } = this.#host;
    if (!Object.hasOwn(projects, project) || (model && !profileMatches(model, profile))) throw new RuntimeError("permanent");
    const handle = this.#handle(launchKey);
    let target: CliStartTarget;
    if (resume) {
      try {
        this.#checkHandle(resume);
      } catch {
        throw new RuntimeError("permanent", { reason: "resume-unavailable" });
      }
      if (resume.reference === handle.reference || worktree) throw new RuntimeError("permanent");
      target = { resume };
    } else {
      if (!worktree || !safeCliRef(worktree.base) ||
          (worktree.branch !== undefined && (worktree.branch === "HEAD" || !safeCliRef(worktree.branch)))) {
        throw new RuntimeError("permanent");
      }
      target = { worktree };
    }
    const invocation = cliCommand(this.#expected(launchKey), request.prompt, resume !== undefined, reporting);
    const reply = await this.#exchange({ operation, handle, project, repository: projects[project], command: invocation, ...target }, signal);
    if (operation === "recover" && reply.kind === "not-pending" && reply.reference === handle.reference) return;
    const { effective } = await this.#verifiedObservation(reply, handle, operation, signal, reporting);
    return { handle, effective };
  }

  async startObserved(request: RuntimeStart, signal?: AbortSignal): Promise<RuntimeStartResult> {
    const result = await this.#start("start", request, signal);
    if (!result) throw new RuntimeError("unclear");
    return result;
  }

  async start(request: RuntimeStart, signal?: AbortSignal): Promise<RuntimeHandle> {
    return (await this.startObserved(request, signal)).handle;
  }

  routingProfile(project: string, model: RuntimeStart["model"]): RuntimeRoutingSettings | undefined {
    const { projects, profile } = this.#host;
    if (Object.hasOwn(projects, project.toLowerCase()) && (model === undefined || profileMatches(model, profile))) {
      return routingSettings({ ...profile, speed: "standard" });
    }
  }

  async recoverPendingStart(request: RuntimeStart, signal?: AbortSignal) {
    return (await this.#start("recover", request, signal))?.handle;
  }

  async status(handle: RuntimeHandle, signal?: AbortSignal, check?: RuntimeStatusCheck): Promise<RuntimeObservation> {
    this.#checkHandle(handle);
    const operation = check === "recovery" ? "lookup" : "status";
    return this.#verifiedObservation(await this.#exchange({ operation, handle }, signal), handle, operation, signal);
  }

  async list(launchKey: string, signal?: AbortSignal) {
    const handle = this.#handle(launchKey);
    const reply = await this.#exchange({ operation: "lookup", handle }, signal);
    if (reply.kind === "absent" && reply.reference === handle.reference) return [];
    return [{ handle, observation: await this.#verifiedObservation(reply, handle, "lookup", signal) }];
  }

  async send(handle: RuntimeHandle, message: string, dedupeKey: string, signal?: AbortSignal, reporting?: RuntimeStart["reporting"]) {
    await this.#send("send", handle, message, dedupeKey, signal, reporting);
  }

  async recoverPendingReminder(handle: RuntimeHandle, message: string, dedupeKey: string, signal?: AbortSignal,
    reporting?: RuntimeStart["reporting"]): Promise<boolean> {
    return this.#send("recover-reminder", handle, message, dedupeKey, signal, reporting);
  }

  async #send(operation: "send" | "recover-reminder", handle: RuntimeHandle, message: string, dedupeKey: string,
    signal?: AbortSignal, reporting?: RuntimeStart["reporting"]): Promise<boolean> {
    this.#checkHandle(handle);
    if (!CLI_LAUNCH_KEY.test(dedupeKey)) throw new RuntimeError("permanent");
    const invocation = cliCommand(this.#expected(handle.launchKey), message, true, reporting);
    const reply = await this.#exchange({ operation, handle, dedupeKey, command: invocation }, signal);
    if (operation === "recover-reminder" && reply.kind === "not-pending" &&
        reply.reference === handle.reference && reply.dedupeKey === dedupeKey) return false;
    if (reply.kind !== "sent" || reply.reference !== handle.reference || reply.dedupeKey !== dedupeKey) throw new RuntimeError("unclear");
    await this.#verifySend(reply, handle, dedupeKey, signal, reporting);
    return true;
  }

  async #verifySend(reply: Record<string, unknown>, handle: RuntimeHandle, dedupeKey: string, signal?: AbortSignal,
    reporting?: RuntimeStart["reporting"]) {
    if (this.#verifiedDispatch(cliRecord(reply.dispatch), handle)?.dedupeKey !== dedupeKey) return this.#cancelUnverified(handle, signal);
    await this.#enableRelay(handle, dedupeKey, signal, reporting);
  }

  async wasSent(handle: RuntimeHandle, dedupeKey: string, signal?: AbortSignal) {
    this.#checkHandle(handle);
    if (!CLI_LAUNCH_KEY.test(dedupeKey)) throw new RuntimeError("permanent");
    const reply = await this.#exchange({ operation: "was-sent", handle, dedupeKey }, signal);
    if (reply.reference !== handle.reference || reply.dedupeKey !== dedupeKey ||
        (reply.kind !== "sent" && reply.kind !== "absent")) throw new RuntimeError("unclear");
    if (reply.kind === "absent") return false;
    await this.#verifySend(reply, handle, dedupeKey, signal);
    return true;
  }

  async cancel(handle: RuntimeHandle, signal?: AbortSignal) {
    this.#checkHandle(handle);
    const reply = await this.#exchange({ operation: "cancel", handle }, signal);
    if (reply.kind !== "run") throw new RuntimeError("unclear");
    const run = cliRecord(reply.run);
    if (run?.reference !== handle.reference || run.launchKey !== handle.launchKey) throw new RuntimeError("unclear");
    if (typeof run.status !== "string" || !TERMINAL.has(run.status) || run.workerStopped !== true) {
      return { workerProcess: "unchecked", backgroundProcesses: "unchecked" } as const;
    }
    this.#observation(reply, handle);
    return { workerProcess: "stopped", backgroundProcesses: "unchecked" } as const;
  }

  async result(handle: RuntimeHandle) {
    this.#checkHandle(handle);
    try {
      return this.#readReport(handle.launchKey);
    } catch {
      throw new RuntimeError("unclear");
    }
  }

  async health(signal?: AbortSignal): Promise<RuntimeHealth> {
    try {
      const pinned = this.#context.identity(false);
      if (pinned !== null && pinned !== this.#host.identity) {
        return { available: false, warning: "identity_changed", identityState: "mismatch" } as const;
      }
      const reply = await this.#exchange({ operation: "health" }, signal);
      return { available: reply.kind === "ready" && verifiedCliProfile(reply.effective, this.#host.profile),
        cancelConfirmation: reply.cancelConfirmation === true ? "configured" : "unchecked",
        ...(pinned && reply.kind === "ready" && { identityState: "paired" as const }) };
    } catch {
      return { available: false };
    }
  }
}
