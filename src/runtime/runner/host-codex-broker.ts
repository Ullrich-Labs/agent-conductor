import type { ServerResponse } from "node:http";
import { cliRecord } from "../cli-config.ts";
import { fixedCodexTrialResponse } from "./approved-codex-rehearsal.ts";
import type { pinCodexProvider, ProviderReply } from "./pinned-codex-provider.ts";
import { rehearsalReceiver, type AcceptedRehearsalRequest } from "./rehearsal-request.ts";

interface HostCodexLogin {
  readonly bearer: string;
  readonly account: string;
  readonly expiresAt: number;
  readonly refreshToken?: string;
}

function credentialJson(value: string | Uint8Array, message: string): unknown {
  try {
    return JSON.parse(typeof value === "string" ? value : new TextDecoder("utf-8", { fatal: true }).decode(value));
  }
  catch { throw new Error(message); }
}

function subscriptionAuth(value: string | Uint8Array, account: string) {
  const auth = cliRecord(credentialJson(value, "Invalid Codex subscription login JSON."));
  const tokens = cliRecord(auth?.tokens);
  if (auth?.auth_mode !== "chatgpt" || tokens?.account_id !== account || !account) {
    throw new Error("Unsupported Codex subscription login.");
  }
  return { auth, tokens };
}

export function readHostCodexLogin(value: string | Uint8Array, account: string, allowRefresh: boolean): HostCodexLogin {
  const { tokens } = subscriptionAuth(value, account);
  return codexLease(tokens.access_token, account, allowRefresh ? tokens.refresh_token : undefined);
}

type RefreshRecovery = { beginRefresh(): void; finishRefresh(): void };
type RefreshWriteback = { begin(): void; persist(reply: unknown): HostCodexLogin };

/** Read one broker-owned login and bind refresh write-back to that same private file. */
export function openHostCodexLogin(file: {
  readLogin(): Buffer;
  replaceLogin(previous: Buffer, updated: string): void;
}, account: string, allowRefresh: boolean, recovery?: RefreshRecovery): { login: HostCodexLogin; writeback?: RefreshWriteback } {
  let previous = file.readLogin();
  const { auth, tokens } = subscriptionAuth(previous, account);
  const login = codexLease(tokens.access_token, account, allowRefresh ? tokens.refresh_token : undefined);
  if (!allowRefresh) return { login };
  if (!recovery) throw new Error("Codex refresh requires a durable recovery record.");
  const { beginRefresh, finishRefresh } = recovery;
  function save(updated: Record<string, unknown>) {
    const next = JSON.stringify({ ...auth, tokens: updated });
    file.replaceLogin(previous, next);
    previous = Buffer.from(next);
  }
  function persist(reply: unknown) {
    const value = cliRecord(reply);
    const renewal = value?.refresh_token === undefined ? login.refreshToken : value.refresh_token;
    if (!credentialToken(renewal)) throw new Error("Invalid Codex refresh token response.");
    // The provider may already have invalidated the old grant even if its access lease is unusable.
    if (renewal !== login.refreshToken) save({ ...tokens, refresh_token: renewal });
    const idToken = value?.id_token;
    if (idToken !== undefined && !credentialToken(idToken)) throw new Error("Invalid Codex refresh token response.");
    const renewed = codexLease(value?.access_token, account, renewal);
    const { bearer } = renewed;
    const updated = { ...tokens, access_token: bearer, refresh_token: renewal, ...(idToken !== undefined && { id_token: idToken }) };
    save(updated);
    finishRefresh();
    return renewed;
  }
  return { login, writeback: { begin: beginRefresh, persist } };
}

function credentialToken(value: unknown): value is string {
  return typeof value === "string" && value.length <= 16_384 && /^[\x21-\x7e]+$/.test(value);
}

function codexLease(bearer: unknown, account: string, refreshToken?: unknown): HostCodexLogin {
  const jwt = typeof bearer === "string" && bearer.length <= 16_384 &&
    /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(bearer);
  if (!jwt || typeof bearer !== "string") throw new Error("Unsupported Codex access expiry.");
  const claims = cliRecord(credentialJson(Buffer.from(jwt[2], "base64url"), "Invalid Codex access claims JSON."));
  const exp = claims?.exp;
  const identity = cliRecord(claims?.["https:" + "//api.openai.com/auth"])?.chatgpt_account_id;
  // Expiry and identity are local checks. The provider validates the token itself.
  if (typeof exp !== "number" || !Number.isSafeInteger(exp) || !Number.isSafeInteger(exp * 1000) || identity !== account) {
    throw new Error("Unsupported Codex access claims.");
  }
  return { bearer, account, expiresAt: exp * 1000,
    ...(credentialToken(refreshToken) && { refreshToken }) };
}

export function hasCodexLoginTime(login: HostCodexLogin, now: number): boolean {
  return login.expiresAt >= now + 60_000;
}

async function readReply(reply: ProviderReply, contentType: RegExp, limit: number): Promise<string> {
  try {
    if (reply.statusCode !== 200 || !contentType.test(reply.headers["content-type"] ?? "")) {
      throw new Error("Provider refused the trial.");
    }
    let bytes = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of reply as AsyncIterable<Buffer>) {
      if ((bytes += chunk.length) > limit) throw new Error("Provider reply exceeds the limit.");
      chunks.push(chunk);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    reply.destroy();
  }
}

function confirmedReady(stream: string): boolean {
  let completed = false;
  for (const frame of stream.replaceAll("\r\n", "\n").split("\n\n")) {
    const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") continue;
    const event = cliRecord(JSON.parse(data));
    if (!event || completed || ["error", "response.failed", "response.incomplete"].includes(String(event.type))) return false;
    if (event.type !== "response.completed") continue;
    const response = cliRecord(event.response);
    if (response?.status !== "completed" || !Array.isArray(response.output)) return false;
    const output = response.output.map(cliRecord).filter((item) => item?.type !== "reasoning");
    const [message] = output;
    const content = Array.isArray(message?.content) && message.content.map(cliRecord);
    if (output.length !== 1 || message?.type !== "message" || message.role !== "assistant" ||
        !content || content.length !== 1 || content[0]?.type !== "output_text" || content[0].text !== "READY") return false;
    completed = true;
  }
  return completed;
}

function finish(res: ServerResponse, status: number): void {
  if (!res.destroyed) res.writeHead(status, { connection: "close" }).end();
}

/** Host-side peer of the sandbox's preconnected, process-attesting rehearsal bridge. */
export function createHostCodexBroker({ provider, login, writeback, signal, now = Date.now }: {
  readonly provider: Awaited<ReturnType<typeof pinCodexProvider>>;
  readonly login: HostCodexLogin;
  readonly writeback?: RefreshWriteback;
  readonly signal: AbortSignal;
  readonly now?: () => number;
}) {
  signal.throwIfAborted();
  if (!hasCodexLoginTime(login, now())) throw new Error("Codex login has less than 60 seconds remaining.");
  let lease: HostCodexLogin | undefined = login;
  let completed = false;
  let recoveryRequired = false;
  let request = Promise.resolve();
  async function forward({ evidence, payload, body }: AcceptedRehearsalRequest, res: ServerResponse) {
    let activeLogin = lease;
    lease = undefined;
    if (evidence.senderExecutable !== "native") return finish(res, 403);
    if (!activeLogin || signal.aborted) return finish(res, 410);
    const peer = new AbortController();
    res.once("close", () => peer.abort());
    const deadline = AbortSignal.any([signal, peer.signal, AbortSignal.timeout(45_000)]);
    try {
      if (!hasCodexLoginTime(activeLogin, now())) {
        if (!provider.refresh || !writeback || !activeLogin.refreshToken) return finish(res, 503);
        deadline.throwIfAborted();
        recoveryRequired = true;
        writeback.begin();
        // Once sent, settle rotation on the host even if the worker or launcher is cancelled.
        const renewal = await provider.refresh(activeLogin.refreshToken, AbortSignal.timeout(45_000));
        const value = credentialJson(await readReply(renewal, /^application\/json(?:\s*;.*)?$/i, 65_536),
          "Invalid Codex refresh JSON.");
        activeLogin = writeback.persist(value);
        recoveryRequired = false;
        if (!hasCodexLoginTime(activeLogin, now())) return finish(res, 503);
      }
      deadline.throwIfAborted();
      const reply = await provider.responses(payload, deadline, activeLogin.bearer);
      const stream = await readReply(reply, /^text\/event-stream(?:\s*;.*)?$/i, 256 * 1024);
      if (!confirmedReady(stream)) return finish(res, 502);
      deadline.throwIfAborted();
      // The worker receives locally constructed events. Upstream headers, errors and data never cross this socket.
      completed = true;
      const result = fixedCodexTrialResponse(body.model as string);
      res.writeHead(200, { "content-type": "text/event-stream", "content-length": Buffer.byteLength(result),
        "cache-control": "no-store", connection: "close" }).end(result);
    } catch {
      finish(res, signal.aborted ? 410 : 502);
    }
  }
  const server = rehearsalReceiver((accepted, res) => {
    request = forward(accepted, res);
    return request;
  }, undefined, 50_000);
  server.once("close", () => {
    lease = undefined;
    signal.removeEventListener("abort", stop);
  });
  function stop() {
    lease = undefined;
    server.close();
    server.closeAllConnections();
  }
  signal.addEventListener("abort", stop, { once: true });
  return { server, whenIdle: () => request, completed: () => completed, needsReconciliation: () => recoveryRequired };
}
