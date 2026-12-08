import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readJson, RequestError } from "../../auth/http.ts";
import { cliRecord } from "../cli-config.ts";
import { openDirectPost } from "./relay-http.ts";

type FakeLease = { readonly bearer: string; readonly expiresAt: number };
export interface FakeCodexLogin {
  readonly current: () => FakeLease | undefined;
  /** Abort requests cancellation. Settle only after the refresh has stopped. */
  readonly refresh: (signal: AbortSignal) => Promise<FakeLease | undefined>;
}
export type CodexBrokerAudit =
  | { readonly outcome: "admitted"; readonly inputBytes: number }
  | { readonly outcome: "completed"; readonly outputBytes: number }
  | { readonly outcome: "budget-exhausted" | "busy" | "cancelled" | "denied" | "login-unavailable" |
      "refreshed" | "upstream-refused" | "upstream-failed" };

const MAX_BODY = 8192;
const MAX_INPUT = 4096;
const MAX_OUTPUT = 32 * 1024;
const MAX_EVENTS = 64;
const BODY_DEADLINE_MS = 2000;
const REFRESH_DEADLINE_MS = 1500;
const UPSTREAM_DEADLINE_MS = 8000;
const LOCAL_ROUTE = "/v1/responses";
const UPSTREAM_ROUTE = "/backend-api/codex/responses";
const DELTA = "response.output_text.delta";
const DONE = "response.completed";
const STREAM = "text/event-stream";
const refreshes = new WeakMap<FakeCodexLogin, { deadline: AbortSignal; attempt: Promise<FakeLease | undefined> }>();

function usable(access: FakeLease | undefined): access is FakeLease {
  return !!access && /^fixture-[a-f0-9]{32}$/.test(access.bearer) &&
    Number.isFinite(access.expiresAt) && access.expiresAt >= Date.now() + 60_000;
}

async function refreshFakeLogin(login: FakeCodexLogin, signal: AbortSignal, onAbort: () => void): Promise<FakeLease | undefined> {
  if (signal.aborted) return;
  const pending = refreshes.get(login);
  const deadline = pending?.deadline ?? AbortSignal.any([signal, AbortSignal.timeout(REFRESH_DEADLINE_MS)]);
  const attempt = pending?.attempt ?? login.refresh(deadline);
  if (!pending) refreshes.set(login, { deadline, attempt });
  const waiting = AbortSignal.any([signal, deadline]);
  if (waiting.aborted) onAbort();
  else waiting.addEventListener("abort", onAbort, { once: true });
  try {
    // Audit the abort promptly, but keep the slot until the refresh settles.
    const access = await attempt;
    return waiting.aborted ? undefined : access;
  } finally {
    waiting.removeEventListener("abort", onAbort);
    if (!pending) refreshes.delete(login);
  }
}

async function resolveFakeLogin(login: FakeCodexLogin, signal: AbortSignal, onAbort: () => void) {
  try {
    const current = login.current();
    if (usable(current)) return { access: current, refreshed: false };
    const access = await refreshFakeLogin(login, signal, onAbort);
    if (usable(access)) return { access, refreshed: true };
  } catch {
    return;
  }
}

async function readBrokerBody(req: IncomingMessage, signal: AbortSignal) {
  let timedOut = false;
  const cancel = () => req.destroy();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const timer = setTimeout(() => {
    timedOut = true;
    req.destroy();
  }, BODY_DEADLINE_MS);
  try {
    return await readJson(req, MAX_BODY);
  } catch (error) {
    if (timedOut) throw new RequestError(408);
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

function event(type: string, fields: Record<string, unknown> = {}): string {
  return "event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n";
}

async function projectResponse(reply: IncomingMessage, bearer: string): Promise<{ stream: string; outputBytes: number }> {
  if (reply.statusCode !== 200 || !/^text\/event-stream(?:\s*;\s*charset=utf-8)?$/i.test(reply.headers["content-type"] ?? "")) {
    throw new Error("Unrecognized fixture response.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of reply as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_OUTPUT) throw new Error("Fixture response too large.");
    chunks.push(chunk);
  }
  const frames = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)).replaceAll("\r\n", "\n").split("\n\n");
  if (frames.pop() !== "" || frames.length < 2 || frames.length > MAX_EVENTS) throw new Error("Invalid fixture response framing.");
  const text = frames.map((frame, index) => {
    const [header, data, ...rest] = frame.split("\n");
    const terminal = index === frames.length - 1;
    const expected = terminal ? DONE : DELTA;
    if (header !== "event: " + expected || !data?.startsWith("data: ") || rest.length) throw new Error("Unexpected fixture event.");
    const value = cliRecord(JSON.parse(data.slice(6)));
    if (value?.type === expected) {
      if (terminal && cliRecord(value.response)?.status === "completed") return "";
      if (!terminal && typeof value.delta === "string") return value.delta;
    }
    throw new Error("Invalid fixture event.");
  });
  const joined = text.join("");
  if (joined.includes(bearer)) throw new Error("Fixture response contained host authorization.");
  return { stream: text.slice(0, -1).map((delta) => event(DELTA, { delta })).join("") + event(DONE), outputBytes: Buffer.byteLength(joined) };
}

/** Offline only. This constructor has no production origin, account, or OAuth transport. */
export function createFakeCodexLoginBroker({
  upstreamPort, model, login, signal, audit,
}: {
  readonly upstreamPort: number;
  readonly model: string;
  readonly login: FakeCodexLogin;
  readonly signal: AbortSignal;
  readonly audit: (entry: CodexBrokerAudit) => void;
}) {
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535 || !/^[a-z0-9.-]{1,80}$/.test(model)) {
    throw new Error("Invalid Codex fixture configuration.");
  }
  const endpoint = ["http:", "", "127.0.0.1:" + upstreamPort + UPSTREAM_ROUTE].join("/");
  let pending = false;
  let spent = false;
  function record(entry: CodexBrokerAudit): boolean {
    try { audit(entry); return true; }
    catch { return false; }
  }
  function finish(res: ServerResponse, status: number, entry: CodexBrokerAudit, stream?: string): void {
    const audited = record(entry);
    if (res.destroyed) return;
    if (stream !== undefined && audited) {
      res.writeHead(status, { "content-type": STREAM, "cache-control": "no-store" }).end(stream);
    } else {
      res.writeHead(status === 200 ? 503 : status).end();
    }
  }
  const server = createServer({ requestTimeout: BODY_DEADLINE_MS, headersTimeout: BODY_DEADLINE_MS }, async (req, res) => {
    if (req.method !== "POST" || req.url !== LOCAL_ROUTE) {
      return finish(res, 404, { outcome: "denied" });
    }
    if (signal.aborted) {
      return finish(res, 410, { outcome: "cancelled" });
    }
    if (pending || spent) {
      return finish(res, 429, { outcome: pending ? "busy" : "budget-exhausted" });
    }
    pending = true;
    const peer = new AbortController();
    res.once("close", () => peer.abort());
    const active = AbortSignal.any([signal, peer.signal]);
    try {
      const body = await readBrokerBody(req, active);
      active.throwIfAborted();
      const { input } = body;
      const inputBytes = typeof input === "string" ? Buffer.byteLength(input) : 0;
      if (Object.keys(body).length !== 3 || body.model !== model || body.stream !== true ||
          !inputBytes || inputBytes > MAX_INPUT) throw new RequestError(400);
      const payload = JSON.stringify({ model, input, stream: true, store: false, max_output_tokens: 512, reasoning: { effort: "high" } });
      if (Buffer.byteLength(payload) > MAX_BODY) throw new RequestError(413);
      spent = true;
      if (!record({ outcome: "admitted", inputBytes })) return finish(res, 503, { outcome: "denied" });
      active.throwIfAborted();
      let refreshFailure: 410 | 503 | undefined;
      const resolved = await resolveFakeLogin(login, active, () => {
        refreshFailure = active.aborted ? 410 : 503;
        record({ outcome: active.aborted ? "cancelled" : "login-unavailable" });
      });
      if (refreshFailure !== undefined) {
        if (!res.destroyed) res.writeHead(refreshFailure).end();
        return;
      }
      active.throwIfAborted();
      if (!resolved || (resolved.refreshed && !record({ outcome: "refreshed" })) || !usable(resolved.access)) {
        return finish(res, 503, { outcome: "login-unavailable" });
      }
      const reply = await openDirectPost(endpoint, payload, resolved.access.bearer,
        AbortSignal.any([active, AbortSignal.timeout(UPSTREAM_DEADLINE_MS)]), STREAM);
      try {
        active.throwIfAborted();
        if (reply.statusCode !== 200) {
          return finish(res, 502, { outcome: "upstream-refused" });
        }
        const output = await projectResponse(reply, resolved.access.bearer);
        active.throwIfAborted();
        finish(res, 200, { outcome: "completed", outputBytes: output.outputBytes }, output.stream);
      } finally {
        reply.destroy();
      }
    } catch (error) {
      if (error instanceof RequestError) {
        finish(res, error.status, { outcome: "denied" });
      } else {
        finish(res, active.aborted ? 410 : 502, { outcome: active.aborted ? "cancelled" : "upstream-failed" });
      }
    } finally {
      pending = false;
    }
  });
  server.on("connect", (_req, socket) => socket.destroy());
  server.on("upgrade", (_req, socket) => socket.destroy());
  server.maxConnections = 4;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(BODY_DEADLINE_MS + REFRESH_DEADLINE_MS + UPSTREAM_DEADLINE_MS + 1000, (socket) => socket.destroy());
  return server;
}
