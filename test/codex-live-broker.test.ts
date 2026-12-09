import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { RequestOptions } from "node:https";
import { connect, createServer, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as host from "../src/runtime/runner/host-codex-broker.ts";
import { pinCodexProvider, type ProviderSend } from "../src/runtime/runner/pinned-codex-provider.ts";
import * as liveBroker from "../src/runtime/runner/codex-live-broker.ts";

import * as brokerFiles from "../src/runtime/runner/codex-broker-directory.ts";
import { inspectLinuxMountSource } from "../src/runtime/runner/linux-mounts.ts";
import { planWorkerSandbox } from "../src/runtime/runner/worker-sandbox.ts";

const { openCodexBrokerDirectory } = brokerFiles;
const { assertDirectCodexBrokerEnvironment, startLiveCodexBroker, verifyCodexProviderCa } = liveBroker;
const { createHostCodexBroker, readHostCodexLogin } = host;
const route = { host: "model.example.invalid", path: "/approved/responses", addresses: ["93.184.215.14"] };
const refresh = { host: "login.example.invalid", path: "/approved/refresh", addresses: ["93.184.215.15"], clientId: "fixture" };
const now = 1_000_000;
const login = { bearer: "host-only-sentinel", account: "host-account-sentinel", expiresAt: now + 61_000 };
const completed = 'data: {"type":"response.completed","response":{"status":"completed","account":"host-account-sentinel","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"READY"}]}]}}\n\n';

function trialFixture(t: TestContext, existingBroker?: string) {
  const root = trustedDirectory(t);
  const broker = existingBroker ?? join(root, "broker");
  const stateRoot = join(root, "state");
  if (!existingBroker) mkdirSync(broker, { mode: 0o700 });
  mkdirSync(stateRoot, { mode: 0o700 });
  const identity = (path: string) => {
    const { dev, ino } = statSync(path, { bigint: true });
    return dev + ":" + ino;
  };
  const config = join(broker, "config.json");
  const id = "4cddf901-a79a-445b-a31c-50252ef1889e";
  const initial = JSON.stringify({ id, spent: 0, refreshPending: false });
  const state = { path: join(stateRoot, "attempts.json"), id,
    brokerIdentity: identity(broker), stateIdentity: identity(stateRoot),
    initialSha256: createHash("sha256").update(initial).digest("hex") };
  writeFileSync(state.path, initial, { mode: 0o600 });
  return { config, broker, state, initial };
}

test("the approved trial spends at most three attempts across process restarts", (t) => {
  const { config, state } = trialFixture(t);
  const module = new URL("../src/runtime/runner/codex-broker-directory.ts", import.meta.url).href;
  const code = `import { openCodexBrokerDirectory, openCodexTrialState } from ${JSON.stringify(module)};
    const directory = openCodexBrokerDirectory(process.argv[1]);
    let trial;
    try {
      trial = openCodexTrialState(directory, ${JSON.stringify(state)});
      const attempt = trial.reserveAttempt(3);
      if (process.argv[2] === "crash") process.kill(process.pid, "SIGKILL");
      process.stdout.write(String(attempt));
    } catch (error) {
      process.stderr.write(error.message);
      process.exitCode = 1;
    } finally {
      trial?.close();
      directory.close();
    }`;
  const run = (mode = "") => spawnSync(process.execPath, ["--input-type=module", "-e", code, config, mode], { encoding: "utf8" });
  const directory = openCodexBrokerDirectory(config);
  try {
    const trial = brokerFiles.openCodexTrialState(directory, state);
    try { assert.match(run().stderr, /already active/); }
    finally { trial.close(); }
  } finally {
    directory.close();
  }
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, "1");
  assert.equal(run("crash").signal, "SIGKILL");
  const third = run();
  assert.equal(third.status, 0, third.stderr);
  assert.equal(third.stdout, "3");
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /attempt limit/);
});

for (const fault of ["deleted marker", "rolled back record", "missing record", "replaced directory"] as const) {
  test("the trial budget fails closed after a " + fault, (t) => {
    const { config, broker, state, initial } = trialFixture(t);
    const withState = (use: (trial: ReturnType<typeof brokerFiles.openCodexTrialState>) => void) => {
      const directory = openCodexBrokerDirectory(config);
      try {
        const trial = brokerFiles.openCodexTrialState(directory, state);
        try { use(trial); }
        finally { trial.close(); }
      } finally {
        directory.close();
      }
    };
    withState((trial) => assert.equal(trial.reserveAttempt(3), 1));
    if (fault === "deleted marker") rmSync(join(broker, "approval-spent"));
    if (fault === "rolled back record") writeFileSync(state.path, initial);
    if (fault === "missing record") rmSync(state.path);
    if (fault === "replaced directory") {
      renameSync(broker, broker + "-old");
      mkdirSync(broker, { mode: 0o700 });
    }
    assert.throws(() => withState((trial) => trial.reserveAttempt(3)), /trial state|attempt records/i);
  });
}

test("a new reservation refuses while a prior sandbox process group survives the launcher", async (t) => {
  const { config, state } = trialFixture(t);
  const directory = openCodexBrokerDirectory(config);
  t.after(() => directory.close());
  const group = spawn("/usr/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
  const reaped = once(group, "close");
  t.after(async () => { group.kill("SIGKILL"); await reaped; });
  await once(group, "spawn");
  const trial = brokerFiles.openCodexTrialState(directory, state);
  try {
    assert.equal(trial.reserveAttempt(3), 1);
    trial.guardWorkerGroup(group.pid!);
  } finally {
    trial.close();
  }
  assert.throws(() => brokerFiles.openCodexTrialState(directory, state), /prior Codex worker group.*active/i);
  group.kill("SIGKILL");
  await reaped;
  const retry = brokerFiles.openCodexTrialState(directory, state);
  try { assert.equal(retry.reserveAttempt(3), 2); }
  finally { retry.close(); }
});

test("restart cleans the private login temporary file after a crash before rename", (t) => {
  const { config, broker, state } = trialFixture(t);
  const original = writeFixtureLogin(join(broker, "auth.json"));
  const module = new URL("../src/runtime/runner/codex-broker-directory.ts", import.meta.url).href;
  const code = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { openCodexBrokerDirectory, openCodexTrialState } from ${JSON.stringify(module)};
    const directory = openCodexBrokerDirectory(process.argv[1]);
    const trial = openCodexTrialState(directory, ${JSON.stringify(state)});
    trial.reserveAttempt(3);
    trial.beginRefresh();
    const rename = fs.renameSync;
    fs.renameSync = (source, target) => {
      if (target.endsWith('/auth.json')) process.kill(process.pid, 'SIGKILL');
      else rename(source, target);
    };
    syncBuiltinESMExports();
    directory.replaceLogin(directory.readLogin(), 'synthetic-only-interrupted-write');
  `;
  const crash = spawnSync(process.execPath, ["--input-type=module", "-e", code, config], { encoding: "utf8" });
  assert.equal(crash.signal, "SIGKILL", crash.stderr);
  const temporaryFiles = () => readdirSync(broker).filter((name) => name.startsWith(".codex-write-"));
  assert.equal(temporaryFiles().length, 1);
  const directory = openCodexBrokerDirectory(config);
  try {
    assert.throws(() => brokerFiles.openCodexTrialState(directory, state), /needs owner re-login or reconciliation/);
    assert.deepEqual(temporaryFiles(), []);
    assert.equal(JSON.parse(readFileSync(join(broker, "auth.json"), "utf8")).tokens.access_token, original);
    const pending = JSON.parse(readFileSync(state.path, "utf8"));
    assert.equal(pending.refreshPending, true);
    assert.equal(pending.spent, 1);
    writeFixtureLogin(join(broker, "auth.json"));
    writeFileSync(state.path, JSON.stringify({ ...pending, refreshPending: false }));
    const reconciled = brokerFiles.openCodexTrialState(directory, state);
    try { assert.equal(reconciled.reserveAttempt(3), 2); }
    finally { reconciled.close(); }
  } finally {
    directory.close();
  }
});

test("locked recovery refuses a symlink in the private temporary-file namespace", (t) => {
  const { config, broker, state } = trialFixture(t);
  const unrelated = join(broker, "fixture");
  writeFileSync(unrelated, "fixture stays intact", { mode: 0o600 });
  symlinkSync(unrelated, join(broker, ".codex-write-3dc7f0a5-775b-4505-a355-a0cf53cf7c7f"));
  const directory = openCodexBrokerDirectory(config);
  try { assert.throws(() => brokerFiles.openCodexTrialState(directory, state), /unsafe Codex recovery file/i); }
  finally { directory.close(); }
  assert.equal(readFileSync(unrelated, "utf8"), "fixture stays intact");
});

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
  send: ProviderSend; readTime?: () => number; refreshEnabled?: boolean; requests?: string; loginFile?: string;
  trial?: ReturnType<typeof trialFixture>["state"]; connected?: (bridge: Socket) => void;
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
  const store = inputs.loginFile && openCodexBrokerDirectory(inputs.loginFile);
  const trial = store && brokerFiles.openCodexTrialState(store, inputs.trial ?? trialFixture(t, store.path).state);
  let closeStore = () => {
    try { if (trial) trial.close(); }
    finally { if (store) store.close(); }
  };
  t.after(() => closeStore());
  if (trial) trial.reserveAttempt(3);
  const credentials = store ? host.openHostCodexLogin(store, lease.account, !!inputs.refreshEnabled, trial || undefined) : { login: lease };
  const { server, whenIdle, needsReconciliation } = createHostCodexBroker({ provider, ...credentials, signal: new AbortController().signal, now: inputs.readTime ?? (() => now) });
  const socket = join(directory(t), "p.sock");
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(socket);
  await once(server, "listening");
  const bridge = connect(socket);
  t.after(() => bridge.destroy());
  const [ack] = await once(bridge, "data");
  assert.equal(String(ack), "R");
  inputs.connected?.(bridge);
  bridge.write(inputs.requests ?? request(payload()));
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of bridge) chunks.push(chunk as Buffer);
  } catch (error) {
    if (!inputs.connected || (error as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") throw error;
  }
  await whenIdle();
  closeStore();
  closeStore = () => {};
  return { response: Buffer.concat(chunks).toString(), resolved, socket, needsReconciliation: needsReconciliation?.() };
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
  const loginFile = join(trustedDirectory(t), "auth.json");
  const oldBearer = fakeJwt(login.account, 1061);
  const oldId = "fixture-old-id";
  const renewal = "fixture-rotated-refresh";
  const newId = "fixture-rotated-id";
  const oldTokens = { account_id: login.account, access_token: oldBearer, refresh_token: "fixture-r", id_token: oldId };
  writeFileSync(loginFile, JSON.stringify({ auth_mode: "chatgpt", tokens: oldTokens }), { mode: 0o600 });
  const previous = openSync(loginFile, "r");
  t.after(() => closeSync(previous));
  const before = fstatSync(previous);
  const calls: { options: RequestOptions; body: string }[] = [];
  const send: ProviderSend = async (options, body) => {
    calls.push({ options, body });
    if (options.path === refresh.path) {
      return Object.assign(Readable.from([Buffer.from(JSON.stringify({ access_token: freshBearer,
        refresh_token: renewal, id_token: newId }))]), {
        statusCode: 200, headers: { "content-type": "application/json" },
      });
    }
    const file = statSync(loginFile);
    assert.equal(file.mode & 0o777, 0o600);
    assert.notEqual(file.ino, before.ino);
    assert.deepEqual(JSON.parse(readFileSync(loginFile, "utf8")), { auth_mode: "chatgpt", tokens: {
      ...oldTokens, access_token: freshBearer, refresh_token: renewal, id_token: newId,
    } });
    return fake.send(options, body);
  };
  const { response, resolved } = await worker(t, { send, refreshEnabled: true, loginFile, readTime: () => {
    const value = currentTime;
    currentTime = now + 1001;
    return value;
  } });
  assert.match(response, /^HTTP\/1.1 200 /);
  assert.ok(!response.includes(freshBearer));
  assert.doesNotMatch(response, /fixture-(rotated|old)/);
  assert.deepEqual(resolved, [route.host, refresh.host]);
  assert.deepEqual(calls.map(({ options }) => [options.hostname, options.servername, options.path]), [
    [refresh.addresses[0], refresh.host, refresh.path], [route.addresses[0], route.host, route.path],
  ]);
  assert.equal(calls[0].body, '{"client_id":"fixture","grant_type":"refresh_token","refresh_token":"fixture-r"}');
  const { headers } = fake.calls[0].options;
  assert.ok(headers && "authorization" in headers);
  assert.equal(headers.authorization, "Bearer " + freshBearer);
});

function refreshClock() {
  let read = false;
  return () => {
    const value = read ? now + 1001 : now;
    read = true;
    return value;
  };
}

function writeFixtureLogin(path: string) {
  const bearer = fakeJwt(login.account, 1061);
  writeFileSync(path, JSON.stringify({ auth_mode: "chatgpt",
    tokens: { account_id: login.account, access_token: bearer, refresh_token: "fixture-r" } }), { mode: 0o600 });
  return bearer;
}

test("a worker disconnect cannot cancel a pending token rotation", async (t) => {
  const { broker, state } = trialFixture(t);
  const loginFile = join(broker, "auth.json");
  writeFixtureLogin(loginFile);
  let peer: Socket;
  const renewal = "fixture-disconnect-rotation";
  const bearer = fakeJwt(login.account, 1200);
  const { needsReconciliation, response } = await worker(t, {
    loginFile, trial: state, refreshEnabled: true, readTime: refreshClock(), connected: (bridge) => { peer = bridge; },
    send: async (options) => {
      assert.equal(options.path, refresh.path);
      assert.equal(JSON.parse(readFileSync(state.path, "utf8")).refreshPending, true);
      peer.destroy();
      await delay(40);
      assert.equal(options.signal?.aborted, false);
      return Object.assign(Readable.from([Buffer.from(JSON.stringify({ access_token: bearer, refresh_token: renewal }))]), {
        statusCode: 200, headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(response, "");
  assert.equal(needsReconciliation, false);
  assert.equal(JSON.parse(readFileSync(state.path, "utf8")).refreshPending, false);
  assert.equal(JSON.parse(readFileSync(loginFile, "utf8")).tokens.refresh_token, renewal);
});

for (const fault of ["invalid access", "write failure"] as const) {
  test("an ambiguous refresh with " + fault + " blocks the next attempt", async (t) => {
    const { broker, config, state } = trialFixture(t);
    const loginFile = join(broker, "auth.json");
    const original = writeFixtureLogin(loginFile);
    const renewal = "fixture-rotation-sentinel";
    const bearer = fault === "invalid access" ? "fixture-invalid-access" : fakeJwt(login.account, 1200);
    const { response, needsReconciliation } = await worker(t, {
      loginFile, trial: state, refreshEnabled: true, readTime: refreshClock(),
      send: async (options) => {
        assert.equal(options.path, refresh.path);
        if (fault === "write failure") writeFileSync(loginFile, "fixture-external-update");
        return Object.assign(Readable.from([Buffer.from(JSON.stringify({ access_token: bearer, refresh_token: renewal }))]), {
          statusCode: 200, headers: { "content-type": "application/json" },
        });
      },
    });
    assert.match(response, /^HTTP\/1.1 502 /);
    assert.doesNotMatch(response, /sentinel|invalid-access|external-update/);
    assert.equal(needsReconciliation, true);
    if (fault === "invalid access") {
      const tokens = JSON.parse(readFileSync(loginFile, "utf8")).tokens;
      assert.equal(tokens.refresh_token, renewal);
      assert.equal(tokens.access_token, original);
    } else {
      assert.equal(readFileSync(loginFile, "utf8"), "fixture-external-update");
      assert.ok(!readdirSync(broker).some((name) => name.startsWith(".codex-write-")));
    }
    const reopened = openCodexBrokerDirectory(config);
    try {
      assert.throws(() => brokerFiles.openCodexTrialState(reopened, state), /^Error: Codex refresh needs owner re-login or reconciliation\.$/);
    } finally {
      reopened.close();
    }
  });
}

test("refresh DNS must match its own pins before any provider request", async () => {
  const fake = fakeProvider();
  await assert.rejects(pinCodexProvider({ responses: route, refresh }, "fixture CA", {
    resolve: async (host) => host === refresh.host ? [...refresh.addresses, ...route.addresses] : resolveModel(host),
    send: fake.send,
  }), /DNS did not match address pins/);
  assert.equal(fake.calls.length, 0);
});

for (const failure of ["redirect", "transport", "malformed"] as const) {
  test("refresh " + failure + " leaves the login intact and gives the worker a fixed error", async (t) => {
    const sentinel = "fixture-private-refresh-sentinel";
    const loginFile = join(trustedDirectory(t), "auth.json");
    const bearer = fakeJwt(login.account, 1061);
    const original = JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: login.account,
      access_token: bearer, refresh_token: sentinel } });
    writeFileSync(loginFile, original, { mode: 0o600 });
    const calls: string[] = [];
    const send: ProviderSend = async (options) => {
      calls.push(options.path ?? "");
      if (failure === "transport") throw new Error(sentinel);
      return Object.assign(Readable.from([Buffer.from(sentinel)]), {
        statusCode: failure === "redirect" ? 307 : 200,
        headers: { "content-type": "application/json", location: "/" + sentinel },
      });
    };
    let currentTime = now;
    const { response } = await worker(t, { send, refreshEnabled: true, loginFile, readTime: () => {
      const value = currentTime;
      currentTime = now + 1001;
      return value;
    } });
    assert.match(response, /^HTTP\/1.1 502 /);
    assert.doesNotMatch(response, /sentinel|location:|READY/i);
    assert.deepEqual(calls, [refresh.path]);
    assert.equal(readFileSync(loginFile, "utf8"), original);
  });
}

test("the broker refuses provider text that differs from the fixed trial reply", async (t) => {
  const fake = fakeProvider(200, completed.replace("READY", login.bearer));
  const { response } = await worker(t, { send: fake.send });
  assert.match(response, /^HTTP\/1.1 502 /);
  assert.doesNotMatch(response, /sentinel/);
  assert.equal(fake.calls.length, 1);
});

test("the broker refuses an unapproved caller before invoking its mount plan", async (t) => {
  const { config } = trialFixture(t);
  writeFileSync(config, '{"live":true}', { mode: 0o600 });
  let called = false;
  const rejectMountAccess = () => {
    called = true;
    throw new Error("Unexpected mount callback");
  };
  const plan = { args: [], brokerArgs: rejectMountAccess, checkLiveBrokerMounts: rejectMountAccess,
    pinLiveBrokerMounts: rejectMountAccess };
  await assert.rejects(startLiveCodexBroker(config, AbortSignal.timeout(3000), plan, {}), { code: "approval-missing" });
  assert.equal(called, false);
});

test("a canonical CLI home alias cannot expose the broker directory to the worker", (t) => {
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
  const directory = openCodexBrokerDirectory(config);
  t.after(() => directory.close());
  const mount = inspectLinuxMountSource(directory.path, directory.fd);
  assert.throws(() => plan.checkLiveBrokerMounts(mount, join(state, "provider.sock")), /worker mount/i);
  assert.equal(existsSync(join(state, "approval-spent")), false);
});

test("only the exact broker socket may overlap the worker's actual mount sources", (t) => {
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
  const directory = openCodexBrokerDirectory(config);
  t.after(() => directory.close());
  const mount = inspectLinuxMountSource(directory.path, directory.fd);
  const socket = join(state, "provider.sock");
  const normal = planWorkerSandbox(launch, true, tree, root, { home, socket });
  assert.throws(() => normal.checkLiveBrokerMounts(mount, socket), /shares the broker mount/i);
  const wrongSocket = planWorkerSandbox(launch, true, tree, root, { home, socket: join(state, "other.sock") });
  assert.throws(() => wrongSocket.checkLiveBrokerMounts(mount, socket), /worker mount/i);
  const executable = join(state, "executable");
  writeFileSync(executable, "", { mode: 0o700 });
  const privateExecutable = planWorkerSandbox({ ...launch, executable }, true, tree, root, {
    home, socket: join(state, "provider.sock"),
  });
  assert.throws(() => privateExecutable.checkLiveBrokerMounts(mount, socket), /worker mount/i);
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

test("the owner approval digest covers the exact refresh policy and its pinned route", () => {
  const path = "/synthetic/broker";
  const base = { live: true, responses: route, attemptLimit: 3 };
  const approved = Buffer.from(JSON.stringify({ ...base, allowRefresh: true, refresh }));
  const digest = createHash("sha256").update(path + "\0").update(approved).digest("hex");
  assert.ok(liveBroker.matchesCodexOwnerApproval(path, approved, digest));
  assert.equal(liveBroker.matchesCodexOwnerApproval(path, Buffer.from(JSON.stringify(base)), digest), false);
  const changed = Buffer.from(JSON.stringify({ ...base, allowRefresh: true, refresh: { ...refresh, path: "/another/route" } }));
  assert.equal(liveBroker.matchesCodexOwnerApproval(path, changed, digest), false);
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
