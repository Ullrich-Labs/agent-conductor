import { readFileSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { loadMasterKeys } from "./auth/index.ts";
import { getHost, getRunByLaunchKey, isOpenRunState, listHosts, listOpenRuns, MigrationBackupError, openDatabase,
  pinHostRuntimeIdentity, type Db, type HostRow } from "./db/index.ts";
import {
  CliSshRuntime, createAgentReports, parseCliInventory, REPORT_PATH, REPORT_RELAY_RECOVERY_MS,
  RuntimeError, T3CodeConfigurationError, T3CodeRuntime, type CliSshTransport, type ReportRelayRecovery, type T3CodeTransport,
} from "./runtime/index.ts";
import { systemClock } from "./loop/index.ts";
import { callPort } from "./loop/call.ts";
import { runtimeModel } from "./loop/runtime.ts";
import { CliSshConfigurationError } from "./runtime/openssh-transport.ts";
import { isReportRole } from "./runtime/report-schema.ts";
import { createApp, type AppOptions } from "./server/app.ts";
import type { RoutingProfileForHost } from "./server/routing-preview.ts";
import { loadAssets } from "./server/assets.ts";
import { configuredNtfy } from "./server/ntfy.ts";
import { SHUTDOWN_TIMEOUT_MS, stopServing } from "./server/shutdown.ts";
import { createSettingsChecks, type SettingsChecks } from "./server/settings-checks.ts";

type TransportFactory = (host: HostRow) => T3CodeTransport;
const RELAY_STARTUP_WAIT_MS = 250;
interface TransportModule {
  createTransport?: TransportFactory;
  settingsHealthFetch?: typeof fetch;
}
interface CliSshOptions {
  inventory: unknown;
  transport: CliSshTransport;
}
type ConfiguredOptions = Omit<AppOptions, "bearerPost" | "masterKeys" | "settingsChecks" | "ntfy"> & TransportModule & { cliSsh?: CliSshOptions };

export function createConfiguredApp(db: Db, options: ConfiguredOptions,
  env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch) {
  const masterKeys = env.APP_SECRET_KEYS !== undefined || env.APP_SECRET_KEY_VERSION !== undefined
    ? loadMasterKeys(env) : undefined;
  const rawSigningMaterial = env.APP_REPORT_SIGNING_KEY;
  let reports: ReturnType<typeof createAgentReports> | undefined;
  if (rawSigningMaterial !== undefined) {
    const material = Buffer.from(rawSigningMaterial, "base64");
    try {
      if (material.length !== 32 || material.toString("base64") !== rawSigningMaterial) {
        throw new Error("Invalid report signing key configuration.");
      }
      reports = createAgentReports(db, material, options.now);
    } finally {
      material.fill(0);
    }
  }
  const { createTransport, settingsHealthFetch, cliSsh, ...appOptions } = options;
  if (cliSsh && createTransport) throw new Error("The CLI trial requires a separate app from T3 Code.");
  if ((createTransport || cliSsh) && reports === undefined) {
    throw new Error("The runtime requires an agent report signing key.");
  }
  const bridge = createTransport && runtimeProvider(db, createTransport, reports!);
  const bridgeReporting = (bridge || cliSsh) && {
    url: new URL(REPORT_PATH, options.origins[0]).href,
    credential: reports!.bridgeCredential,
  };
  const cli = cliSsh && cliRuntimeProvider(db, cliSsh, reports!, options.engine?.reporting ?? bridgeReporting!);
  const runtime = bridge?.forHost ?? cli?.forHost;
  const engine = runtime === undefined ? options.engine : {
    ...options.engine,
    runtime,
    onError: options.engine?.onError ?? (() => console.error("The engine could not complete a loop operation.")),
  };
  const reporting = engine?.reporting ?? bridgeReporting ?? (engine && reports && {
    url: new URL(REPORT_PATH, options.origins[0]).href,
    credential: reports.credential,
  });
  const app = createApp(db, {
    ...appOptions, engine: engine && { ...engine, reporting }, masterKeys, bearerPost: reports?.route,
    routingProfile: cli?.routingProfile ?? appOptions.routingProfile,
    githubReviewPublication: env.APP_GITHUB_REVIEW_PUBLICATION === "1",
    ntfy: configuredNtfy(env.APP_OWNER_ALERT_NTFY_TOPIC_URL, options.origins[0]!, fetcher, options.engine?.clock?.now ?? options.now,
      env.APP_OWNER_ALERT_NTFY_AUTHORITATIVE_CACHE === "1"),
    settingsChecks: { ...createSettingsChecks(env, fetcher, settingsHealthFetch), pairing: bridge?.pairing, cliServer: cli?.settings },
    taskSourceFetch: fetcher,
  });
  if (!bridge && !cli) return app;
  let closing: Promise<void> | undefined;
  let relayRecovery: Promise<void> | undefined;
  return {
    ...app,
    async start() {
      bridge?.validateTransports();
      await app.start();
      if (bridge && reporting) {
        relayRecovery ??= bridge.restoreReportRelays(reporting).then((blocked) => {
          if (!closing) app.setReportRelayWarnings(blocked);
        }).catch(() => console.error("The app could not publish T3 Code report relay recovery status."));
        await Promise.race([relayRecovery, delay(RELAY_STARTUP_WAIT_MS, undefined, { ref: false })]);
      }
    },
    close() {
      return closing ??= Promise.allSettled([
        Promise.resolve().then(app.close),
        Promise.resolve().then(bridge?.close ?? cli?.close),
      ]).then((results) => {
        if (results.some((result) => result.status === "rejected")) throw new Error("The engine could not close cleanly.");
      });
    },
  };
}

function cliRuntimeProvider(db: Db, { inventory, transport }: CliSshOptions, reports: ReturnType<typeof createAgentReports>,
  reporting: { url: string; credential(runId: number): string }) {
  const inventoryByName = new Map(parseCliInventory(inventory).map((host) => [host.name, host]));
  if (typeof transport?.exchange !== "function") throw new Error("Invalid CLI SSH transport.");
  const adapters = new Map<number, CliSshRuntime>();
  const shutdown = new AbortController();
  function adapterForHost(hostId: number) {
    const existing = adapters.get(hostId);
    if (existing) return existing;
    const row = getHost(db, hostId);
    const host = row && inventoryByName.get(row.name);
    if (!host) return;
    function scopedRun(launchKey: string) {
      const run = getRunByLaunchKey(db, launchKey);
      if (run?.host_id === hostId && isReportRole(run.kind)) return { id: run.id, kind: run.kind, state: run.state };
    }
    const adapter = new CliSshRuntime(host, transport, reports.result, {
      identity(bind) {
        if (bind && pinHostRuntimeIdentity(db, hostId, host.identity)) return host.identity;
        return getHost(db, hostId)?.runtime_identity_fingerprint ?? null;
      },
      role: (launchKey) => scopedRun(launchKey)?.kind,
      reporting(launchKey) {
        const run = scopedRun(launchKey);
        if (!run || !isOpenRunState(run.state)) return;
        const bearer = reporting.credential(run.id);
        return { url: reporting.url, token: bearer };
      },
    });
    adapters.set(hostId, adapter);
    return adapter;
  }
  const settings: NonNullable<SettingsChecks["cliServer"]> = {
    configured: (name) => inventoryByName.has(name),
    async test(id) {
      const adapter = adapterForHost(id);
      if (!adapter) return "configuration_error";
      try {
        const { available } = await callPort(systemClock, 10_000, shutdown.signal, (signal) => adapter.health(signal));
        return available ? "passed" : "unreachable";
      } catch {
        return "unreachable";
      }
    },
  };
  const routingProfile: RoutingProfileForHost = (id, project, route) => {
    const profile = adapterForHost(id)?.routingProfile(project, runtimeModel(route.model, route.effort));
    if (profile && (route.runtime === "default" || route.runtime === profile.runtime) &&
        (route.model === "default" || route.model === profile.model) &&
        (route.effort === "default" || route.effort === profile.effort)) return profile;
  };
  return {
    settings, routingProfile,
    forHost(hostId: number) {
      const adapter = adapterForHost(hostId);
      if (!adapter) throw new RuntimeError("unclear");
      return adapter;
    },
    async close() {
      shutdown.abort();
      await transport.close?.();
    },
  };
}

function runtimeProvider(db: Db, createTransport: TransportFactory, reports: ReturnType<typeof createAgentReports>) {
  const hosts = new Map<number, { runtime: T3CodeRuntime; transport: T3CodeTransport }>();
  const transports = new Set<T3CodeTransport>();
  const shutdown = new AbortController();
  function adapterForHost(hostId: number) {
    const existing = hosts.get(hostId);
    if (existing !== undefined) return existing;
    const host = getHost(db, hostId);
    if (host === undefined) throw new Error("Runtime host unavailable.");
    const transport = createTransport(host);
    transport.setPairingIdentitySource?.(() => getHost(db, hostId)?.runtime_identity_fingerprint ?? null);
    transports.add(transport);
    const runtime = new T3CodeRuntime(transport, reports.result);
    const adapter = { runtime, transport };
    hosts.set(hostId, adapter);
    return adapter;
  }
  return {
    forHost: (hostId: number) => adapterForHost(hostId).runtime,
    pairing: {
      scope(hostId: number) {
        const { transport } = adapterForHost(hostId);
        if (transport.readPairingIdentity && transport.verifyPairingIdentity && transport.setPairingIdentitySource) {
          return transport.pairingScope ?? `host:${hostId}`;
        }
      },
      identify(hostId: number) {
        const { transport } = adapterForHost(hostId);
        return callPort(systemClock, 10_000, shutdown.signal, (signal) => transport.readPairingIdentity!(signal));
      },
      verify(hostId: number, expected: string) {
        const { transport } = adapterForHost(hostId);
        return callPort(systemClock, 20_000, shutdown.signal, (signal) => transport.verifyPairingIdentity!(expected, signal));
      },
    },
    validateTransports() {
      for (const host of listHosts(db)) adapterForHost(host.id);
    },
    async restoreReportRelays(reporting: { url: string; credential(runId: number): string }) {
      const open = new Map(listOpenRuns(db).map((run) => [run.launch_key, run]));
      const hostIds = new Set([...open.values()].flatMap((run) => run.host_id === null ? [] : [run.host_id]));
      const results = await Promise.all([...hostIds].map(async (hostId) => {
        const { transport } = adapterForHost(hostId);
        const recover: ReportRelayRecovery = (key) => {
          const run = open.get(key);
          if (!run || run.host_id !== hostId || !isReportRole(run.kind)) return;
          const current = getRunByLaunchKey(db, key);
          if (!current || !isOpenRunState(current.state)) return;
          const bearer = reporting.credential(run.id);
          return { url: reporting.url, token: bearer };
        };
        try {
          const blocked = await callPort(systemClock, REPORT_RELAY_RECOVERY_MS + 1_000, shutdown.signal,
            (signal) => transport.restoreReportRelays(recover, signal));
          if (!Array.isArray(blocked)) throw new Error("Missing relay recovery result.");
          return blocked.flatMap((key) => {
            const run = open.get(key);
            return run?.host_id === hostId ? [run.id] : [];
          });
        } catch {
          if (shutdown.signal.aborted) return [];
          console.error("T3 Code transport could not confirm report relay recovery.");
          return [...open.values()].filter((run) => run.host_id === hostId && isReportRole(run.kind)).map((run) => run.id);
        }
      }));
      return results.flat();
    },
    async close() {
      shutdown.abort();
      const closing = [...transports];
      transports.clear();
      hosts.clear();
      const closed = await Promise.allSettled(closing.map(async (transport) => transport.close?.()));
      if (closed.some((result) => result.status === "rejected")) throw new Error("A transport could not close.");
    },
  };
}

async function configuredTransport(file: string | undefined): Promise<TransportModule> {
  if (file === undefined) return {};
  const { createTransport, settingsHealthFetch } = await import(pathToFileURL(resolve(file)).href) as TransportModule;
  if (typeof createTransport !== "function") throw new Error("Missing T3 Code transport factory.");
  if (settingsHealthFetch !== undefined && typeof settingsHealthFetch !== "function") {
    throw new Error("Invalid T3 Code Settings health fetch hook.");
  }
  return { createTransport, settingsHealthFetch };
}

async function configuredCliSsh(file: string | undefined, module: string | undefined): Promise<CliSshOptions | undefined> {
  if (file === undefined && module === undefined) return;
  if (!file || !module) throw new Error("The CLI trial requires a private inventory and an SSH transport module.");
  let inventory: unknown;
  try {
    inventory = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    throw new Error("The CLI runtime inventory could not be read.");
  }
  parseCliInventory(inventory);
  const { createCliSshTransport } = await import(pathToFileURL(resolve(module)).href) as { createCliSshTransport?: () => CliSshTransport };
  if (typeof createCliSshTransport !== "function") throw new Error("Missing CLI SSH transport factory.");
  return { inventory, transport: createCliSshTransport() };
}

/** Load runtime wiring from the same environment used by the executable entry point. */
export async function loadRuntimeConfiguration(env: NodeJS.ProcessEnv) {
  const t3Module = env.APP_T3CODE_TRANSPORT_MODULE;
  const cliInventory = env.APP_CLI_SSH_INVENTORY;
  const cliModule = env.APP_CLI_SSH_TRANSPORT_MODULE;
  if (t3Module !== undefined && (cliInventory !== undefined || cliModule !== undefined)) {
    throw new Error("The CLI trial requires a separate app from T3 Code.");
  }
  const transport = await configuredTransport(t3Module);
  const cliSsh = await configuredCliSsh(cliInventory, cliModule);
  return { ...transport, cliSsh };
}

/** Serve an app owned by this process, including signal handling and the final shutdown deadline. */
export function serve(db: Db, app: ReturnType<typeof createConfiguredApp>, host: string, port: number): void {
  const server = createServer(app.handler);
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    void stopServing(server, app.close).finally(() => db.close()).catch(() => { process.exitCode = 1; });
    // A leaked adapter handle keeps an unreferenced watchdog alive without delaying a clean exit.
    setTimeout(() => {
      try {
        writeSync(2, "Shutdown deadline exceeded. Forcing process exit.\n");
      } finally {
        process.exit(1);
      }
    }, SHUTDOWN_TIMEOUT_MS + 100).unref();
  }
  server.once("error", () => {
    console.error("The app could not listen on the configured address.");
    stop();
    process.exitCode = 1;
  });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  server.listen(port, host, () => {
    if (stopping) return;
    void app.start().then(() => {
      if (!stopping) console.log(`The app is listening on port ${port}.`);
    }).catch((error: unknown) => {
      if (stopping) return;
      console.error(error instanceof T3CodeConfigurationError ? error.message : "The engine loop could not start.");
      process.exitCode = 1;
      stop();
    });
  });
}

async function start(): Promise<void> {
  const port = Number(process.env.PORT ?? 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port.");
  const host = process.env.APP_HOST ?? "127.0.0.1";
  const authority = host.includes(":") ? `[${host}]` : host;
  const origins = process.env.APP_ORIGINS?.split(",").map((origin) => origin.trim()) ??
    [new URL("http://" + authority + ":" + port).origin];
  const runtime = await loadRuntimeConfiguration(process.env);
  const asset = loadAssets(new URL("../", import.meta.url));
  const keep = process.env.APP_DB_MIGRATION_BACKUP_KEEP;
  const db = openDatabase(process.env.APP_DB_FILE ?? "app.db", {
    migrationBackupKeep: keep === undefined ? undefined : Number(keep),
  });
  try {
    const app = createConfiguredApp(db, { origins, timezone: process.env.APP_TIMEZONE, asset, ...runtime });
    serve(db, app, host, port);
  } catch (error) {
    db.close();
    throw error;
  }
}

if (import.meta.main) {
  void start().catch((error: unknown) => {
    console.error(error instanceof MigrationBackupError || error instanceof CliSshConfigurationError
      ? error.message
      : "The app could not start. Check the database, assets and startup configuration.");
    process.exitCode = 1;
  });
}
