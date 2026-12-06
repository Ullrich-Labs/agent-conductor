import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadMasterKeys } from "./auth/index.ts";
import { getHost, openDatabase, type Db, type HostRow } from "./db/index.ts";
import { createAgentReports, REPORT_PATH, T3CodeRuntime, type T3CodeTransport } from "./runtime/index.ts";
import { createApp, type AppOptions } from "./server/app.ts";
import { loadAssets } from "./server/assets.ts";
import { stopServing } from "./server/shutdown.ts";
import { createSettingsChecks } from "./server/settings-checks.ts";

type TransportFactory = (host: HostRow) => T3CodeTransport;
type ConfiguredOptions = Omit<AppOptions, "bearerPost" | "masterKeys" | "settingsChecks"> & {
  createTransport?: TransportFactory;
};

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
  const { createTransport, ...appOptions } = options;
  if (createTransport !== undefined && reports === undefined) {
    throw new Error("The runtime requires an agent report signing key.");
  }
  const engine = createTransport === undefined ? options.engine : {
    ...options.engine,
    runtime: runtimeProvider(db, createTransport, reports!),
    onError: options.engine?.onError ?? (() => console.error("The engine could not complete a loop operation.")),
  };
  const reporting = engine?.reporting ?? (engine && reports && {
    url: new URL(REPORT_PATH, options.origins[0]).href,
    credential: reports.credential,
  });
  return createApp(db, {
    ...appOptions, engine: engine && { ...engine, reporting }, masterKeys, bearerPost: reports?.route,
    settingsChecks: createSettingsChecks(env, fetcher), taskSourceFetch: fetcher,
  });
}

function runtimeProvider(db: Db, createTransport: TransportFactory, reports: ReturnType<typeof createAgentReports>) {
  const runtimes = new Map<number, T3CodeRuntime>();
  return (hostId: number) => {
    let runtime = runtimes.get(hostId);
    if (runtime === undefined) {
      const host = getHost(db, hostId);
      if (host === undefined) throw new Error("Runtime host unavailable.");
      runtime = new T3CodeRuntime(createTransport(host), reports.result);
      runtimes.set(hostId, runtime);
    }
    return runtime;
  };
}

async function configuredTransport(file: string | undefined): Promise<TransportFactory | undefined> {
  if (file === undefined) return;
  const module = await import(pathToFileURL(resolve(file)).href) as { createTransport?: TransportFactory };
  if (typeof module.createTransport !== "function") throw new Error("Missing T3 Code transport factory.");
  return module.createTransport;
}

async function start(): Promise<void> {
  const port = Number(process.env.PORT ?? 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port.");
  const host = process.env.APP_HOST ?? "127.0.0.1";
  const authority = host.includes(":") ? `[${host}]` : host;
  const origins = process.env.APP_ORIGINS?.split(",").map((origin) => origin.trim()) ??
    [new URL("http://" + authority + ":" + port).origin];
  const createTransport = await configuredTransport(process.env.APP_T3CODE_TRANSPORT_MODULE);
  const asset = loadAssets(new URL("../", import.meta.url));
  const db = openDatabase(process.env.APP_DB_FILE ?? "app.db");
  try {
    const app = createConfiguredApp(db, { origins, timezone: process.env.APP_TIMEZONE, asset, createTransport });
    const server = createServer(app.handler);
    let stopping = false;
    function stop() {
      if (stopping) return;
      stopping = true;
      void stopServing(server, app.close).finally(() => db.close()).catch(() => { process.exitCode = 1; });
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
      }).catch(() => {
        if (stopping) return;
        console.error("The engine loop could not start.");
        process.exitCode = 1;
        stop();
      });
    });
  } catch (error) {
    db.close();
    throw error;
  }
}

if (import.meta.main) {
  void start().catch(() => {
    console.error("The app could not start. Check the database, assets and startup configuration.");
    process.exitCode = 1;
  });
}
