// Instance configuration for the built app's trusted T3 Code transport hook.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createKeyStore, loadMasterKeys } from "../../dist/auth/index.js";
import { getInstallationId } from "../../dist/db/index.js";
import { T3CodeBridge, T3CodeTransportError } from "../../dist/runtime/index.js";

import { createHealthListener } from "./first-batch-health.mjs";

const secretName = "runtime.t3code.token";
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

const health = createHealthListener(servers, config.healthSecret);
health.server.on("connection", (socket) => socket.unref());
health.server.listen(healthPort, "127.0.0.1").unref();
await once(health.server, "listening");
export const settingsHealthFetch = health.fetch;

export function createTransport(host) {
  const target = servers.get(host.name);
  const credentials = new AsyncLocalStorage();
  let bridge;
  let store;
  let db;
  let keys;
  let closed = false;
  let readCommittedIdentity;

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
      if (readCommittedIdentity) bridge.setPairingIdentitySource(readCommittedIdentity);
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
    findRun: (...args) => withKey(() => bridge.findRun(...args)),
    readRun: (...args) => withKey(() => bridge.readRun(...args)),
    stopRun: (...args) => withKey(() => bridge.stopRun(...args)),
    sendToRun: (...args) => withKey(() => bridge.sendToRun(...args)),
    wasSentToRun: (...args) => withKey(() => bridge.wasSentToRun(...args)),
    checkHealth: (...args) => withKey(() => bridge.checkHealth(...args)),
    readPairingIdentity: (...args) => withKey(() => bridge.readPairingIdentity(...args)),
    verifyPairingIdentity: (...args) => withKey(() => bridge.verifyPairingIdentity(...args)),
    setPairingIdentitySource(read) {
      readCommittedIdentity = read;
      bridge?.setPairingIdentitySource(read);
    },
    get pairingScope() { return target && createHash("sha256").update(target.endpoint.origin).digest("hex"); },
    get healthWarning() { return bridge?.healthWarning; },
    get identityState() { return bridge?.identityState ?? "unpaired"; },
    cancelConfirmation: "unchecked",
    close() {
      closed = true;
      bridge?.close();
      closeConnections();
    },
  };
}
