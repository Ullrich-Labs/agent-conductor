import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { cliRecord } from "../cli-config.ts";
import { cliPermissionFor, verifiedCliProfile, type CliEffectiveProfile } from "../cli-ssh.ts";
import { bindProvisionedCodex, launchSeal, type LaunchVerifier, type SealedLaunch, type TrustedLaunch } from "./launch.ts";
import { offlineProbe, type OfflineProtocol } from "./native-process.ts";
import { copyNativeHistory, nativeHistory, NATIVE_UUID, readNativeStore, recordNativeStore, reserveNativeStore,
  sameNativeStore } from "./native-store.ts";
import { REHEARSAL_PROMPT, REHEARSAL_PROVIDER } from "./rehearsal-transport.ts";

type Fields = Record<string, unknown>;
type OfflineEvidence = Pick<CliEffectiveProfile, "provider"> & Partial<Omit<CliEffectiveProfile, "provider">> & { readonly session?: string };
type Attestation = NonNullable<Awaited<ReturnType<LaunchVerifier>>>;
const HOME = "/cli-home";
const CWD = "/work";

function codexInvocation(launch: SealedLaunch) {
  const model = launch.args[11];
  const mode = launch.args[13];
  const effort = /^model_reasoning_effort="([a-z]+)"$/.exec(launch.args[15] ?? "")?.[1];
  if (!model || !effort || !cliPermissionFor("codex", mode)) return;
  const overrides = [
    "-c", `model=${JSON.stringify(model)}`, "-c", `sandbox_mode=${JSON.stringify(mode)}`, "-c", 'approval_policy="never"',
    "-c", `model_reasoning_effort="${effort}"`, "-c", 'service_tier="default"', "-c", "sandbox_workspace_write.network_access=false",
  ];
  const expected = [
    "--ask-for-approval", "never", "exec", "--ignore-rules", "--disable", "hooks", "--skip-git-repo-check", "--add-dir", "/work",
    "--json", "--model", model, "--sandbox", mode, ...overrides.slice(6), ...(launch.session ? ["resume", launch.session] : []), "-",
  ];
  if (expected.length !== launch.args.length || !expected.every((arg, i) => arg === launch.args[i])) return;
  const effective = { provider: "codex", model, effort, permissionMode: mode, speed: "standard" } as const;
  return { args: ["app-server", "--stdio", "--disable", "hooks", ...overrides], effective };
}

function notification(message: Fields): boolean {
  return typeof message.method === "string" && !Object.hasOwn(message, "id") &&
    !Object.hasOwn(message, "result") && !Object.hasOwn(message, "error");
}

function codexRpc(protocol: OfflineProtocol, notify?: (message: Fields) => void) {
  let nextId = 0;
  return async (method: string, params: object): Promise<Fields> => {
    const id = ++nextId;
    protocol.send({ jsonrpc: "2.0", id, method, params });
    for (let reply = await protocol.receive(); reply; reply = await protocol.receive()) {
      if (notification(reply)) {
        notify?.(reply);
        continue;
      }
      const result = cliRecord(reply.result);
      if (reply.id === id && (reply.jsonrpc === undefined || reply.jsonrpc === "2.0") &&
          reply.method === undefined && reply.error === undefined && result) return result;
      break;
    }
    throw new Error("Invalid native Codex reply.");
  };
}

function codexResolved(config: Fields | undefined, expected: CliEffectiveProfile): boolean {
  return config?.model === expected.model && config.model_reasoning_effort === expected.effort &&
    config.service_tier === "default" && config.sandbox_mode === expected.permissionMode &&
    config.approval_policy === "never" && (config.profile === null || config.profile === undefined) &&
    cliRecord(config.sandbox_workspace_write)?.network_access === false;
}

function nativeThread(value: unknown, expected?: string) {
  const thread = cliRecord(value);
  const id = thread?.id;
  const path = thread?.path;
  if (typeof id !== "string" || (expected && id !== expected) || thread?.cwd !== CWD ||
      typeof path !== "string" || !path.startsWith(HOME + "/")) return;
  const history = path.slice(HOME.length + 1);
  if (nativeHistory(history, id)) return { id, history };
}

type Rehearsal = { socket: string; requested: Promise<unknown>; disconnected: Promise<void>; signal: AbortSignal };

async function codexProbe(launch: SealedLaunch, state: string, signal: AbortSignal, rehearsal?: Rehearsal) {
  const invocation = codexInvocation(launch);
  if (!invocation || (launch.session && !NATIVE_UUID.test(launch.session))) return;
  return offlineProbe(launch, invocation.args, state, signal, async (protocol) => {
    let interrupted: string | undefined;
    function observe(message: Fields) {
      const params = cliRecord(message.params);
      const turn = cliRecord(params?.turn);
      if (message.method === "turn/completed" && params?.threadId === launch.session &&
          turn?.status === "interrupted" && typeof turn.id === "string") interrupted = turn.id;
    }
    const call = codexRpc(protocol, rehearsal && observe);
    const init = await call("initialize", {
      clientInfo: { name: "offline-verifier", version: "1" }, capabilities: { experimentalApi: true },
    });
    if (typeof init.userAgent !== "string" || !/^offline-verifier\/0\.174\.0(?: |$)/.test(init.userAgent) || init.codexHome !== HOME) {
      throw new Error("Unsupported native Codex protocol.");
    }
    protocol.send({ jsonrpc: "2.0", method: "initialized" });
    const { effective } = invocation;
    const read = await call("config/read", { cwd: CWD, includeLayers: false });
    const config = cliRecord(read.config);
    if (!codexResolved(config, effective) || (rehearsal && config?.model_provider !== REHEARSAL_PROVIDER)) {
      throw new Error("Unverified Codex configuration.");
    }
    let storedPath: string | undefined;
    if (launch.session) {
      const existing = await call("thread/read", { threadId: launch.session, includeTurns: false });
      storedPath = nativeThread(existing.thread, launch.session)?.history;
      if (!storedPath || storedPath !== launch.nativeStore?.history) throw new Error("Unverified Codex session.");
    }
    const resolved = launch.session
      ? await call("thread/resume", { threadId: launch.session, cwd: CWD, ...(rehearsal && { modelProvider: REHEARSAL_PROVIDER }),
        config: { model_reasoning_effort: effective.effort } })
      : await call("thread/start", { cwd: CWD, ephemeral: false });
    const selected = nativeThread(resolved.thread, launch.session);
    const sandbox = cliRecord(resolved.sandbox);
    const sandboxType = effective.permissionMode === "read-only" ? "readOnly" : "workspaceWrite";
    if (!selected || (storedPath && selected.history !== storedPath) || resolved.cwd !== CWD ||
        resolved.model !== effective.model || resolved.reasoningEffort !== effective.effort || resolved.serviceTier !== "default" ||
        resolved.approvalPolicy !== "never" || sandbox?.type !== sandboxType ||
        (sandboxType === "workspaceWrite" ? sandbox.networkAccess !== false : sandbox.networkAccess === true)) {
      throw new Error("Unverified Codex session profile.");
    }
    if (!launch.session) {
      // Codex 0.174 lazily creates the rollout. Naming the empty thread persists it without a model turn.
      await call("thread/name/set", { threadId: selected.id, name: "Runner session" });
    }
    if (rehearsal) {
      if (!launch.session || resolved.modelProvider !== REHEARSAL_PROVIDER) throw new Error("Unverified rehearsal provider.");
      const started = await call("turn/start", { threadId: selected.id,
        input: [{ type: "text", text: REHEARSAL_PROMPT, text_elements: [] }] });
      const turn = cliRecord(started.turn);
      if (typeof turn?.id !== "string" || turn.status !== "inProgress") throw new Error("Unverified rehearsal turn.");
      await untilRehearsal(rehearsal.requested, rehearsal.signal);
      await call("turn/interrupt", { threadId: selected.id, turnId: turn.id });
      while (interrupted !== turn.id) {
        const message = await protocol.receive();
        if (!message || !notification(message)) throw new Error("Unconfirmed Codex interruption.");
        observe(message);
      }
      await untilRehearsal(rehearsal.disconnected, rehearsal.signal);
    }
    // The local app-server can retain background tasks after EOF. Drain trailing frames and reap it.
    protocol.endInput(150);
    for (let extra = await protocol.receive(); extra; extra = await protocol.receive()) {
      if (!notification(extra)) throw new Error("Conflicting Codex replies.");
    }
    return { session: selected.id, history: selected.history, effective };
  }, rehearsal?.socket);
}

async function untilRehearsal<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    return await Promise.race([result, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    })]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function rehearseNativeCodex(launch: TrustedLaunch, copy: string, rehearsal: Rehearsal, signal: AbortSignal) {
  if (!launch.nativeStore || launchSeal(launch) !== launch.seal) return;
  copyNativeHistory(launch.nativeStore, copy);
  return codexProbe(launch, copy, signal, rehearsal);
}

async function claudeProbe(launch: TrustedLaunch, signal: AbortSignal): Promise<OfflineEvidence | undefined> {
  if (!NATIVE_UUID.test(launch.session)) return;
  const args = [...launch.args, "--input-format", "stream-json"];
  return offlineProbe(launch, args, undefined, signal, async (protocol) => {
    const requestId = "offline-init";
    protocol.send({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } });
    protocol.endInput();
    let response: Fields | undefined;
    let session: string | undefined;
    for (let message = await protocol.receive(); message; message = await protocol.receive()) {
      if (message.type === "system" && message.subtype === "ui_invalidate") {
        if (message.session_id !== launch.session) throw new Error("Conflicting Claude session.");
        session = launch.session;
      }
      if (message.type !== "control_response") continue;
      const frame = cliRecord(message.response);
      if (response || frame?.request_id !== requestId || frame.subtype !== "success") throw new Error("Conflicting Claude replies.");
      response = cliRecord(frame.response);
      if (response?.claude_code_version !== "2.1.339") throw new Error("Unsupported native Claude protocol.");
    }
    if (!response) return;
    const permission = response.current_permission_mode;
    return { provider: "claude", ...(session && { session }),
      ...(cliPermissionFor("claude", permission) && { permissionMode: permission }),
      ...(response.fast_mode_state === "off" && { speed: "standard" }),
    };
  });
}

export async function inspectNativeLaunch(launch: TrustedLaunch, signal: AbortSignal,
  codexState?: string): Promise<OfflineEvidence | undefined> {
  try {
    if (launchSeal(launch) !== launch.seal) return;
    if (launch.provider === "claude") return await claudeProbe(launch, signal);
    if (!codexState || !launch.nativeStore) return;
    const store = readNativeStore(codexState, launch, launch.session);
    if (!sameNativeStore(launch.nativeStore, store)) return;
    const copy = mkdtempSync(join(dirname(store.path), "verify-"));
    try {
      copyNativeHistory(store, copy);
      const result = await codexProbe(launch, copy, signal);
      if (result) return { ...result.effective, session: result.session };
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  } catch {
    return;
  }
}

export function nativeLaunchVerifier(codexState?: string): LaunchVerifier {
  return async (launch, signal) => {
    if (launch.provider !== "codex") return;
    const observed = await inspectNativeLaunch(launch, signal, codexState);
    if (!observed || observed.session !== launch.session || !observed.model || !observed.effort ||
        observed.speed !== "standard" || !observed.permissionMode) return;
    const { session, provider, model, effort, permissionMode, speed } = observed;
    return { session, effective: { provider, model, effort, permissionMode, speed }, seal: launch.seal };
  };
}

/** Create an empty thread in a private slot derived from the runner state and the sealed turn. */
export async function provisionCodexSession(draft: SealedLaunch, state: string, signal: AbortSignal):
Promise<{ launch: TrustedLaunch; attestation: Attestation } | undefined> {
  if (draft.provider !== "codex" || draft.session || signal.aborted) return;
  let slot: string;
  try {
    slot = reserveNativeStore(state, draft);
  } catch {
    return;
  }
  let retained = false;
  try {
    const scratch = mkdtempSync(join(slot, "provision-"));
    const created = await codexProbe(draft, scratch, signal);
    if (!created) return;
    const store = recordNativeStore(slot, draft, scratch, created.history, created.session);
    rmSync(scratch, { recursive: true, force: true });
    const launch = bindProvisionedCodex(draft, store);
    const attestation = await nativeLaunchVerifier(state)(launch, signal);
    if (!attestation || !verifiedCliProfile(attestation.effective, created.effective)) return;
    retained = true;
    return { launch, attestation };
  } catch {
    return;
  } finally {
    if (!retained) rmSync(slot, { recursive: true, force: true });
  }
}
