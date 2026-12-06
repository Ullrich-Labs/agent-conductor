// Instance configuration for the built app's trusted T3 Code transport hook.
import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createKeyStore, loadMasterKeys } from "../dist/auth/index.js";
import { getInstallationId } from "../dist/db/index.js";
import { T3CodeBridge, T3CodeTransportError } from "../dist/runtime/index.js";

const secretName = "runtime.t3code.token";
const shellPath = "/api/orchestration/shell";
const config = JSON.parse(readFileSync(process.env.APP_FIRST_BATCH_RUNTIME_CONFIG, "utf8"));
const servers = new Map(Object.entries(config.servers));
const healthPort = Number(config.healthPort);
if (!Number.isInteger(healthPort) || healthPort < 1024 || healthPort > 65535) {
  throw new Error("Configure an unprivileged loopback health port.");
}

for (const target of servers.values()) {
  const endpoint = new URL(target.endpoint);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:")) ||
      endpoint.href !== endpoint.origin + "/" || !target.projectId || !target.model?.provider || !target.model?.name) {
    throw new Error("Configure a T3 Code origin, project ID and provider model for each server.");
  }
  target.endpoint = endpoint;
}

async function probe(target, authorization) {
  try {
    const response = await fetch(new URL(shellPath, target.endpoint), {
      headers: { authorization, "x-t3-orchestration-protocol": "2" },
      redirect: "manual",
      signal: AbortSignal.timeout(4000),
    });
    void response.body?.cancel().catch(() => {});
    return response.ok ? 204 : response.status === 404 ? 422 : response.status;
  } catch {
    return 503;
  }
}

// Settings uses one connection bearer. Restrict forwarding to the configured T3 origins.
const health = createServer(async (req, res) => {
  const url = URL.parse(req.url, process.env.APP_T3CODE_HEALTH_URL);
  if (req.method !== "GET" || !url || !["/connection", "/server"].includes(url.pathname)) {
    return void res.writeHead(404).end();
  }
  const authorization = req.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) return void res.writeHead(401).end();
  const targets = url.pathname === "/connection"
    ? [...servers.values()] : [servers.get(url.searchParams.get("server"))].filter(Boolean);
  if (!targets.length) return void res.writeHead(422).end();
  const statuses = await Promise.all(targets.map((target) => probe(target, authorization)));
  const status = statuses.find((code) => code !== 204) ?? 204;
  // The same outward status preserves credentials, configuration, and connectivity distinctions.
  res.writeHead(status).end();
});
health.on("connection", (socket) => socket.unref());
health.listen(healthPort, "127.0.0.1").unref();
await once(health, "listening");

export function createTransport(host) {
  const target = servers.get(host.name);
  const credentials = new AsyncLocalStorage();
  let bridge;
  let store;
  let db;
  let keys;
  let closed = false;

  function connect() {
    if (bridge) return;
    db = new DatabaseSync(process.env.APP_DB_FILE, { readOnly: true, timeout: 1000 });
    try {
      keys = createKeyStore(db, loadMasterKeys(), new Map([[secretName, undefined]]));
      store = new DatabaseSync(join(config.storeDirectory, `host-${host.id}.db`));
      store.exec("PRAGMA synchronous = FULL");
      bridge = new T3CodeBridge({
        endpoint: target.endpoint,
        get bearer() { return credentials.getStore(); },
        installationId: getInstallationId(db),
        reportDirectory: config.reportDirectory,
        store,
      });
    } catch (error) {
      closeConnections();
      throw error;
    }
  }

  function closeConnections() {
    store?.close();
    db?.close();
    store = undefined;
    db = undefined;
  }

  async function withKey(operation) {
    if (closed || !target) throw new T3CodeTransportError("not-accepted");
    connect();
    const result = await keys.useStored(secretName, async (bytes) => {
      const bearer = new TextDecoder().decode(bytes);
      return { value: await credentials.run(bearer, operation) };
    });
    if (!result) throw new T3CodeTransportError("not-accepted");
    return result.value;
  }

  async function startWithKey(method, request, signal) {
    if (request.project !== config.repository) throw new T3CodeTransportError("unsupported");
    return withKey(() => bridge[method]({
      ...request, project: target.projectId, model: request.model ?? (request.resume ? undefined : target.model),
    }, signal));
  }

  return {
    ensureRun: (request, signal) => startWithKey("ensureRun", request, signal),
    recoverPendingStart: (request, signal) => startWithKey("recoverPendingStart", request, signal),
    restoreReportRelays: (recover, signal) => withKey(() => bridge.restoreReportRelays(recover, signal)),
    findRun: (key) => withKey(() => bridge.findRun(key)),
    readRun: (reference) => withKey(() => bridge.readRun(reference)),
    stopRun: (reference) => withKey(() => bridge.stopRun(reference)),
    sendToRun: (...args) => withKey(() => bridge.sendToRun(...args)),
    wasSentToRun: (...args) => withKey(() => bridge.wasSentToRun(...args)),
    checkHealth: () => withKey(() => bridge.checkHealth()),
    cancelConfirmation: "unchecked",
    close() {
      closed = true;
      bridge?.close();
      closeConnections();
    },
  };
}
