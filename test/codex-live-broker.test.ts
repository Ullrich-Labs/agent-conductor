import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { RequestOptions } from "node:https";
import { connect, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { createHostCodexBroker, readHostCodexLogin } from "../src/runtime/runner/host-codex-broker.ts";
import { pinCodexProvider, type ProviderSend } from "../src/runtime/runner/pinned-codex-provider.ts";
import { assertDirectCodexBrokerEnvironment, startLiveCodexBroker, verifyCodexProviderCa } from "../src/runtime/runner/codex-live-broker.ts";

import { openCodexBrokerDirectory } from "../src/runtime/runner/codex-broker-directory.ts";
import { planWorkerSandbox } from "../src/runtime/runner/worker-sandbox.ts";

const route = { host: "model.example.invalid", path: "/approved/responses", addresses: ["93.184.215.14"] };
const refresh = { host: "login.example.invalid", path: "/approved/refresh", addresses: ["93.184.215.15"], clientId: "fixture" };
const now = 1_000_000;
const login = { bearer: "host-only-sentinel", account: "host-account-sentinel", expiresAt: now + 61_000 };
const completed = 'data: {"type":"response.completed","response":{"status":"completed","account":"host-account-sentinel","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"READY"}]}]}}\n\n';

function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "live-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

function trustedDirectory(t: TestContext) {
  const root = mkdtempSync(join(homedir(), "broker-test-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

function payload(size = 500) {
  const serialize = (padding: string) => JSON.stringify({
    model: "gpt-6.2-sol", stream: true, store: false, reasoning: { effort: "high" },
    input: [
      { type: "message", role: "developer", content: [{ type: "input_text", text: padding }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "Reply with exactly READY." }] },
    ],
  });
  return serialize("p".repeat(size - Buffer.byteLength(serialize(""))));
}

function request(body: string, path = "/v1/responses", method = "POST") {
  return [
    method + " " + path + " HTTP/1.1", "Host: another-host.invalid", "Content-Type: application/json",
    "X-Rehearsal-Native-Pid: 3 native", "ChatGPT-Account-Id: worker-account-sentinel",
    "Authorization: worker-auth-sentinel", "Session-Id: worker-session-sentinel",
    "Content-Length: " + Buffer.byteLength(body), "", body,
  ].join("\r\n");
}

function fakeProvider(statusCode = 200, body = completed) {
  const calls: { options: RequestOptions; body: string }[] = [];
  const send: ProviderSend = async (options, bodySent) => {
    calls.push({ options, body: bodySent });
    return Object.assign(Readable.from([Buffer.from(body)]), {
      statusCode,
      headers: {
        "content-type": "text/event-stream", location: "/unapproved/retry",
        "chatgpt-account-id": login.account, authorization: login.bearer, "set-cookie": ["cookie-sentinel"],
      },
    });
  };
  return { send, calls };
}

const resolveModel = async (host: string) => {
  assert.equal(host, route.host);
  return [...route.addresses];
};

async function worker(t: TestContext, inputs: {
  send: ProviderSend; readTime?: () => number; refreshEnabled?: boolean; requests?: string;
}) {
  const resolved: string[] = [];
  const provider = await pinCodexProvider({ responses: route, ...(inputs.refreshEnabled && { refresh }) },
    "fixture CA", {
      resolve: async (host) => {
        resolved.push(host);
        return host === refresh.host ? [...refresh.addresses] : resolveModel(host);
      },
      send: inputs.send,
    });
  const lease = inputs.refreshEnabled ? { ...login, refreshToken: "fixture-r" } : login;
  const server = createHostCodexBroker({ provider, login: lease, signal: new AbortController().signal, now: inputs.readTime ?? (() => now) });
  const socket = join(directory(t), "p.sock");
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(socket);
  await once(server, "listening");
  const bridge = connect(socket);
  t.after(() => bridge.destroy());
  const [ack] = await once(bridge, "data");
  assert.equal(String(ack), "R");
  bridge.write(inputs.requests ?? request(payload()));
  const chunks: Buffer[] = [];
  for await (const chunk of bridge) chunks.push(chunk as Buffer);
  return { response: Buffer.concat(chunks).toString(), resolved, socket };
}

test("live mode is off by default and an explicit flag still requires the owner file", async (t) => {
  const root = trustedDirectory(t);
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({}), { mode: 0o600 });
  await assert.rejects(startLiveCodexBroker(config, AbortSignal.timeout(3000)), /disabled/);
  writeFileSync(config, JSON.stringify({ live: true, responses: route }), { mode: 0o600 });
  // There is no login, CA file, approval file, or provider listener.
  await assert.rejects(startLiveCodexBroker(config, AbortSignal.timeout(3000)), /owner approval/i);
});

test("the broker pins an allowlisted TLS destination, drops headers both ways, and admits one request", async (t) => {
  const fake = fakeProvider();
  const body = payload(65_536);
  const { response, resolved, socket } = await worker(t, { send: fake.send, requests: request(body) + request(body) });
  assert.match(response, /^HTTP\/1.1 200 /);
  assert.equal((response.match(/HTTP\/1.1 200 /g) ?? []).length, 1);
  assert.match(response, /"delta":"READY"/);
  assert.doesNotMatch(response, /sentinel|location:/i);
  assert.deepEqual(resolved, [route.host]);
  assert.equal(fake.calls.length, 1);
  const [{ options, body: sent }] = fake.calls;
  assert.equal(sent, body);
  assert.equal(options.hostname, route.addresses[0]);
  assert.equal(options.servername, route.host);
  assert.equal(options.port, 443);
  assert.equal(options.path, route.path);
  assert.equal(options.method, "POST");
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.agent, false);
  assert.equal(options.ca, "fixture CA");
  assert.deepEqual(options.headers, {
    host: route.host, authorization: "Bearer " + login.bearer, accept: "text/event-stream",
    "content-type": "application/json", "content-length": 65_536,
  });
  const retry = connect(socket);
  t.after(() => retry.destroy());
  const [error] = await once(retry, "error");
  assert.ok(["ENOENT", "ECONNREFUSED"].includes(error.code));
});

test("broker refuses unpinned DNS, including a mixed set, before opening a connection", async () => {
  const fake = fakeProvider();
  for (const addresses of [[], ["127.0.0.1"], [...route.addresses, "93.184.215.16"]]) {
    await assert.rejects(pinCodexProvider({ responses: route }, "fixture CA", {
      resolve: async () => addresses, send: fake.send,
    }), /pin/i);
  }
  assert.deepEqual(fake.calls, []);
});

test("refresh cannot reuse the approved model destination", async () => {
  const fake = fakeProvider();
  await assert.rejects(pinCodexProvider({ responses: route, refresh: { ...route, clientId: refresh.clientId } }, "fixture CA", {
    resolve: async () => assert.fail("Duplicate destinations must fail before DNS"),
    send: fake.send,
  }), /distinct/i);
  assert.deepEqual(fake.calls, []);
});

test("the broker refuses redirects from the fake provider without a second connection", async (t) => {
  const fake = fakeProvider(307);
  const { response } = await worker(t, { send: fake.send });
  assert.match(response, /^HTTP\/1.1 502 /);
  assert.doesNotMatch(response, /sentinel|location:|READY/i);
  assert.equal(fake.calls.length, 1);
});

for (const scenario of [
  { name: "another route", request: request(payload(), "/oauth/token"), status: 404 },
  { name: "another method", request: request(payload(), "/v1/responses", "PUT"), status: 404 },
  { name: "an absolute URL", request: request(payload(), "http:" + "//another-host.invalid/v1/responses"), status: 404 },
  { name: "oversize input", request: request(payload(65_537)), status: 413 },
]) {
  test("the broker refuses " + scenario.name + " and spends the worker attempt", async (t) => {
    const fake = fakeProvider();
    const { response } = await worker(t, { send: fake.send, requests: scenario.request + request(payload()) });
    assert.match(response, new RegExp("^HTTP/1.1 " + scenario.status + " "));
    assert.deepEqual(fake.calls, []);
  });
}

test("the broker cannot start with less than 60 seconds left, even with refresh set up", async () => {
  const fake = fakeProvider();
  const provider = await pinCodexProvider({ responses: route, refresh }, "fixture CA", {
    resolve: async (host) => host === refresh.host ? [...refresh.addresses] : resolveModel(host),
    send: fake.send,
  });
  assert.throws(() => createHostCodexBroker({ provider, login: { ...login, expiresAt: now + 59_999 },
    signal: new AbortController().signal, now: () => now }), /login/i);
  assert.deepEqual(fake.calls, []);
});

test("when a lease becomes too short before admission, default policy sends no refresh or model request", async (t) => {
  const fake = fakeProvider();
  let currentTime = now;
  const { response, resolved } = await worker(t, { send: fake.send, readTime: () => {
    const value = currentTime;
    currentTime = now + 1001;
    return value;
  } });
  assert.match(response, /^HTTP\/1.1 503 /);
  assert.deepEqual(resolved, [route.host]);
  assert.deepEqual(fake.calls, []);
});

function fakeJwt(account: string, exp: number) {
  const claims = { exp, ["https:" + "//api.openai.com/auth"]: { chatgpt_account_id: account } };
  return "fixture." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".unsigned";
}

test("the broker uses only the approved account's access lease and does not select a stored refresh value by default", () => {
  const bearer = fakeJwt(login.account, 1061);
  const auth = { auth_mode: "chatgpt", tokens: {
    account_id: login.account, access_token: bearer, refresh_token: "fixture-r",
  } };
  assert.deepEqual(readHostCodexLogin(JSON.stringify(auth), login.account, false), {
    account: login.account, bearer: auth.tokens.access_token, expiresAt: now + 61_000,
  });
  auth.tokens.access_token = fakeJwt("different-account", 1061);
  assert.throws(() => readHostCodexLogin(JSON.stringify(auth), login.account, false), /claims/);
});

test("a separately pinned refresh can run once after startup and its response stays on the host", async (t) => {
  const fake = fakeProvider();
  let currentTime = now;
  const freshBearer = fakeJwt(login.account, 1200);
  const calls: { options: RequestOptions; body: string }[] = [];
  const send: ProviderSend = async (options, body) => {
    calls.push({ options, body });
    if (options.path === refresh.path) {
      return Object.assign(Readable.from([Buffer.from(JSON.stringify({ access_token: freshBearer }))]), {
        statusCode: 200, headers: { "content-type": "application/json" },
      });
    }
    return fake.send(options, body);
  };
  const { response, resolved } = await worker(t, { send, refreshEnabled: true, readTime: () => {
    const value = currentTime;
    currentTime = now + 1001;
    return value;
  } });
  assert.match(response, /^HTTP\/1.1 200 /);
  assert.ok(!response.includes(freshBearer));
  assert.deepEqual(resolved, [route.host, refresh.host]);
  assert.deepEqual(calls.map(({ options }) => [options.hostname, options.servername, options.path]), [
    [refresh.addresses[0], refresh.host, refresh.path], [route.addresses[0], route.host, route.path],
  ]);
  assert.equal(calls[0].body, '{"client_id":"fixture","grant_type":"refresh_token","refresh_token":"fixture-r"}');
  const { headers } = fake.calls[0].options;
  assert.ok(headers && "authorization" in headers);
  assert.equal(headers.authorization, "Bearer " + freshBearer);
});

test("the broker refuses provider text that differs from the fixed trial reply", async (t) => {
  const fake = fakeProvider(200, completed.replace("READY", login.bearer));
  const { response } = await worker(t, { send: fake.send });
  assert.match(response, /^HTTP\/1.1 502 /);
  assert.doesNotMatch(response, /sentinel/);
  assert.equal(fake.calls.length, 1);
});

test("a canonical CLI home alias cannot expose the broker directory to the worker", async (t) => {
  const root = trustedDirectory(t);
  const cliHome = join(root, "cli-home");
  const state = join(cliHome, "private-broker");
  mkdirSync(cliHome, { mode: 0o700 });
  mkdirSync(state, { mode: 0o700 });
  const alias = join(root, "home-alias");
  symlinkSync(cliHome, alias);
  const config = join(state, "config.json");
  writeFileSync(config, '{"live":true}', { mode: 0o600 });
  const tree = join(root, "tree");
  mkdirSync(join(tree, "checkout"), { recursive: true });
  const launch = { home: root, executable: process.execPath, environment: {}, args: [],
    nativeStore: { path: alias } };
  writeFileSync(join(root, "config.toml"), "", { mode: 0o600 });
  const plan = planWorkerSandbox(launch, true, tree, root, {
    home: alias, socket: join(state, "provider.sock"),
  });
  await assert.rejects(startLiveCodexBroker(config, AbortSignal.timeout(3000), plan), /worker mount/i);
  assert.equal(existsSync(join(state, "approval-spent")), false);
});

test("only the exact broker socket may overlap the worker's actual mount sources", async (t) => {
  const root = trustedDirectory(t);
  const state = join(root, "broker");
  const home = join(root, "worker-home");
  const tree = join(root, "tree");
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(tree, "checkout"), { recursive: true });
  writeFileSync(join(home, "config.toml"), "", { mode: 0o600 });
  const config = join(state, "config.json");
  writeFileSync(config, '{"live":true}', { mode: 0o600 });
  const launch = { home, executable: process.execPath, environment: {}, args: [], nativeStore: { path: home } };
  const normal = planWorkerSandbox(launch, true, tree, root, { home, socket: join(state, "provider.sock") });
  await assert.rejects(startLiveCodexBroker(config, AbortSignal.timeout(3000), normal), /shares the broker mount/i);
  const wrongSocket = planWorkerSandbox(launch, true, tree, root, { home, socket: join(state, "other.sock") });
  await assert.rejects(startLiveCodexBroker(config, AbortSignal.timeout(3000), wrongSocket), /worker mount/i);
  const executable = join(state, "executable");
  writeFileSync(executable, "", { mode: 0o700 });
  const privateExecutable = planWorkerSandbox({ ...launch, executable }, true, tree, root, {
    home, socket: join(state, "provider.sock"),
  });
  await assert.rejects(startLiveCodexBroker(config, AbortSignal.timeout(3000), privateExecutable), /worker mount/i);
});

test("the broker refuses state under a group-writable ancestor before approval", async (t) => {
  const root = trustedDirectory(t);
  const state = join(root, "private-broker");
  mkdirSync(state, { mode: 0o700 });
  const config = join(state, "config.json");
  writeFileSync(config, '{"live":true}', { mode: 0o600 });
  chmodSync(root, 0o770);
  await assert.rejects(startLiveCodexBroker(config, AbortSignal.timeout(3000)), /directory ancestry/i);
  chmodSync(root, 0o700);
});

test("broker file operations stay anchored to the verified directory if its pathname is replaced", (t) => {
  const root = trustedDirectory(t);
  const broker = join(root, "broker");
  const original = join(root, "original");
  mkdirSync(broker, { mode: 0o700 });
  writeFileSync(join(broker, "fixture"), "original", { mode: 0o600 });
  const directory = openCodexBrokerDirectory(join(broker, "config.json"));
  t.after(() => directory.close());
  renameSync(broker, original);
  mkdirSync(broker, { mode: 0o700 });
  writeFileSync(join(broker, "fixture"), "replacement", { mode: 0o600 });
  assert.throws(() => directory.assertCurrent(), /directory changed/i);
  assert.equal(readFileSync(directory.entry("fixture"), "utf8"), "original");
  directory.spendApproval();
  assert.ok(existsSync(join(original, "approval-spent")));
  assert.ok(!existsSync(join(broker, "approval-spent")));
  assert.throws(() => directory.spendApproval(), { code: "EEXIST" });
});

test("the worker can reach the anchored broker socket by its verified path", async (t) => {
  const root = trustedDirectory(t);
  const directory = openCodexBrokerDirectory(join(root, "config.json"));
  t.after(directory.close);
  const broker = createServer((peer) => peer.end("fixture"));
  t.after(() => broker.close());
  const ready = once(broker, "listening");
  broker.listen(directory.entry("provider.sock"));
  await ready;
  directory.assertCurrent();
  const peer = connect(join(root, "provider.sock"));
  t.after(() => peer.destroy());
  const received: Buffer[] = [];
  for await (const chunk of peer) received.push(chunk as Buffer);
  assert.equal(Buffer.concat(received).toString(), "fixture");
  const closed = once(broker, "close");
  broker.close();
  await closed;
  assert.equal(existsSync(join(root, "provider.sock")), false);
});

test("the approved provider CA digest binds the exact bytes passed to TLS", async () => {
  const pem = Buffer.from("-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n");
  const digest = createHash("sha256").update(pem).digest("hex");
  assert.throws(() => verifyCodexProviderCa(Buffer.concat([pem, Buffer.from("\n")]), digest), /trust bundle digest/i);
  assert.throws(() => verifyCodexProviderCa(pem, ""), /trust bundle digest/i);
  const fake = fakeProvider();
  const provider = await pinCodexProvider({ responses: route }, verifyCodexProviderCa(pem, digest),
    { resolve: resolveModel, send: fake.send });
  (await provider.responses(payload(), AbortSignal.timeout(3000), login.bearer)).destroy();
  assert.deepEqual(fake.calls[0].options.ca, pem);
});

test("errors at both credential parse boundaries contain only fixed messages", () => {
  const sentinel = "synthetic-private-fragment";
  const malformed = "unexpected-" + sentinel;
  const check = (expected: string) => (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, expected);
    assert.doesNotMatch(error.stack ?? "", new RegExp(sentinel));
    assert.equal(error.cause, undefined);
    return true;
  };
  assert.throws(() => readHostCodexLogin(malformed, login.account, false), check("Invalid Codex subscription login JSON."));
  const badJwt = "fixture." + Buffer.from(malformed).toString("base64url") + ".unsigned";
  const auth = JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: login.account, access_token: badJwt } });
  assert.throws(() => readHostCodexLogin(auth, login.account, false), check("Invalid Codex access claims JSON."));
});

test("the broker refuses every environment proxy setting and the Node proxy switch", async (t) => {
  for (const name of ["NODE_USE_ENV_PROXY", "HTTPS_PROXY", "http_proxy", "ALL_PROXY"]) {
    assert.throws(() => assertDirectCodexBrokerEnvironment({ [name]: "" }, []), /proxy/i);
  }
  assert.throws(() => assertDirectCodexBrokerEnvironment({}, ["--use-env-proxy"]), /proxy/i);
  assert.doesNotThrow(() => assertDirectCodexBrokerEnvironment({}, []));
  const config = join(trustedDirectory(t), "config.json");
  writeFileSync(config, '{"live":true}', { mode: 0o600 });
  const previous = process.env.NODE_USE_ENV_PROXY;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_USE_ENV_PROXY;
    else process.env.NODE_USE_ENV_PROXY = previous;
  });
  process.env.NODE_USE_ENV_PROXY = "1";
  await assert.rejects(startLiveCodexBroker(config, AbortSignal.timeout(3000)), /proxy/i);
});
