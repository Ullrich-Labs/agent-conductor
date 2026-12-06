import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request, type IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  bootstrapAdmin, createAuthenticatedHandler, createKeyStore, loadMasterKeys, readJson, sendJson, type Role,
} from "../src/auth/index.ts";
import { SESSION_MS } from "../src/auth/session.ts";
import {
  MIGRATIONS, getUser, insertHost, insertProject, insertUser, listAudit, openDatabase, readSecretForUse,
  setHostEnabled, setProjectEnabled, setSetting,
} from "../src/db/index.ts";

const AUTH = "/api/auth/session";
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

async function fixture(t: TestContext, origin = ORIGIN) {
  const db = openDatabase(":memory:");
  let clock = 10_000;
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
  const server = createServer(createAuthenticatedHandler(db, { origins: [origin], now: () => clock }, async (req, res, ctx) => {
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

  async function signIn(name: string, password: string, cookie?: string) {
    const result = await response({ method: "POST", cookie, data: { name, password } });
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
    return { ...await signIn(name, passphrase), id: JSON.parse(result.text).id as number };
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
    admin, user, signIn, response, stream, db, expected, replacement,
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

test("sign-in attempts are limited before scrypt, including concurrent guesses and unknown names", async (t) => {
  const f = await fixture(t);
  const id = await bootstrapAdmin(f.db, "primary", f.expected);
  const guess = (name: string, password: string) => f.response({
    method: "POST", data: { name, password }, headers: { "X-Forwarded-For": randomValue() },
  });
  for (let i = 0; i < 5; i++) assert.equal((await guess("primary", randomValue())).status, 401);
  const limited = await guess("primary", f.expected);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers["retry-after"], "300");
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM session WHERE user_id = ?").get(id)?.n, 0);
  const burst = await Promise.all(Array.from({ length: 6 }, (_, i) => guess(`unknown-${i}`, randomValue())));
  assert.ok(burst.filter((response) => response.status === 429).length >= 4);
  assert.ok(burst.every(({ status, text }) => (status === 401 || status === 429) && text === ""));
  f.advance(300_000);
  assert.equal((await guess("primary", f.expected)).status, 204);
});

test("the installation-wide sign-in budget also limits guesses spread over new names", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 30; i += 2) {
    const pair = await Promise.all([i, i + 1].map((n) => {
      const guess = randomValue();
      return f.response({ method: "POST", data: { name: `absent-${n}`, password: guess } });
    }));
    assert.ok(pair.every(({ status }) => status === 401));
  }
  const guess = randomValue();
  const limited = await f.response({ method: "POST", data: { name: "another", password: guess } });
  assert.equal(limited.status, 429);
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
