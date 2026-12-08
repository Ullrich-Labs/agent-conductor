import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createFakeCodexLoginBroker, type CodexBrokerAudit, type FakeCodexLogin } from "../src/runtime/runner/codex-login-broker.ts";

const fixtureBearer = "fixture-" + "a".repeat(32);
const model = "gpt-6.2-sol";
const route = "/v1/responses";
const valid = { model, stream: true, input: "Return the fixture word." };
const lease = () => ({ bearer: fixtureBearer, expiresAt: Date.now() + 120_000 });
const login: FakeCodexLogin = { current: lease, refresh: async () => undefined };

function frame(type: string, data: Record<string, unknown>) {
  return "event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n";
}

function respond(res: ServerResponse, output = "fixture") {
  res.writeHead(200, { "content-type": "text/event-stream", authorization: "Bearer " + fixtureBearer, "x-upstream": "hidden" });
  res.end(frame("response.output_text.delta", { delta: output, ignored: fixtureBearer }) +
    frame("response.completed", { response: { status: "completed", ignored: fixtureBearer } }));
}

async function fixture(t: TestContext, auth = login, handle: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => respond(res)) {
  const root = mkdtempSync(join(tmpdir(), "ac-codex-broker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const received: Array<{ path: string | undefined; headers: IncomingMessage["headers"]; body: unknown; rawBody: string }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    received.push({ path: req.url, headers: req.headers, body: JSON.parse(rawBody), rawBody });
    handle(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => {
    upstream.closeAllConnections();
    return new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const active = new AbortController();
  const audit: CodexBrokerAudit[] = [];
  let admit!: () => void;
  const admitted = new Promise<void>((resolve) => { admit = resolve; });
  const server = createFakeCodexLoginBroker({
    upstreamPort: address.port, model, login: auth, signal: active.signal, audit: (event) => {
      audit.push(event);
      if (event.outcome === "admitted") admit();
    },
  });
  const socketPath = join(root, "b.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  t.after(() => {
    active.abort();
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  function send(body: unknown = valid, path = route, method = "POST") {
    return new Promise<{ status: number; body: string; headers: IncomingMessage["headers"] }>((resolve, reject) => {
      const client = request({ socketPath, path, method, headers: {
        "content-type": "application/json", authorization: "Bearer ignored", cookie: "ignored=yes", "chatgpt-account-id": "ignored",
      } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
        res.on("error", reject);
      });
      client.setTimeout(10_000, () => client.destroy(new Error("Fixture timeout.")));
      client.on("error", reject);
      client.end(JSON.stringify(body));
    });
  }
  return { received, audit, send, active, socketPath, admitted };
}

test("Codex broker re-originates a single bounded response request with host-only authorization", async (t) => {
  const { received, audit, send } = await fixture(t);
  const result = await send();
  assert.equal(result.status, 200);
  assert.equal(result.headers.authorization, undefined);
  assert.equal(result.headers["x-upstream"], undefined);
  assert.equal(result.body, frame("response.output_text.delta", { delta: "fixture" }) + frame("response.completed", {}));
  assert.equal(await send().then((reply) => reply.status), 429);
  assert.equal(received.length, 1);
  assert.equal(received[0].path, "/backend-api/codex/responses");
  assert.equal(received[0].headers.authorization, "Bearer " + fixtureBearer);
  assert.equal(received[0].headers.cookie, undefined);
  assert.equal(received[0].headers["chatgpt-account-id"], undefined);
  assert.deepEqual(received[0].body, { ...valid, store: false, max_output_tokens: 512, reasoning: { effort: "high" } });
  assert.deepEqual(audit, [
    { outcome: "admitted", inputBytes: 24 },
    { outcome: "completed", outputBytes: 7 },
    { outcome: "budget-exhausted" },
  ]);
});

test("Codex broker rejects other routes, methods, fields, models and oversized input", async (t) => {
  const { received, send } = await fixture(t);
  assert.equal((await send(valid, "/v1/responses?redirect=1")).status, 404);
  assert.equal((await send(valid, "/oauth/token")).status, 404);
  assert.equal((await send(valid, route, "GET")).status, 404);
  assert.equal((await send({ ...valid, tools: [{ type: "web_search" }] })).status, 400);
  assert.equal((await send({ ...valid, model: "other-model" })).status, 400);
  assert.equal((await send({ ...valid, input: "x".repeat(4097) })).status, 400);
  assert.equal((await send({ ...valid, input: "x".repeat(8192) })).status, 413);
  assert.equal(received.length, 0);
});

test("Codex broker caps the final serialized upstream request at 8 KiB", async (t) => {
  const { received, audit, send } = await fixture(t);
  const upstream = { ...valid, store: false, max_output_tokens: 512, reasoning: { effort: "high" } };
  const overhead = Buffer.byteLength(JSON.stringify({ ...upstream, input: "" }));
  const escaped = 8192 - overhead - 4096;
  const boundary = "\n".repeat(escaped) + "x".repeat(4096 - escaped);
  const oversized = "\n" + boundary.slice(0, -1);
  assert.equal(Buffer.byteLength(boundary), 4096);
  assert.ok(Buffer.byteLength(JSON.stringify({ ...valid, input: oversized })) <= 8192);
  assert.equal(Buffer.byteLength(JSON.stringify({ ...upstream, input: oversized })), 8193);
  assert.equal((await send({ ...valid, input: oversized })).status, 413);
  assert.equal(received.length, 0);
  assert.deepEqual(audit, [{ outcome: "denied" }]);
  assert.equal((await send({ ...valid, input: boundary })).status, 200);
  assert.deepEqual(received[0].body, { ...upstream, input: boundary });
  assert.equal(Buffer.byteLength(received[0].rawBody), 8192);
  assert.equal(received[0].headers["content-length"], "8192");
});

test("Codex broker keeps the worker socket open through a five-second upstream response", async (t) => {
  const { send, received } = await fixture(t, login, (_req, res) => {
    const delayed = setTimeout(() => respond(res), 5000);
    res.once("close", () => clearTimeout(delayed));
  });
  assert.equal((await send()).status, 200);
  assert.equal(received.length, 1);
});

test("Codex broker refreshes an expiring fake lease once and never retries an upstream refusal", async (t) => {
  let refreshes = 0;
  const { send, received, audit } = await fixture(t, {
    current: () => ({ ...lease(), expiresAt: Date.now() + 1 }),
    refresh: async () => { refreshes++; return lease(); },
  }, (_req, res) => res.writeHead(401).end(fixtureBearer));
  const refusal = await send();
  assert.equal(refusal.status, 502);
  assert.equal(refusal.body, "");
  assert.equal((await send()).status, 429);
  assert.equal(refreshes, 1);
  assert.equal(received.length, 1);
  assert.ok(audit.some(({ outcome }) => outcome === "refreshed"));
  assert.ok(audit.some(({ outcome }) => outcome === "upstream-refused"));
});

test("Codex broker withholds a request without a current lease and after cancellation", async (t) => {
  const { send, received, active } = await fixture(t, { current: () => undefined, refresh: async () => undefined });
  assert.equal((await send()).status, 503);
  active.abort();
  assert.equal((await send()).status, 410);
  assert.equal(received.length, 0);
});

test("Codex broker records login failure when refresh throws", async (t) => {
  const { send, audit, received } = await fixture(t, {
    current: () => undefined, refresh: async () => { throw new Error("Fixture login failure."); },
  });
  assert.equal((await send()).status, 503);
  assert.deepEqual(audit.map(({ outcome }) => outcome), ["admitted", "login-unavailable"]);
  assert.equal(received.length, 0);
});

test("Codex broker records cancellation between admission and an upstream send", async (t) => {
  const { send, active, audit, received } = await fixture(t, {
    current: () => { active.abort(); return lease(); }, refresh: async () => undefined,
  });
  assert.equal((await send()).status, 410);
  assert.deepEqual(audit.map(({ outcome }) => outcome), ["admitted", "cancelled"]);
  assert.equal(received.length, 0);
});

for (const reason of ["deadline", "cancellation"] as const) {
  test(`Codex broker tracks a refresh through ${reason} until it settles`, { timeout: 8000 }, async (t) => {
    let started!: () => void;
    let aborted!: () => void;
    let settle!: () => void;
    const refreshing = new Promise<void>((resolve) => { started = resolve; });
    const abortObserved = new Promise<void>((resolve) => { aborted = resolve; });
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    let attempts = 0;
    const { send, active, audit, received } = await fixture(t, {
      current: () => undefined,
      async refresh(signal) {
        attempts++;
        signal.addEventListener("abort", aborted, { once: true });
        started();
        await settled;
        return lease();
      },
    });
    const response = send();
    try {
      await refreshing;
      if (reason === "cancellation") active.abort();
      await abortObserved;
      assert.equal(await Promise.race([response.then(() => "unwatched"),
        new Promise<string>((resolve) => setTimeout(() => resolve("tracked"), 50))]), "tracked");
      if (reason === "deadline") assert.equal((await send()).status, 429);
      assert.equal(attempts, 1);
    } finally {
      settle();
    }
    assert.equal((await response).status, reason === "deadline" ? 503 : 410);
    const outcomes = audit.map(({ outcome }) => outcome);
    assert.deepEqual(outcomes, reason === "deadline"
      ? ["admitted", "login-unavailable", "busy"] : ["admitted", "cancelled"]);
    assert.equal(received.length, 0);
  });
}

test("Codex brokers sharing a host login wait on one in-flight refresh", async (t) => {
  let settle!: () => void;
  const gate = new Promise<void>((resolve) => { settle = resolve; });
  let attempts = 0;
  const shared: FakeCodexLogin = {
    current: () => undefined,
    async refresh() { attempts++; await gate; return lease(); },
  };
  const first = await fixture(t, shared);
  const second = await fixture(t, shared);
  const responses = [first.send(), second.send()];
  try {
    await Promise.all([first.admitted, second.admitted]);
    assert.equal(attempts, 1);
  } finally {
    settle();
    await Promise.all(responses);
  }
  assert.deepEqual((await Promise.all(responses)).map(({ status }) => status), [200, 200]);
});

test("an unsettled Codex refresh records the deadline once while keeping its slot", { timeout: 8000 }, async (t) => {
  let expired!: () => void;
  let settle!: () => void;
  const deadline = new Promise<void>((resolve) => { expired = resolve; });
  const held = new Promise<void>((resolve) => { settle = resolve; });
  const { send, audit, received, active } = await fixture(t, {
    current: () => undefined,
    async refresh(signal) {
      signal.addEventListener("abort", expired, { once: true });
      await held;
      return lease();
    },
  });
  const response = send();
  try {
    await deadline;
    assert.deepEqual(audit.map(({ outcome }) => outcome), ["admitted", "login-unavailable"]);
    assert.equal((await send()).status, 429);
    active.abort();
    assert.equal(received.length, 0);
  } finally {
    settle();
    await response;
  }
  assert.deepEqual(audit.map(({ outcome }) => outcome), ["admitted", "login-unavailable", "busy"]);
});

test("Codex broker records a fixed denial for a body deadline", async (t) => {
  const { socketPath, audit, received } = await fixture(t);
  await new Promise<void>((resolve) => {
    const client = request({ socketPath, path: route, method: "POST", headers: { "content-type": "application/json" } });
    client.on("error", () => resolve());
    client.once("close", () => resolve());
    client.write("{");
  });
  assert.deepEqual(audit, [{ outcome: "denied" }]);
  assert.equal(received.length, 0);
});

test("Codex broker rejects concurrent input and closes its upstream request when cancelled", async (t) => {
  let admit!: () => void;
  let finish!: () => void;
  const admitted = new Promise<void>((resolve) => { admit = resolve; });
  const closed = new Promise<void>((resolve) => { finish = resolve; });
  const { send, active, received } = await fixture(t, login, (_req, res) => {
    res.once("close", finish);
    admit();
  });
  const pending = send();
  await admitted;
  assert.equal((await send()).status, 429);
  active.abort();
  assert.equal((await pending).status, 410);
  await closed;
  assert.equal(received.length, 1);
});

test("Codex broker rejects a redirect and an echoed bearer across output events", async (t) => {
  await t.test("redirect", async (t) => {
    const { send, received } = await fixture(t, login, (_req, res) => res.writeHead(307, { location: "/forbidden" }).end());
    assert.equal((await send()).status, 502);
    assert.equal(received.length, 1);
  });
  await t.test("echo", async (t) => {
    const { send } = await fixture(t, login, (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frame("response.output_text.delta", { delta: fixtureBearer.slice(0, 12) }) +
        frame("response.output_text.delta", { delta: fixtureBearer.slice(12) }) +
        frame("response.completed", { response: { status: "completed" } }));
    });
    const result = await send();
    assert.equal(result.status, 502);
    assert.equal(result.body, "");
  });
  await t.test("response cap", async (t) => {
    const { send } = await fixture(t, login, (_req, res) => respond(res, "x".repeat(32 * 1024)));
    const result = await send();
    assert.equal(result.status, 502);
    assert.equal(result.body, "");
  });
  await t.test("incomplete terminal response", async (t) => {
    const { send } = await fixture(t, login, (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frame("response.output_text.delta", { delta: "partial" }) +
        frame("response.completed", { response: { status: "incomplete" } }));
    });
    assert.equal((await send()).status, 502);
  });
});
