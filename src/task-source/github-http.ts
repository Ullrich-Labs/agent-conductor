import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { checkTransportError, type CheckOutcome } from "../connection-check.ts";

export const GITHUB_API = "https://api.github.com";
export const REQUEST_TIMEOUT_MS = 30_000;
const MAX_CREDENTIAL_LENGTH = 1024;

export class GitHubRequestError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`GitHub request failed (HTTP ${status})`);
    this.name = "GitHubRequestError";
    this.status = status;
  }
}

export class GitHubRateLimitError extends GitHubRequestError {
  readonly retryAt: number;

  constructor(status: number, retryAt: number) {
    super(status);
    this.name = "GitHubRateLimitError";
    this.message = `GitHub rate limit (HTTP ${status})`;
    this.retryAt = retryAt;
  }
}

export class GitHubCredentialUnavailable extends Error {
  constructor() { super("The GitHub connection is unavailable."); }
}

export class GitHubTransportError extends Error {
  readonly outcome: CheckOutcome;

  constructor(error: unknown) {
    super("GitHub transport failed");
    this.outcome = checkTransportError(error);
  }
}

export type WithBearer = (request: (bearer: string) => Promise<Response>) => Promise<Response>;

function authorization(bearer: string): string {
  if (typeof bearer !== "string" || bearer.length === 0 || bearer.length > MAX_CREDENTIAL_LENGTH ||
    /[^A-Za-z0-9._~+/=-]/.test(bearer)) throw new TypeError("Invalid GitHub credential");
  return `Bearer ${bearer}`;
}

export class GitHubDispatchCancelled extends Error {}

/** A fixture transport must connect, call stillEligible, then write once only if it returns true. */
export const SINGLE_SEND = Symbol("GitHub single-send fixture transport");
export type SingleSendTransport = typeof singleSendRequest & { [SINGLE_SEND]: true };

export interface GitHubHttpOptions {
  fetch?: typeof fetch;
  now?: () => number;
}

export interface GitHubHttpFixtureOptions extends GitHubHttpOptions {
  fetch: typeof fetch;
  singleSend?: SingleSendTransport;
}

export interface GitHubRequestOptions {
  singleSend?: true;
  stillEligible?: () => boolean;
  etag?: string;
  key?: string;
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class GitHubHttp {
  readonly #withBearer: WithBearer;
  readonly #fetch: typeof fetch;
  #singleSend: typeof singleSendRequest | undefined;
  readonly #now: () => number;
  #rateLimit: GitHubRateLimitError | null = null;

  constructor(bearer: string | WithBearer, options: GitHubHttpOptions) {
    if (typeof bearer === "function") this.#withBearer = bearer;
    else {
      authorization(bearer);
      this.#withBearer = (request) => request(bearer);
    }
    this.#fetch = options.fetch ?? globalThis.fetch;
    if (options.fetch === undefined) this.#singleSend = singleSendRequest;
    this.#now = options.now ?? Date.now;
  }

  static forFixture(bearer: string | WithBearer, options: GitHubHttpFixtureOptions): GitHubHttp {
    const client = new GitHubHttp(bearer, options);
    client.#singleSend = undefined;
    const injected = options.singleSend;
    if (typeof injected === "function" && injected[SINGLE_SEND] === true) {
      client.#singleSend = async (url, init, stillEligible) => {
        let checks = 0;
        let allowed = false;
        const response = await injected(url, init, () => {
          allowed = ++checks === 1 && !init.signal?.aborted && stillEligible();
          return allowed;
        });
        if (checks !== 1 || !allowed) {
          await discardBody(response);
          // A reply without an affirmative dispatch check leaves delivery unknown.
          throw new Error("Fixture write returned without a valid eligibility check");
        }
        return response;
      };
    }
    return client;
  }

  async request(url: URL, options: GitHubRequestOptions): Promise<Response> {
    options.signal?.throwIfAborted();
    if (this.#rateLimit !== null && this.#rateLimit.retryAt > this.#now()) throw this.#rateLimit;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    let response: Response;
    let sent = false;
    try {
      response = await this.#withBearer((bearer) => {
        options.signal?.throwIfAborted();
        const headers = new Headers({
          accept: "application/vnd.github+json",
          authorization: authorization(bearer),
          "user-agent": "Merge-Queue-Client",
          "x-github-api-version": "2022-11-28",
        });
        if (options.key !== undefined) headers.set("idempotency-key", options.key);
        if (options.etag !== undefined) headers.set("if-none-match", options.etag);
        if (options.body !== undefined) headers.set("content-type", "application/json");
        const init: RequestInit = {
          method: options.method ?? "GET",
          headers,
          body: JSON.stringify(options.body),
          redirect: "manual",
          signal: options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]),
        };
        if (!options.singleSend) return this.#fetch(url, init);
        init.signal?.throwIfAborted();
        if (sent || !this.#singleSend || !options.stillEligible) throw new GitHubDispatchCancelled();
        sent = true;
        return this.#singleSend(url, init, options.stillEligible);
      });
    } catch (error) {
      // Transport errors can echo headers. Never attach the original cause.
      if (error instanceof GitHubCredentialUnavailable || error instanceof GitHubDispatchCancelled) throw error;
      throw new GitHubTransportError(error);
    }
    if (response.status === 403 || response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
      const message = await readErrorText(response);
      if (response.status === 429 || retryAfter !== null || exhausted || /rate limit/i.test(message)) {
        const now = this.#now();
        const reset = epochSeconds(response.headers.get("x-ratelimit-reset"));
        const retryDate = retryAfter === null ? NaN : Date.parse(retryAfter);
        const retry = epochSeconds(retryAfter);
        const deadline = retry !== null ? now + retry : retryDate;
        const indicated = [deadline, exhausted ? reset : null].filter(
          (value): value is number => value !== null && Number.isFinite(value),
        );
        const retryAt = indicated.length === 0 ? now + 60_000 : Math.max(now, ...indicated);
        this.#rateLimit = new GitHubRateLimitError(response.status, retryAt);
        throw this.#rateLimit;
      }
    }
    return response;
  }
}

/** Node's request sends once. It neither follows redirects nor replays a 421 response. */
function singleSendRequest(url: URL, init: RequestInit, stillEligible: () => boolean): Promise<Response> {
  const secure = url.protocol === "https:";
  const send = secure ? httpsRequest : httpRequest;
  const headers = new Headers(init.headers);
  const body = typeof init.body === "string" ? init.body : undefined;
  headers.set("connection", "close");
  if (body !== undefined) headers.set("content-length", String(Buffer.byteLength(body)));
  return new Promise((resolve, reject) => {
    const request = send(url, {
      agent: false, method: init.method, headers: Object.fromEntries(headers), signal: init.signal ?? undefined,
    }, (message) => {
      try {
        const status = message.statusCode!;
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(message.headersDistinct)) {
          for (const header of value ?? []) responseHeaders.append(name, header);
        }
        const noBody = init.method === "HEAD" || status === 204 || status === 205 || status === 304;
        if (noBody) message.resume();
        resolve(new Response(noBody ? null : Readable.toWeb(message) as ReadableStream, {
          status, headers: responseHeaders,
        }));
      } catch (error) {
        message.destroy();
        reject(error);
      }
    });
    request.once("error", reject);
    request.once("socket", (socket) => {
      // Wait through connection setup before checking eligibility and flushing any HTTP bytes.
      socket.once(secure ? "secureConnect" : "connect", () => {
        try {
          init.signal?.throwIfAborted();
          if (!stillEligible()) throw new GitHubDispatchCancelled();
          request.end(body);
        } catch (error) {
          reject(error);
          request.destroy();
        }
      });
    });
  });
}

async function readErrorText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

export async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The status is known. A stream cleanup error must not change delivery or leak response data.
  }
}

function epochSeconds(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const ms = Number(value) * 1_000;
  return Number.isSafeInteger(ms) ? ms : null;
}
