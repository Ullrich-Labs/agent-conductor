import assert from "node:assert/strict";
import { AsyncLocalStorage, createHook } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer, request, type IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  bootstrapAdmin, createAuthenticatedHandler, createKeyStore, loadMasterKeys, readJson, sendJson, type Role,
} from "../src/auth/index.ts";
import { validPassword } from "../src/auth/password.ts";
import { createSessions, SESSION_MS } from "../src/auth/session.ts";
import { changeRole, setAccountEnabled } from "../src/db/auth.ts";
import {
  MIGRATIONS, getUser, insertHost, insertProject, insertUser, listAudit, openDatabase, readSecretForUse,
  setHostEnabled, setProjectEnabled, setSetting,
} from "../src/db/index.ts";

const AUTH = "/api/auth/session";
const PASSWORD_ROUTE = "/api/auth/password";
const USERS = "/api/auth/users";
const STREAM = "/api/now/stream";
const KEYS = "/api/settings/keys";
const COMMAND = "/api/settings/command";
const HOST = "app.example";
const ORIGIN = ["https:", "", HOST].join("/");
const OTHER_HOST = "other.example";
const OTHER_ORIGIN = ["https:", "", OTHER_HOST].join("/");
const LOOPBACK = "127.0.0.1";
const HTTP_ORIGIN = ["http:", "", LOOPBACK].join("/");
const randomValue = () => randomBytes(24).toString("base64url");

function expectBody(text: string, expected: object): void {
  assert.ok(text === JSON.stringify(expected), "unexpected response shape or value");
}

function duringNextHash(t: TestContext, act: () => void): void {
  const hook = createHook({
    init(_id, type) {
      if (type !== "SCRYPTREQUEST") return;
      hook.disable();
      // The microtask runs after scrypt starts and before its completion callback.
      queueMicrotask(act);
    },
  });
  t.after(() => { hook.disable(); });
  hook.enable();
}

async function fixture(t: TestContext, origin = ORIGIN) {
  const db = openDatabase(":memory:");
  let clock = 10_000;
  const signInDelays: number[] = [];
  let dispatches = 0;
  const expected = randomValue();
  const replacement = randomValue();
  const salt = randomBytes(32);
  let checks = 0;
  const probes = new Map([
    ["connection.token", (bytes: Uint8Array) => {
      checks++;
      if (Buffer.from(bytes).toString() !== expected) throw new Error(Buffer.from(bytes).toString());
      return true;
    }],
    ["other.token", () => true],
  ]);
  const keyStore = createKeyStore(db, { current: 1, versions: new Map([[1, salt]]) }, probes, () => clock);
  const writers = new Set<(message: object) => boolean>();
  const server = createServer(createAuthenticatedHandler(db, {
    origins: [origin],
    now: () => clock,
    waitForSignInDelay: async (ms) => { signInDelays.push(ms); clock += ms; },
  }, async (req, res, ctx) => {
    dispatches++;
    const path = ctx.url.pathname;
    if (path === STREAM && ctx.method === "GET") {
      const send = ctx.openStream("boot");
      if (send) {
        send({ type: "beat" });
        writers.add(send);
        res.once("close", () => writers.delete(send));
      }
    } else if (path === KEYS && ctx.method === "GET") {
      sendJson(res, 200, { keys: keyStore.list(ctx) });
    } else if (path === COMMAND && ctx.method === "POST") {
      const { command, value, name } = await readJson(req);
      const selected = typeof name === "string" ? name : "connection.token";
      if (command === "replace") sendJson(res, 200, { result: keyStore.replace(ctx, selected, value) });
      else sendJson(res, 200, { result: await keyStore.test(ctx, selected) });
    } else if (path === "/api/now" || path === "/" || path === "/static/test.js") {
      sendJson(res, 200, { viewer: ctx.viewer });
    } else {
      res.writeHead(404).end();
    }
  }));
  server.listen(0, LOOPBACK);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener.");
  const { port } = address;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  interface Params {
    path?: string;
    method?: string;
    cookie?: string;
    originHeader?: string | null;
    data?: object | string;
    headers?: Record<string, string>;
    chunked?: boolean;
  }

  function connect(params: Params = {}): Promise<IncomingMessage> {
    const { path = AUTH, method = "GET", cookie, originHeader = origin, data, headers, chunked } = params;
    const body = typeof data === "string" ? data : data === undefined ? undefined : JSON.stringify(data);
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: LOOPBACK,
        port,
        path,
        method,
        headers: {
          Host: new URL(origin).host,
          ...(cookie === undefined ? {} : { Cookie: cookie }),
          ...(originHeader === null ? {} : { Origin: originHeader }),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(body === undefined || chunked ? {} : { "Content-Length": String(Buffer.byteLength(body)) }),
          ...(chunked ? { "Transfer-Encoding": "chunked" } : {}),
          ...headers,
        },
      }, resolve);
      req.once("error", reject);
      req.setTimeout(5000, () => req.destroy(new Error("Test request timed out.")));
      req.end(body);
    });
  }

  async function response(params: Params = {}) {
    const res = await connect(params);
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    return { status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") };
  }

  function signInResponse(name: string, password: string, cookie?: string) {
    return response({ method: "POST", cookie, data: { name, password } });
  }

  async function signIn(name: string, password: string, cookie?: string) {
    const result = await signInResponse(name, password, cookie);
    assert.equal(result.status, 204);
    const line = result.headers["set-cookie"]?.[0];
    assert.ok(line);
    return { line, cookie: line.split(";")[0] };
  }

  async function admin() {
    const name = "primary";
    const passphrase = randomValue();
    const id = await bootstrapAdmin(db, name, passphrase, clock);
    return { ...await signIn(name, passphrase), id, name, password: passphrase };
  }

  async function user(cookie: string, role: Role, name = role) {
    const passphrase = randomValue();
    const result = await response({ path: USERS, method: "POST", cookie, data: { name, password: passphrase, role } });
    assert.equal(result.status, 201);
    return { ...await signIn(name, passphrase), id: JSON.parse(result.text).id as number, name, password: passphrase };
  }

  async function stream(cookie: string, access: string) {
    const res = await connect({ path: `${STREAM}?access=${access}`, cookie });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "text/event-stream");
    const ended = once(res, "end");
    const [first] = await once(res, "data");
    assert.match(String(first), /"type":"beat"/);
    res.resume();
    return { ended };
  }

  return {
    admin, user, signIn, signInResponse, response, stream, db, expected, replacement, signInDelays,
    dispatches: () => dispatches, checks: () => checks, advance: (ms: number) => { clock += ms; },
    beat: () => { for (const send of writers) send({ type: "beat" }); },
    rotatedStore: () => createKeyStore(db, { current: 2, versions: new Map([[1, salt], [2, randomBytes(32)]]) }, probes),
  };
}

test("all protected routes, including reads, static assets, HEAD, and streams, require sign-in", async (t) => {
  const f = await fixture(t);
  for (const path of ["/", "/static/test.js", "/api/now", STREAM, "/settings", "/api/settings", KEYS, "/api/settings/stream", AUTH, "/missing"]) {
    assert.equal((await f.response({ path })).status, 401, path);
  }
  assert.equal((await f.response({ path: "/", method: "HEAD" })).status, 401);
  assert.equal((await f.response({ path: COMMAND, method: "POST", data: { command: "test" } })).status, 401);
  assert.equal(f.dispatches(), 0);
  const owner = await f.admin();
  assert.equal((await f.response({ path: "/", cookie: owner.cookie })).status, 200);
  assert.equal((await f.response({ path: "/", cookie: owner.cookie + "; " + owner.cookie })).status, 401);
  const access = String(JSON.parse((await f.response({ cookie: owner.cookie })).text).access);
  const cookieValue = owner.cookie.slice(owner.cookie.indexOf("=") + 1);
  assert.ok(access !== cookieValue);
  assert.equal((await f.response({ cookie: "__Host-app-session=" + access })).status, 401);
});

test("Host allowlist, cross-site write protection and security headers apply before dispatch", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  for (const host of [OTHER_HOST, HOST + ".other.example", HOST + ":8080", HOST + "."]) {
    const headers = { Host: host, "X-Forwarded-Host": HOST, "X-Forwarded-Proto": "https" };
    assert.equal((await f.response({ cookie: owner.cookie, headers })).status, 421);
  }
  const { name, password } = owner;
  for (const originHeader of [OTHER_ORIGIN, null, "null", ORIGIN + "/", ORIGIN + ":8080"]) {
    const data = { command: "replace", value: f.expected };
    assert.equal((await f.response({ path: COMMAND, method: "POST", cookie: owner.cookie, data, originHeader })).status, 403);
    assert.equal((await f.response({ method: "POST", data: { name, password }, originHeader })).status, 403);
    assert.equal((await f.response({ method: "DELETE", cookie: owner.cookie, originHeader })).status, 403);
  }
  assert.equal(f.dispatches(), 0);
  assert.equal(readSecretForUse(f.db, "connection.token"), undefined);
  assert.equal(listAudit(f.db).some((a) => a.action === "secret.set"), false);
  const expectedHeaders = {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "cross-origin-resource-policy": "same-origin",
    "strict-transport-security": "max-age=31536000",
  };
  for (const response of [
    await f.response(), await f.response({ cookie: owner.cookie }),
    await f.response({ path: STREAM, cookie: owner.cookie }),
  ]) {
    for (const [name, value] of Object.entries(expectedHeaders)) assert.equal(response.headers[name], value, name);
    assert.match(String(response.headers["content-security-policy"]), /(?:^|;)\s*frame-ancestors 'none'(?:;|$)/);
  }
  assert.ok(/^__Host-app-session=[\w-]{43}; Path=\/; Max-Age=43200; HttpOnly; SameSite=Strict; Secure$/.test(owner.line), "TLS cookie attributes");
  assert.equal((await f.response({ path: "/", cookie: owner.cookie, headers: { Host: HOST.toUpperCase() } })).status, 200);
});

test("auth accepts only bounded JSON and keeps request data out of errors", async (t) => {
  const f = await fixture(t);
  const cases = [
    { data: "[" + f.expected, status: 400 },
    { data: JSON.stringify([f.expected]), status: 400 },
    { data: JSON.stringify({ padding: f.expected.repeat(4096) }), status: 413 },
    { data: JSON.stringify({ padding: f.expected.repeat(4096) }), status: 413, chunked: true },
    { data: f.expected, headers: { "Content-Type": "text/plain" }, status: 415 },
  ];
  for (const { data, headers, status, chunked } of cases) {
    await t.test(`HTTP ${status}${chunked ? " with chunked body" : ""}`, async () => {
      const rejected = await f.response({ method: "POST", data, headers, chunked });
      assert.equal(rejected.status, status);
      assert.ok(rejected.text === "", "request errors contain no input data");
    });
  }
  assert.equal(f.dispatches(), 0);
});

test("loopback HTTP uses a host-only cookie and ignores forwarded TLS claims", async (t) => {
  const f = await fixture(t, HTTP_ORIGIN);
  const owner = await f.admin();
  assert.ok(/^app-session=[\w-]{43}; Path=\/; Max-Age=43200; HttpOnly; SameSite=Strict$/.test(owner.line), "loopback cookie attributes");
  const res = await f.response({ cookie: owner.cookie, headers: { "X-Forwarded-Proto": "https" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers["strict-transport-security"], undefined);
  assert.throws(() => createAuthenticatedHandler(f.db, { origins: [] }, () => undefined), /origin/);
  assert.throws(() => createAuthenticatedHandler(f.db, { origins: [ORIGIN + "/path"] }, () => undefined), /origin/);
  assert.throws(() => createAuthenticatedHandler(f.db, { origins: [ORIGIN.replace("https", "http")] }, () => undefined), /origin/);
});

test("sessions keep only token digests, enforce expiry and logout, and revoke streams on role change", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  const worker = await f.user(owner.cookie, "operator");
  const snapshot = async (cookie: string) => JSON.parse((await f.response({ cookie })).text);
  const initial = await snapshot(worker.cookie);
  const stream = await f.stream(worker.cookie, initial.access);
  const roleChange = (role: Role) => f.response({ path: `${USERS}/${worker.id}/role`, method: "PUT", cookie: owner.cookie, data: { role } });

  const sessionToken = worker.cookie.slice(worker.cookie.indexOf("=") + 1);
  const stored = f.db.prepare("SELECT token_hash FROM session WHERE user_id = ?").get(worker.id)?.token_hash as Uint8Array;
  assert.ok(Buffer.from(stored).equals(createHash("sha256").update(sessionToken).digest()), "only the digest is stored");
  assert.equal((await f.response({ cookie: "__Host-app-session=" + Buffer.from(stored).toString("base64url") })).status, 401);

  assert.equal((await roleChange("viewer")).status, 204);
  await stream.ended;
  assert.equal((await f.response({ path: COMMAND, method: "POST", cookie: worker.cookie, data: { command: "test" } })).status, 403);
  const stale = await f.response({ path: `${STREAM}?access=${initial.access}`, cookie: worker.cookie });
  assert.equal(stale.text, 'data: {"type":"reload","boot":"boot"}\n\n');
  const demoted = await snapshot(worker.cookie);
  assert.equal(demoted.role, "viewer");
  assert.ok(demoted.access !== initial.access);
  assert.equal((await roleChange("operator")).status, 204);
  const promoted = await snapshot(worker.cookie);
  assert.ok(promoted.access !== initial.access && promoted.access !== demoted.access);

  const current = await f.stream(worker.cookie, promoted.access);
  assert.equal((await f.response({ method: "DELETE", cookie: worker.cookie })).status, 204);
  await current.ended;
  assert.equal((await f.response({ path: STREAM, cookie: worker.cookie })).status, 401);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM session WHERE user_id = ?").get(worker.id)?.n, 0);

  const renewed = await f.signIn(owner.name, owner.password, owner.cookie);
  assert.ok(renewed.cookie !== owner.cookie);
  assert.equal((await f.response({ cookie: owner.cookie })).status, 401);
  const expiring = await f.stream(renewed.cookie, (await snapshot(renewed.cookie)).access);
  f.advance(SESSION_MS);
  f.beat();
  await expiring.ended;
  assert.equal((await f.response({ cookie: renewed.cookie })).status, 401);
  const idle = await f.signIn(owner.name, owner.password);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM session").get()?.n, 1);
  f.db.prepare("UPDATE session SET expires_at = created_at + 100").run();
  const idleStream = await f.stream(idle.cookie, (await snapshot(idle.cookie)).access);
  f.advance(100);
  await idleStream.ended;
  assert.equal((await f.response({ cookie: idle.cookie })).status, 401);
});

test("roles gate key replacement, key tests, user creation and role changes", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  const viewer = await f.user(owner.cookie, "viewer");
  const operator = await f.user(owner.cookie, "operator");
  const command = (cookie: string, name: string) => f.response({
    path: COMMAND, method: "POST", cookie, data: { command: name, value: f.expected },
  });
  const change = (cookie: string, id: number) => f.response({
    path: `${USERS}/${id}/role`, method: "PUT", cookie, data: { role: "viewer" },
  });
  for (const person of [viewer, operator]) {
    assert.equal((await f.response({ path: KEYS, cookie: person.cookie })).status, 200);
    assert.equal((await command(person.cookie, "replace")).status, 403);
    assert.equal((await f.response({ path: USERS, method: "POST", cookie: person.cookie, data: {} })).status, 403);
    assert.equal((await change(person.cookie, owner.id)).status, 403);
  }
  assert.equal((await command(viewer.cookie, "test")).status, 403);
  expectBody((await command(operator.cookie, "test")).text, { result: "unset" });
  expectBody((await command(owner.cookie, "replace")).text, { result: "stored" });
  expectBody((await command(operator.cookie, "test")).text, { result: "passed" });
  assert.equal((await change(owner.cookie, owner.id)).status, 409);
  assert.equal((await change(owner.cookie, operator.id)).status, 204);
  assert.equal((await command(operator.cookie, "test")).status, 403);
  const audit = listAudit(f.db).reverse();
  assert.deepEqual(audit.filter((row) => row.action.startsWith("user.")).map(({ user_id, action, target }) => [user_id, action, target]), [
    [null, "user.create", `user:${owner.id}`], [owner.id, "user.create", `user:${viewer.id}`],
    [owner.id, "user.create", `user:${operator.id}`], [owner.id, "user.role", `user:${operator.id}`],
  ]);
});

test("admin access is checked again after the account creation hash starts", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  const peer = await f.user(owner.cookie, "admin");
  let demotedDuringHash = false;
  duringNextHash(t, () => {
    demotedDuringHash = changeRole(f.db, owner.id, "viewer", 10_000, peer.id) === "changed";
  });
  const passphrase = randomValue();
  const result = await f.response({
    method: "POST", path: USERS, cookie: owner.cookie,
    data: { name: "blocked", role: "viewer", password: passphrase },
  });
  assert.equal(demotedDuringHash, true);
  assert.equal(result.status, 403);
  assert.equal(f.db.prepare("SELECT id FROM user WHERE name = 'blocked'").get(), undefined);
});

test("sign-in and sign-out audit the actor and target", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  assert.equal((await f.response({ method: "DELETE", cookie: owner.cookie })).status, 204);
  assert.deepEqual(listAudit(f.db).filter((row) => row.action.startsWith("session."))
    .reverse().map(({ user_id, at, action, target, detail }) => [user_id, at, action, target, detail]), [
    [owner.id, 10_000, "session.start", `user:${owner.id}`, null],
    [owner.id, 10_000, "session.end", `user:${owner.id}`, null],
  ]);
});

test("an audit failure rolls back sign-in, including replacement of the prior session", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  f.db.exec(`CREATE TRIGGER reject_sign_in BEFORE INSERT ON audit WHEN NEW.action = 'session.start'
    BEGIN SELECT RAISE(ABORT, 'test audit failure'); END;`);
  const before = listAudit(f.db);
  const failed = await f.signInResponse(owner.name, owner.password, owner.cookie);
  assert.equal(failed.status, 500);
  assert.equal(failed.headers["set-cookie"], undefined);
  assert.equal((await f.response({ cookie: owner.cookie })).status, 200);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM session").get()?.n, 1);
  assert.deepEqual(listAudit(f.db), before);
});

test("an audit failure rolls back sign-out", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  f.db.exec(`CREATE TRIGGER reject_sign_out BEFORE INSERT ON audit WHEN NEW.action = 'session.end'
    BEGIN SELECT RAISE(ABORT, 'test audit failure'); END;`);
  const failed = await f.response({ method: "DELETE", cookie: owner.cookie });
  assert.equal(failed.status, 500);
  assert.equal(failed.headers["set-cookie"], undefined);
  assert.equal((await f.response({ cookie: owner.cookie })).status, 200);
  assert.equal(listAudit(f.db).some(({ action }) => action === "session.end"), false);
});

test("changing your password requires the old password and ends only other sessions", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  const second = await f.signIn(owner.name, owner.password);
  const access = JSON.parse((await f.response({ cookie: second.cookie })).text).access as string;
  const stream = await f.stream(second.cookie, access);
  const next = randomValue();
  const change = (oldPassword: string) => f.response({
    method: "PUT", path: PASSWORD_ROUTE, cookie: owner.cookie, data: { oldPassword, password: next },
  });
  assert.equal((await change(randomValue())).status, 403);
  assert.equal((await f.response({ cookie: second.cookie })).status, 200);
  assert.equal(listAudit(f.db).some(({ action }) => action === "user.password.change"), false);
  assert.equal((await change(owner.password)).status, 204);
  await stream.ended;
  assert.equal((await f.response({ cookie: owner.cookie })).status, 200);
  assert.equal((await f.response({ cookie: second.cookie })).status, 401);
  assert.equal((await f.signInResponse(owner.name, owner.password)).status, 401);
  await f.signIn(owner.name, next);
  const audit = listAudit(f.db).filter(({ action }) => action === "user.password.change");
  assert.deepEqual(audit.map(({ user_id, target, detail }) => [user_id, target, detail]), [[owner.id, `user:${owner.id}`, null]]);
});

test("admin password reset revokes the target's sessions and replaces their password", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  const worker = await f.user(owner.cookie, "operator");
  const next = randomValue();
  const reset = (cookie: string) => f.response({
    method: "PUT", path: `${USERS}/${worker.id}/password`, cookie, data: { password: next },
  });
  assert.equal((await reset(worker.cookie)).status, 403);
  const second = await f.signIn(worker.name, worker.password);
  const access = JSON.parse((await f.response({ cookie: second.cookie })).text).access as string;
  const stream = await f.stream(second.cookie, access);
  assert.equal((await reset(owner.cookie)).status, 204);
  await stream.ended;
  for (const cookie of [worker.cookie, second.cookie]) assert.equal((await f.response({ cookie })).status, 401);
  assert.equal((await f.signInResponse(worker.name, worker.password)).status, 401);
  await f.signIn(worker.name, next);
  const audit = listAudit(f.db).filter(({ action }) => action === "user.password.reset");
  assert.deepEqual(audit.map(({ user_id, target, detail }) => [user_id, target, detail]), [[owner.id, `user:${worker.id}`, null]]);
});

test("admin disable closes sessions and streams immediately, and enable permits a fresh sign-in", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  const worker = await f.user(owner.cookie, "operator");
  const setEnabled = (cookie: string, enabled: boolean) => f.response({
    method: "PUT", path: `${USERS}/${worker.id}/enabled`, cookie, data: { enabled },
  });
  assert.equal((await setEnabled(worker.cookie, false)).status, 403);
  assert.equal((await f.response({ path: USERS, cookie: worker.cookie })).status, 403);
  const access = JSON.parse((await f.response({ cookie: worker.cookie })).text).access as string;
  const stream = await f.stream(worker.cookie, access);
  assert.equal((await setEnabled(owner.cookie, false)).status, 204);
  await stream.ended;
  assert.equal((await f.response({ cookie: worker.cookie })).status, 401);
  assert.equal((await f.signInResponse(worker.name, worker.password)).status, 401);
  const users = await f.response({ path: USERS, cookie: owner.cookie });
  assert.equal(users.status, 200);
  assert.deepEqual(JSON.parse(users.text).users, [
    { id: owner.id, name: owner.name, role: "admin", enabled: true },
    { id: worker.id, name: worker.name, role: "operator", enabled: false },
  ].sort((a, b) => a.name.localeCompare(b.name)));
  assert.equal((await setEnabled(owner.cookie, true)).status, 204);
  assert.equal((await f.response({ cookie: worker.cookie })).status, 401);
  await f.signIn(worker.name, worker.password);
  const audit = listAudit(f.db).filter(({ action }) => action === "user.enabled").reverse();
  assert.deepEqual(audit.map(({ user_id, target, detail }) => [user_id, target, detail]), [
    [owner.id, `user:${worker.id}`, '{"enabled":false}'], [owner.id, `user:${worker.id}`, '{"enabled":true}'],
  ]);
});

test("a disabled admin cannot satisfy the last-enabled-admin guard", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  const peer = await f.user(owner.cookie, "admin");
  const manage = (id: number, action: string, data: object) => f.response({
    method: "PUT", path: `${USERS}/${id}/${action}`, cookie: owner.cookie, data,
  });
  assert.equal((await manage(peer.id, "enabled", { enabled: false })).status, 204);
  assert.equal((await manage(owner.id, "enabled", { enabled: false })).status, 409);
  assert.equal((await manage(owner.id, "role", { role: "operator" })).status, 409);
  assert.equal((await f.response({ method: "DELETE", path: `${USERS}/${owner.id}`, cookie: owner.cookie })).status, 404);
  assert.equal(JSON.parse((await f.response({ cookie: owner.cookie })).text).role, "admin");
  assert.deepEqual(listAudit(f.db).filter(({ action }) => action === "user.enabled" || action === "user.role")
    .map(({ target }) => target), [`user:${peer.id}`]);
});

test("disabling an account while sign-in is hashing prevents a new session", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  const worker = await f.user(owner.cookie, "operator");
  let disabled = false;
  duringNextHash(t, () => {
    disabled = setAccountEnabled(f.db, worker.id, false, 10_000, owner.id) === "changed";
  });
  const result = await f.signInResponse(worker.name, worker.password);
  assert.equal(disabled, true);
  assert.equal(result.status, 401);
  assert.equal(result.headers["set-cookie"], undefined);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM session WHERE user_id = ?").get(worker.id)?.n, 0);
});

test("admin sign-out everywhere ends all sessions for just the selected account", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  const worker = await f.user(owner.cookie, "operator");
  const second = await f.signIn(worker.name, worker.password);
  const access = JSON.parse((await f.response({ cookie: second.cookie })).text).access as string;
  const stream = await f.stream(second.cookie, access);
  const revoke = (cookie: string) => f.response({ method: "DELETE", path: `${USERS}/${worker.id}/sessions`, cookie });
  assert.equal((await revoke(worker.cookie)).status, 403);
  assert.equal((await revoke(owner.cookie)).status, 204);
  await stream.ended;
  for (const cookie of [worker.cookie, second.cookie]) assert.equal((await f.response({ cookie })).status, 401);
  assert.equal((await f.response({ cookie: owner.cookie })).status, 200);
  await f.signIn(worker.name, worker.password);
  const audit = listAudit(f.db).filter(({ action }) => action === "session.end_all");
  assert.deepEqual(audit.map(({ user_id, target }) => [user_id, target]), [[owner.id, `user:${worker.id}`]]);
});

test("keys are write-only, use fresh authenticated encryption and never appear in output or audit", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  const output = [t.mock.method(console, "log", () => undefined), t.mock.method(console, "warn", () => undefined),
    t.mock.method(console, "error", () => undefined)];
  const replace = (value: string, name?: string) => f.response({
    path: COMMAND, method: "POST", cookie: owner.cookie, data: { command: "replace", value, name },
  });
  const check = () => f.response({ path: COMMAND, method: "POST", cookie: owner.cookie, data: { command: "test" } });

  const initial = await replace(f.expected);
  const first = readSecretForUse(f.db, "connection.token")!;
  assert.ok(!Buffer.from(first.ciphertext).includes(Buffer.from(f.expected)));
  const success = await check();
  expectBody(success.text, { result: "passed" });
  await replace(f.expected);
  const next = readSecretForUse(f.db, "connection.token")!;
  assert.ok(!Buffer.from(first.nonce).equals(next.nonce), "every write gets a fresh nonce");
  assert.ok(!Buffer.from(first.ciphertext).equals(next.ciphertext), "the same input encrypts differently");

  const invalid = await replace(f.expected + "\n");
  expectBody(invalid.text, { result: "invalid" });
  const unknown = await replace(f.replacement, f.expected);
  expectBody(unknown.text, { result: "unknown" });
  const replaced = await replace(f.replacement);
  const failure = await check();
  expectBody(failure.text, { result: "failed" });
  assert.equal(f.checks(), 2);

  const saved = readSecretForUse(f.db, "connection.token")!;
  const corrupted = Buffer.from(saved.ciphertext);
  corrupted[0] ^= 1;
  f.db.prepare("UPDATE secret SET ciphertext = ? WHERE id = ?").run(corrupted, saved.id);
  const tampered = await check();
  expectBody(tampered.text, { result: "failed" });
  assert.equal(f.checks(), 2, "tampering must fail before the provider sees plaintext");

  await replace(f.expected, "other.token");
  f.db.prepare("UPDATE secret SET ciphertext = ?, nonce = ? WHERE name = ?").run(saved.ciphertext, saved.nonce, "other.token");
  const swapped = await f.response({
    path: COMMAND, method: "POST", cookie: owner.cookie, data: { command: "test", name: "other.token" },
  });
  expectBody(swapped.text, { result: "failed" });

  const info = await f.response({ path: KEYS, cookie: owner.cookie });
  expectBody(info.text, { keys: [
    { name: "connection.token", set: true, updatedAt: 10_000, updatedBy: owner.name },
    { name: "other.token", set: true, updatedAt: 10_000, updatedBy: owner.name },
  ] });
  const audit = listAudit(f.db);
  const writes = audit.filter((row) => row.action === "secret.set");
  assert.equal(writes.length, 4);
  assert.ok(writes.every((write) => write.user_id === owner.id && write.detail === '{"key_version":1}'),
    "key audit contains only actor and version metadata");
  const surfaces = JSON.stringify([initial, invalid, unknown, success, replaced, failure, tampered, swapped, info, audit,
    output.flatMap((method) => method.mock.calls.map((call) => call.arguments))]);
  for (const value of [f.expected, f.replacement, owner.password]) {
    assert.ok(!surfaces.includes(value), "a credential reached an output surface");
  }
});

test("key rotation is atomic, preserves replacement metadata, and audits each key once", async (t) => {
  const f = await fixture(t);
  const owner = await f.admin();
  for (const name of ["connection.token", "other.token"]) {
    await f.response({ path: COMMAND, method: "POST", cookie: owner.cookie, data: { command: "replace", name, value: f.expected } });
  }
  const original = readSecretForUse(f.db, "connection.token")!;
  const second = readSecretForUse(f.db, "other.token")!;
  f.db.prepare("UPDATE secret SET nonce = zeroblob(12) WHERE id = ?").run(second.id);
  const rotated = f.rotatedStore();
  assert.throws(() => rotated.rotate());
  assert.equal(readSecretForUse(f.db, original.name)?.key_version, 1);
  assert.equal(listAudit(f.db).filter((a) => a.action === "secret.rotate").length, 0);
  f.db.prepare("UPDATE secret SET nonce = ? WHERE id = ?").run(second.nonce, second.id);
  assert.equal(rotated.rotate(), 2);
  assert.equal(rotated.rotate(), 0);
  const after = readSecretForUse(f.db, original.name)!;
  assert.equal(after.key_version, 2);
  assert.equal(after.updated_at, original.updated_at);
  assert.equal(after.updated_by, original.updated_by);
  assert.ok(!Buffer.from(after.ciphertext).equals(original.ciphertext));
  assert.equal(listAudit(f.db).filter((a) => a.action === "secret.rotate").length, 2);
  const master = randomBytes(32);
  const configured = loadMasterKeys({ APP_SECRET_KEY_VERSION: "2", APP_SECRET_KEYS: JSON.stringify({ 2: master.toString("base64") }) });
  assert.equal(configured.current, 2);
  assert.ok(Buffer.from(configured.versions.get(2)!).equals(master));
  assert.throws(() => loadMasterKeys({ APP_SECRET_KEY_VERSION: "1", APP_SECRET_KEYS: "{}" }), /configuration/);
});

test("failed sign-ins slow down and a shared proxy address can still sign in correctly", async (t) => {
  const f = await fixture(t);
  await bootstrapAdmin(f.db, "primary", f.expected);
  const guess = (name: string, password: string, client: string) => f.response({
    method: "POST", data: { name, password }, headers: { "X-Forwarded-For": client },
  });
  for (let i = 1; i <= 10; i++) {
    const result = await guess(i < 6 ? "primary" : `missing-${i}`, randomValue(), `192.0.2.${i}`);
    assert.equal(result.status, 401);
    assert.equal(result.text, "");
  }
  assert.deepEqual(f.signInDelays, [125, 250, 500, 1000, 2000, 4000, 4000, 4000, 4000, 4000]);
  assert.equal((await guess("primary", f.expected, "192.0.2.20")).status, 204);
  assert.equal(f.signInDelays.length, 10);
  f.advance(300_000);
  assert.equal((await guess("primary", randomValue(), "192.0.2.20")).status, 401);
  assert.equal(f.signInDelays.at(-1), 125);
});

test("known and unknown logins get the same failed response, delay and scrypt work after a name spray", async (t) => {
  const f = await fixture(t);
  await bootstrapAdmin(f.db, "primary", f.expected);
  let hashes = 0;
  const hook = createHook({ init(_id, type) { if (type === "SCRYPTREQUEST") hashes++; } });
  t.after(() => { hook.disable(); });
  hook.enable();
  for (let i = 0; i < 31; i++) {
    assert.equal((await f.signInResponse(`absent-${i}`, randomValue())).status, 401);
  }
  const failedKnown = await f.signInResponse("primary", randomValue());
  const failedUnknown = await f.signInResponse("unused", randomValue());
  assert.equal(hashes, 33);
  for (const { status, text, headers } of [failedKnown, failedUnknown]) {
    assert.equal(status, 401);
    assert.equal(text, "");
    assert.equal(headers["retry-after"], undefined);
    assert.equal(headers["set-cookie"], undefined);
  }
  assert.deepEqual(f.signInDelays.slice(-2), [4000, 4000]);
  await f.signIn("primary", f.expected);
  assert.equal(f.signInDelays.length, 33);
});

test("queued sign-ins hash in arrival order while failed replies wait", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t);
  await bootstrapAdmin(f.db, "primary", f.expected);
  const gate = new EventEmitter();
  const releaseFailure = once(gate, "release");
  const delays: number[] = [];
  let clock = 10_000;
  const sessions = createSessions(f.db, () => clock, async (ms) => {
    delays.push(ms);
    await releaseFailure;
    clock += ms;
  });
  const labels = new AsyncLocalStorage<string>();
  const starts: (string | undefined)[] = [];
  const hook = createHook({ init(_id, type) { if (type === "SCRYPTREQUEST") starts.push(labels.getStore()); } });
  t.after(() => { hook.disable(); });
  hook.enable();
  const attempt = (label: string, name: string, password: string, address: string) =>
    labels.run(label, () => sessions.signIn(name, password, address, undefined));
  const first = "192.0.2.1";
  const second = "192.0.2.2";
  const wrong = randomValue();
  const failing = attempt("wrong known", "primary", wrong, first);
  const unknown = attempt("wrong unknown", "absent", wrong, first);
  const correct = attempt("correct", "primary", f.expected, second);
  const queued = attempt("queued wrong", "another", wrong, second);
  assert.deepEqual(starts, ["wrong known", "wrong unknown"]);
  let completed = false;
  void failing.then(() => { completed = true; });
  assert.equal((await correct).status, 204);
  assert.deepEqual(starts, ["wrong known", "wrong unknown", "correct", "queued wrong"]);
  assert.equal(completed, false);
  assert.ok(delays.length >= 1);
  gate.emit("release");
  const results = await Promise.all([failing, unknown, queued]);
  assert.ok(results.every(({ status }) => status === 401));
  assert.deepEqual(delays.sort((a, b) => a - b), [125, 125, 250]);
  assert.equal((await attempt("same login", "primary", wrong, "192.0.2.3")).status, 401);
  assert.equal(delays.at(-1), 250);
});

test("hash queue capacity and wait expiry return one generic retry and free waiting space", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t);
  await bootstrapAdmin(f.db, "primary", f.expected);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sessions = createSessions(f.db, () => 10_000, () => Promise.resolve());
  const attempt = (name: string, password: string) => sessions.signIn(name, password, LOOPBACK, undefined);
  const wrong = randomValue();
  const active = [attempt("primary", wrong), attempt("absent", wrong)];
  let completed = 0;
  const waiting = Array.from({ length: 64 }, () => attempt("primary", f.expected).then((result) => {
    completed++;
    return result;
  }));
  const retry = { status: 429, retry: 1 };
  assert.deepEqual(await attempt("primary", f.expected), retry);
  assert.deepEqual(await attempt("absent", wrong), retry);
  t.mock.timers.tick(29_999);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(completed, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(await Promise.all(waiting), Array.from({ length: 64 }, () => retry));
  const admitted = attempt("primary", f.expected);
  await Promise.all(active);
  assert.equal((await admitted).status, 204);
});

test("new passwords require twelve Unicode code points, including emoji and combining marks", () => {
  const emoji = String.fromCodePoint(0x1f642);
  const combining = "a\u0301";
  for (const eleven of ["a".repeat(11), emoji.repeat(11), combining.repeat(5) + "a"]) {
    assert.equal(validPassword(eleven), false);
    assert.equal(validPassword(eleven + emoji), true);
  }
  assert.equal(validPassword(emoji.repeat(6)), false);
  assert.equal(validPassword(combining.repeat(6)), true);
  assert.equal(validPassword(emoji.repeat(256)), true);
  assert.equal(validPassword(emoji.repeat(257)), false);
});

test("upgrade preserves historical users, and explicit bootstrap works once with a salted verifier", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "app-auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "app.db");
  const old = openDatabase(file, { migrations: MIGRATIONS.slice(0, 1) });
  const historical = insertUser(old, "historical", 1);
  old.close();
  const db = openDatabase(file);
  t.after(() => db.close());
  const passphrase = randomValue();
  await assert.rejects(bootstrapAdmin(db, "primary", ""), /Invalid bootstrap credentials/);
  assert.equal(db.prepare("SELECT password_hash FROM user WHERE id = ?").get(historical)?.password_hash, null);
  const id = await bootstrapAdmin(db, "primary", passphrase, 2);
  const raw = db.prepare("SELECT role, role_version, password_hash FROM user WHERE id = ?").get(id)!;
  assert.equal(raw.role, "admin");
  assert.equal(raw.role_version, 1);
  const verifier = String(raw.password_hash);
  assert.ok(/^scrypt-v1:[a-f0-9]{32}:[a-f0-9]{64}$/.test(verifier));
  assert.ok(!verifier.includes(passphrase));
  assert.deepEqual(Object.keys(getUser(db, id)!).sort(), ["created_at", "id", "name"]);
  await assert.rejects(bootstrapAdmin(db, "second", randomValue()), /Bootstrap unavailable/);
  assert.deepEqual(listAudit(db).map(({ user_id, action }) => [user_id, action]), [[null, "user.create"]]);
  assert.throws(() => db.prepare("UPDATE user SET role = 'unknown' WHERE id = ?").run(id), /CHECK/);
});

test("settings, projects, and servers record the actor for each change and roll back on audit failure", async (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const actor = insertUser(db, "actor", 1);
  setSetting(db, "preferences", { parallel: 2 }, 2, actor);
  const project = insertProject(db, { name: "test", repo: "sample/test" }, 3, actor);
  setProjectEnabled(db, project, false, 4, actor);
  const host = insertHost(db, { name: "worker" }, 5, actor);
  setHostEnabled(db, host, false, 6, actor);
  assert.deepEqual(listAudit(db).reverse().map(({ user_id, at, action }) => [user_id, at, action]), [
    [actor, 2, "setting.set"], [actor, 3, "project.create"], [actor, 4, "project.enabled"],
    [actor, 5, "host.create"], [actor, 6, "host.enabled"],
  ]);
  assert.throws(() => setProjectEnabled(db, project, true, 7, 99), /FOREIGN KEY/);
  assert.equal(db.prepare("SELECT enabled FROM project WHERE id = ?").get(project)?.enabled, 0);
});

test("settings audit includes values only for approved names and approved value shapes", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const actor = insertUser(db, "actor", 1);
  const sensitive = randomValue();
  const records: [string, unknown, number?][] = [
    ["provider.connection", JSON.stringify({ supplied: sensitive })],
    ["provider.connection", { nested: { [sensitive]: true } }],
    ["provider.connection", { [sensitive]: { ordinary: true } }],
    ["provider.alternates", [{ [sensitive]: 15 }, [sensitive]]],
    ["ui.theme", sensitive],
    ["ui.scale", 2],
    ["ui.compact", true],
    ["constructor", sensitive],
    ["policy.max_attempts", JSON.stringify({ supplied: sensitive })],
    ["policy.max_attempts", { [sensitive]: true }],
    ["policy.max_attempts", [2]],
    ["policy.max_attempts", 1.5],
    ["policy.max_attempts", 2, 2],
    ["policy.max_nudges", 0, 0],
  ];
  for (const [key, value] of records) setSetting(db, key, value, 2, actor);
  const entries = listAudit(db).reverse();
  assert.ok(entries.every(({ detail }) => !detail?.includes(sensitive)), "audit detail must exclude the sensitive value");
  assert.deepEqual(entries.map(({ detail }) => JSON.parse(detail!)),
    records.map(([key, , value]) => value === undefined ? { key, changed: true } : { key, changed: true, value }));
});
