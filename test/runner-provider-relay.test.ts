import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fakeProviderRelay } from "../src/runtime/runner/fake-provider-relay.ts";

const route = "/v1/messages";
const access = "fixture-" + "0".repeat(32);
const loopback = "127.0.0.1";

async function listen(t: TestContext, server: Server, path?: string): Promise<void> {
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if (path) server.listen(path, resolve);
    else server.listen(0, loopback, resolve);
  });
}

function port(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ac-provider-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function send(socketPath: string, body: string, trickle = false): Promise<number> {
  return new Promise((resolve) => {
    const client = request({ socketPath, method: "POST", path: route, headers: { "content-type": "application/json" } }, (reply) => {
      reply.resume();
      reply.once("end", () => resolve(reply.statusCode ?? 0));
    });
    client.once("error", () => resolve(0));
    client.setTimeout(3500, () => client.destroy());
    if (!trickle) return void client.end(body);
    client.write(body);
    const timer = setInterval(() => client.write(" "), 100);
    const end = setTimeout(() => client.end(), 3200);
    client.once("close", () => { clearInterval(timer); clearTimeout(end); });
  });
}

async function fixture(t: TestContext, upstream = createServer((req, res) => { req.resume(); res.writeHead(204).end(); })) {
  const socket = join(directory(t), "relay.sock");
  await listen(t, upstream);
  const controller = new AbortController();
  let verified = true;
  const relay = fakeProviderRelay({ port: port(upstream), token: access }, controller.signal, () => verified);
  await listen(t, relay, socket);
  return { socket, controller, verify(value: boolean) { verified = value; } };
}

test("provider relay gates verification, request sizes, framing, and the per-turn budget", async (t) => {
  const { socket, verify, controller } = await fixture(t);
  const small = JSON.stringify({ input: "fixture" });
  verify(false);
  assert.equal(await send(socket, small), 410);
  verify(true);
  assert.equal(await send(socket, JSON.stringify({ input: "x".repeat(4096) })), 413);
  assert.equal(await send(socket, JSON.stringify({ input: "x".repeat(2049) })), 400);
  assert.equal(await send(socket, "{"), 400);
  assert.equal(await send(socket, JSON.stringify({ input: "x".repeat(2048) })), 204);
  assert.equal(await send(socket, small), 429);
  controller.abort();
  assert.equal(await send(socket, small), 410);
});

test("provider relay expires a slow body even as chunks continue to arrive", async (t) => {
  const { socket } = await fixture(t);
  const before = performance.now();
  assert.equal(await send(socket, "{", true), 0);
  assert.ok(performance.now() - before < 3000, "absolute body deadline");
  assert.equal(await send(socket, '{"input":"after slow request"}'), 204);
});

test("provider relay rejects concurrent requests and aborts a nonresponding upstream", async (t) => {
  let arrived!: () => void;
  let closed!: () => void;
  const started = new Promise<void>((resolve) => { arrived = resolve; });
  const stopped = new Promise<void>((resolve) => { closed = resolve; });
  const upstream = createServer((req, res) => {
    req.resume();
    res.once("close", closed);
    arrived();
  });
  const { socket } = await fixture(t, upstream);
  const pending = send(socket, '{"input":"hold"}');
  await started;
  assert.equal(await send(socket, '{"input":"second"}'), 429);
  assert.equal(await pending, 502);
  await stopped;
});

function raw(path: string, message: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = createConnection(path, () => client.write(message));
    let reply = "";
    client.on("data", (bytes) => { reply += bytes.toString("utf8"); });
    client.once("close", () => resolve(reply));
    client.once("error", reject);
    client.setTimeout(2000, () => client.destroy(new Error("Local socket did not close.")));
  });
}

test("provider relay rejects tunnels, upgrades, and ambiguous HTTP framing", async (t) => {
  let forwarded = 0;
  const { socket } = await fixture(t, createServer((_req, res) => { forwarded++; res.end(); }));
  assert.equal(await raw(socket, "CONNECT target:80 HTTP/1.1\r\nHost: target\r\n\r\n"), "");
  assert.equal(await raw(socket, "GET / HTTP/1.1\r\nHost: target\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"), "");
  const malformed = "POST " + route + " HTTP/1.1\r\nHost: target\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n";
  assert.match(await raw(socket, malformed), /^HTTP\/1\.1 400 /);
  assert.equal(forwarded, 0);
});

test("provider relay bypasses the process's configured forward proxy", {
  skip: !process.allowedNodeEnvironmentFlags.has("--use-env-proxy") && "Node runtime lacks the integrated proxy",
}, async (t) => {
  let forwarded = 0;
  let proxied = 0;
  const upstream = createServer((req, res) => { forwarded++; req.resume(); res.writeHead(204).end(); });
  const proxy = createServer((req, res) => { proxied++; req.resume(); res.writeHead(204).end(); });
  proxy.on("connect", (_req, socket) => { proxied++; socket.destroy(); });
  await listen(t, upstream);
  await listen(t, proxy);
  const socket = join(directory(t), "relay.sock");
  const module = new URL("../src/runtime/runner/fake-provider-relay.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--use-env-proxy", "--input-type=module", "-e", `
    import { fakeProviderRelay } from ${JSON.stringify(module)};
    const relay = fakeProviderRelay({ port: ${port(upstream)}, token: ${JSON.stringify(access)} }, new AbortController().signal, () => true);
    relay.listen(${JSON.stringify(socket)}, () => process.stdout.write("ready\\n"));
  `], { stdio: ["ignore", "pipe", "pipe"], env: {
    PATH: "/usr/bin:/bin", HTTP_PROXY: ["http:", "", loopback + ":" + port(proxy)].join("/"), NO_PROXY: "",
  } });
  const exited = new Promise<void>((resolve) => { child.once("close", () => resolve()); });
  t.after(async () => { child.kill("SIGKILL"); await exited; });
  const ready = await Promise.race([new Promise<boolean>((resolve) => child.stdout.once("data", () => resolve(true))), exited.then(() => false)]);
  assert.equal(ready, true);
  assert.equal(await send(socket, '{"input":"fixture"}'), 204);
  assert.equal(forwarded, 1);
  assert.equal(proxied, 0);
  child.kill("SIGKILL");
  await exited;
  assert.equal(await send(socket, '{"input":"after supervisor death"}'), 0);
});
