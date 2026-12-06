import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { TestContext } from "node:test";
import { type Role } from "../../src/auth/index.ts";
import { insert, openDatabase, run, type Db } from "../../src/db/index.ts";
import { createApp, type AppOptions } from "../../src/server/app.ts";

export const HOST = "127.0.0.1:4317";
export const ORIGIN = ["http:", "", HOST].join("/");

/** Exercise the real HTTP handler and SSE buffering without listening on a socket. */
class Response extends EventEmitter {
  readonly headers = new Map<string, number | string>();
  readonly chunks: string[] = [];
  readonly done: Promise<void>;
  private finish!: () => void;
  statusCode = 0;
  headersSent = false;
  writableEnded = false;
  writableNeedDrain = false;
  destroyed = false;
  blockAfter: number | undefined;

  constructor() {
    super();
    this.done = new Promise((resolve) => { this.finish = resolve; });
  }

  setHeader(name: string, value: string | number): void {
    this.headers.set(name.toLowerCase(), value);
  }

  writeHead(status: number, headers: Record<string, string | number> = {}): this {
    this.headersSent = true;
    this.statusCode = status;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
    return this;
  }

  flushHeaders(): void {
    this.finish();
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    this.writableNeedDrain = this.blockAfter === this.chunks.length;
    return !this.writableNeedDrain;
  }

  end(chunk?: string): void {
    if (this.writableEnded || this.destroyed) return;
    if (chunk !== undefined) this.write(chunk);
    this.writableEnded = true;
    this.finish();
    this.emit("close");
  }

  destroy(): void {
    this.destroyed = true;
    this.finish();
    this.emit("close");
  }

  drain(): void {
    this.writableNeedDrain = false;
    this.emit("drain");
  }

  json<T>(): T {
    return JSON.parse(this.chunks.join("")) as T;
  }

  messages<T>(): T[] {
    return this.chunks.map((chunk) => JSON.parse(chunk.slice("data: ".length)) as T);
  }
}

export function session(db: Db, name: string, role: Role, now: number) {
  const sessionToken = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(sessionToken).digest();
  const id = insert(db, "INSERT INTO user (name, role, password_hash, created_at) VALUES (:name,:role,'fixture',:now)", { name, role, now });
  run(db, "INSERT INTO session VALUES (:hash,:id,:now,:expires)", { hash, id, now, expires: now + 864_000_000 });
  return { id, cookie: `app-session=${sessionToken}` };
}

type Request = {
  cookie?: string;
  method?: string;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
  blockAfter?: number;
  sendOrigin?: boolean;
};

export function fixture(t: TestContext, at: number, seed?: (db: Db) => void,
  options: Partial<AppOptions> = {}, role: Role = "admin") {
  const db = openDatabase(":memory:");
  let now = at;
  seed?.(db);
  const admin = session(db, "test-admin", "admin", now);
  const viewer = role === "admin" ? admin : session(db, "test-view", role, now);
  const app = createApp(db, { ...options, origins: [ORIGIN], now: () => now });
  t.after(() => { app.close(); db.close(); });
  return {
    app, db, admin, viewer,
    setTime: (time: number) => { now = time; },
    request: (path: string, request?: Request) => dispatch(app.handler, path, request),
  };
}

export async function dispatch(handler: (req: IncomingMessage, res: ServerResponse) => void, path: string, request: Request = {}) {
  const content = request.raw ?? (request.body === undefined ? "" : JSON.stringify(request.body));
  const headers = {
    host: HOST, ...(request.sendOrigin === false ? {} : { origin: ORIGIN }), ...(request.cookie ? { cookie: request.cookie } : {}),
    ...((request.body !== undefined || request.raw !== undefined) ? { "content-type": "application/json" } : {}),
    ...request.headers,
  };
  const req = Object.assign(Readable.from([Buffer.from(content)]), {
    method: request.method ?? "GET", url: path, headers,
    headersDistinct: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, [value]])),
    socket: { remoteAddress: "127.0.0.1" },
  });
  const res = new Response();
  res.blockAfter = request.blockAfter;
  handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  await res.done;
  return res;
}

export function cursor(screen: "now" | "settings", snapshot: { boot: string; seq: number; viewer: { access: string } }, after = snapshot.seq) {
  return `/api/${screen}/stream?` + new URLSearchParams({ boot: snapshot.boot, after: String(after), access: snapshot.viewer.access });
}
