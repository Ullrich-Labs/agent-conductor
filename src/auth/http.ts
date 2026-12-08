import type { IncomingMessage, ServerResponse } from "node:http";
import { listAccounts } from "../db/auth.ts";
import { type Db } from "../db/connection.ts";
import { validName, validPassword, validPasswordInput } from "./password.ts";
import { createSessions, permits, ROLES, SESSION_MS, type Identity, type Role } from "./session.ts";

const SESSION_PATH = "/api/auth/session";
const PASSWORD_PATH = "/api/auth/password";
const USERS_PATH = "/api/auth/users";
export const JSON_BODY_LIMIT = 24 * 1024;
const ACCOUNT_STATUS = { changed: 204, missing: 404, conflict: 409, busy: 429, "wrong-password": 403 } as const;

export interface RequestContext {
  url: URL;
  method: string;
  viewer: Identity;
  /** Recheck immediately before any privileged read or write after an await. Throws an HTTP error. */
  require(minimum: Role): Identity;
  /** Check the snapshot revision before replay. Use the returned writer for every message, including beats. */
  openStream(boot: string): ((message: object) => boolean) | undefined;
}

type AppHandler = (req: IncomingMessage, res: ServerResponse, context: RequestContext) => void | Promise<void>;

export interface BearerPrincipal {
  readonly id: number;
  readonly scope: string;
}

interface BrowserAsset {
  type: string;
  body: string | Buffer;
}

const SIGN_IN_ASSETS = new Set(["/app/web/sign-in.js", "/static/styles.css"]);
const SCREEN_PATHS = new Set(["/", "/insights", "/settings"]);

export interface BearerPost {
  readonly path: string;
  /** Resolves the authenticated principal for this operation. */
  authenticate(bearer: string): BearerPrincipal | undefined;
  handle(req: IncomingMessage, res: ServerResponse, principal: BearerPrincipal): void | Promise<void>;
}

export interface HttpOptions {
  /** Public origins with explicit non-default ports. The TLS proxy must preserve Host. */
  origins: readonly string[];
  now?: () => number;
  waitForSignInDelay?: (ms: number) => Promise<void>;
  /** App routes can apply more specific command-level permissions after reading JSON. */
  appWriteRole?: (pathname: string) => Role;
  /** A service credential can reach this exact POST path only. */
  bearerPost?: BearerPost;
  asset?: (path: string) => BrowserAsset | undefined;
}

export class RequestError extends Error {
  readonly status: number;

  constructor(status: number) {
    super("Request refused.");
    this.status = status;
  }
}

function configuredOrigins(values: readonly string[]): Map<string, URL> {
  const result = new Map<string, URL>();
  for (const value of values) {
    const origin = new URL(value);
    if (value !== origin.origin || (origin.protocol !== "https:" &&
      !(origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))) {
      throw new Error("Configure HTTPS origins or explicit loopback HTTP origins.");
    }
    if (result.has(origin.host)) throw new Error("Each configured host must have one origin.");
    result.set(origin.host, origin);
  }
  if (!result.size) throw new Error("At least one app origin is required.");
  return result;
}

function securityHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const matches = (req.headers.cookie ?? "").split(";").map((pair) => pair.trim()).filter((pair) => pair.startsWith(name + "="));
  return matches.length === 1 ? matches[0].slice(name.length + 1) : undefined;
}

export function sendJson(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/** Bounded JSON objects for auth and app handlers. Errors never include input or parser diagnostics. */
export async function readJson(req: IncomingMessage, limit = JSON_BODY_LIMIT): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) {
    throw new RequestError(415);
  }
  if (Number(req.headers["content-length"]) > limit) throw new RequestError(413);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > limit) {
      req.resume();
      throw new RequestError(413);
    }
    chunks.push(chunk);
  }
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new RequestError(400);
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw new RequestError(400);
  return data as Record<string, unknown>;
}

function checkedRole(role: unknown): Role {
  for (const candidate of ROLES) if (role === candidate) return candidate;
  throw new RequestError(400);
}

function noBody(res: ServerResponse, status: number): void {
  res.writeHead(status).end();
}

export function sendAsset(res: ServerResponse, method: string, asset: BrowserAsset): void {
  res.writeHead(200, { "Content-Type": asset.type, "Content-Length": Buffer.byteLength(asset.body) });
  res.end(method === "HEAD" ? undefined : asset.body);
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { Location: location }).end();
}

function splitOutsideQuotes(value: string, delimiter: "," | ";"): string[] {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quoted && char === "\\") {
      index++; // Skip the escaped character in the quoted string.
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && char === delimiter) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function acceptsHtml(accept: string | undefined): boolean {
  if (accept === undefined) return false;
  return splitOutsideQuotes(accept, ",").some((range) => {
    const [mediaType, ...parameters] = splitOutsideQuotes(range, ";");
    return mediaType.trim().toLowerCase() === "text/html" &&
      !parameters.some((parameter) => /^q\s*=\s*0(?:\.0{0,3})?$/i.test(parameter.trim()));
  });
}

function accountResponse(res: ServerResponse, result: keyof typeof ACCOUNT_STATUS): void {
  if (result === "busy") res.setHeader("Retry-After", 1);
  noBody(res, ACCOUNT_STATUS[result]);
}

/** Install as the single request listener, before all static, API, and stream routes. */
export function createAuthenticatedHandler(db: Db, options: HttpOptions, app: AppHandler) {
  const origins = configuredOrigins(options.origins);
  const sessions = createSessions(db, options.now ?? Date.now, options.waitForSignInDelay);
  const bearerPost = options.bearerPost;
  if (bearerPost && (!/^\/api\/(?!auth\/)[a-z-]+(?:\/[a-z-]+)*$/.test(bearerPost.path) || bearerPost.path === "/api/auth")) {
    throw new Error("Configure a scoped API path for bearer requests.");
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    securityHeaders(res);
    const hosts = req.headersDistinct.host;
    const origin = hosts?.length === 1 ? origins.get(hosts[0].toLowerCase()) : undefined;
    if (!origin) return noBody(res, 421);
    const secure = origin.protocol === "https:";
    if (secure) res.setHeader("Strict-Transport-Security", "max-age=31536000");
    const name = secure ? "__Host-app-session" : "app-session";
    const sessionToken = readCookie(req, name);
    const target = req.url ?? "";
    // eslint-disable-next-line no-control-regex -- Reject ambiguous HTTP request targets.
    if (!/^\/(?!\/)[^\\\u0000-\u0020\u007f]*$/u.test(target)) return noBody(res, 400);
    const url = new URL(target, origin);
    const method = req.method ?? "";
    const path = url.pathname;
    const requestOrigins = req.headersDistinct.origin;
    if (bearerPost && path === bearerPost.path && method === "POST") {
      if (requestOrigins && (requestOrigins.length !== 1 || requestOrigins[0] !== origin.origin)) {
        return noBody(res, 403);
      }
      const authorization = req.headersDistinct.authorization;
      const bearer = authorization?.length === 1 ? /^Bearer ([\w.-]{1,160})$/i.exec(authorization[0])?.[1] : undefined;
      const principal = bearer ? bearerPost.authenticate(bearer) : undefined;
      if (principal === undefined) return noBody(res, 401);
      return bearerPost.handle(req, res, principal);
    }
    const safe = method === "GET" || method === "HEAD";
    const signIn = method === "POST" && path === SESSION_PATH;
    const session = sessions.authenticate(sessionToken);
    if (safe && (path === "/sign-in" || SIGN_IN_ASSETS.has(path))) {
      const asset = options.asset?.(path);
      if (asset) {
        if (path === "/sign-in" && session) {
          const next = url.searchParams.get("next") ?? "/";
          return redirect(res, SCREEN_PATHS.has(next) ? next : "/");
        }
        return sendAsset(res, method, asset);
      }
    }
    if (!signIn && !session) {
      if (safe && SCREEN_PATHS.has(path) && options.asset?.("/sign-in") &&
        acceptsHtml(req.headers.accept)) {
        return redirect(res, path === "/" ? "/sign-in" : `/sign-in?next=${path}`);
      }
      return noBody(res, 401);
    }
    if (!safe && (requestOrigins?.length !== 1 || requestOrigins[0] !== origin.origin)) return noBody(res, 403);
    if (!safe && !["POST", "PUT", "PATCH", "DELETE"].includes(method)) return noBody(res, 405);

    function setCookie(value: string, age: number): void {
      res.setHeader("Set-Cookie", `${name}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`);
    }

    function require(minimum: Role): Identity {
      const current = sessions.authenticate(sessionToken);
      if (!current) throw new RequestError(401);
      if (!permits(current.role, minimum)) throw new RequestError(403);
      return { userId: current.userId, role: current.role, access: current.access };
    }

    if (signIn) {
      const { name: username, password } = await readJson(req);
      const result = await sessions.signIn(
        validName(username) ? username : undefined,
        validPasswordInput(password) ? password : undefined,
        req.socket.remoteAddress ?? "",
        sessionToken,
      );
      if (result.status === 429) res.setHeader("Retry-After", result.retry);
      if (result.status === 204) setCookie(result.sessionToken, SESSION_MS / 1000);
      return noBody(res, result.status);
    }

    const viewer = require(safe || url.pathname === SESSION_PATH || url.pathname === PASSWORD_PATH
      ? "viewer" : options.appWriteRole?.(url.pathname) ?? "operator");
    if (url.pathname === SESSION_PATH) {
      if (method === "GET") return sendJson(res, 200, viewer);
      if (method === "DELETE") {
        sessions.signOut(sessionToken!, viewer.userId);
        setCookie("", 0);
        return noBody(res, 204);
      }
      return noBody(res, 405);
    }
    if (url.pathname === PASSWORD_PATH) {
      if (method !== "PUT") return noBody(res, 405);
      const { oldPassword, password } = await readJson(req);
      if (!validPasswordInput(oldPassword) || !validPassword(password)) return noBody(res, 400);
      return accountResponse(res, await sessions.changePassword(sessionToken!, oldPassword, password, () => require("viewer")));
    }
    if (url.pathname === USERS_PATH && method === "GET") {
      require("admin");
      return sendJson(res, 200, { users: listAccounts(db) });
    }
    if (url.pathname === USERS_PATH && method === "POST") {
      require("admin");
      const { name: username, password, role } = await readJson(req);
      if (!validName(username) || !validPassword(password)) return noBody(res, 400);
      const result = await sessions.addUser(username, password, checkedRole(role), () => require("admin"));
      if (result.status === 201) return sendJson(res, 201, { id: result.id });
      if (result.status === 429) res.setHeader("Retry-After", 1);
      return noBody(res, result.status);
    }
    const accountPath = /^\/api\/auth\/users\/(\d+)\/(role|enabled|password|sessions)$/.exec(url.pathname);
    if (accountPath) {
      require("admin");
      const [, rawId, action] = accountPath;
      const id = Number(rawId);
      if (!Number.isSafeInteger(id) || id < 1) return noBody(res, 400);
      if (action === "sessions") {
        if (method !== "DELETE") return noBody(res, 405);
        const actor = require("admin");
        const result = sessions.signOutEverywhere(id, actor);
        if (id === actor.userId && result === "changed") setCookie("", 0);
        return accountResponse(res, result);
      }
      if (method !== "PUT") return noBody(res, 405);
      const { role, enabled, password } = await readJson(req);
      if (action === "role") return accountResponse(res, sessions.setRole(id, checkedRole(role), require("admin")));
      if (action === "enabled") {
        if (typeof enabled !== "boolean") return noBody(res, 400);
        const actor = require("admin");
        const result = sessions.setEnabled(id, enabled, actor);
        if (id === actor.userId && result === "changed" && !enabled) setCookie("", 0);
        return accountResponse(res, result);
      }
      if (!validPassword(password)) return noBody(res, 400);
      const result = await sessions.resetPassword(id, password, () => require("admin"));
      if (id === viewer.userId && result === "changed") setCookie("", 0);
      return accountResponse(res, result);
    }

    function openStream(boot: string) {
      if (method !== "GET" || !session || !sessionToken) throw new RequestError(405);
      const initial = sessions.authenticate(sessionToken);
      if (!initial) throw new RequestError(401);
      res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
      if (url.searchParams.get("access") !== initial.access || viewer.access !== initial.access) {
        res.end(`data: ${JSON.stringify({ type: "reload", boot })}\n\n`);
        return;
      }
      const stop = sessions.watch(sessionToken, initial, () => res.end());
      res.once("close", stop);
      res.flushHeaders();
      return (message: object): boolean => {
        if (res.destroyed || res.writableEnded) return false;
        if (sessions.authenticate(sessionToken)?.access !== initial.access) {
          res.end();
          return false;
        }
        res.write(`data: ${JSON.stringify(message)}\n\n`);
        return true;
      };
    }

    await app(req, res, { url, method, viewer, require, openStream });
  }

  return (req: IncomingMessage, res: ServerResponse): void => {
    void handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
      } else {
        // Error causes and request contents can contain credentials.
        const status = error instanceof RequestError ? error.status : 500;
        if (status === 413) res.setHeader("Connection", "close");
        noBody(res, status);
      }
    });
  };
}
