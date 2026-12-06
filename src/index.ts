import { createServer } from "node:http";
import { loadMasterKeys } from "./auth/index.ts";
import { openDatabase, type Db } from "./db/index.ts";
import { createAgentReports } from "./runtime/index.ts";
import { createApp, type AppOptions } from "./server/app.ts";
import { loadAssets } from "./server/assets.ts";
import { createSettingsChecks } from "./server/settings-checks.ts";

export function createConfiguredApp(db: Db, options: Omit<AppOptions, "bearerPost" | "masterKeys" | "settingsChecks">,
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
  return createApp(db, {
    ...options, masterKeys, bearerPost: reports?.route, settingsChecks: createSettingsChecks(env, fetcher),
  });
}

function start(): void {
  const port = Number(process.env.PORT ?? 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port.");
  const host = process.env.APP_HOST ?? "127.0.0.1";
  const authority = host.includes(":") ? `[${host}]` : host;
  const origins = process.env.APP_ORIGINS?.split(",").map((origin) => origin.trim()) ??
    [new URL("http://" + authority + ":" + port).origin];
  const asset = loadAssets(new URL("../", import.meta.url));
  const db = openDatabase(process.env.APP_DB_FILE ?? "app.db");
  try {
    const app = createConfiguredApp(db, { origins, timezone: process.env.APP_TIMEZONE, asset });
    // Engine loop integration point. Its database writes use app.write.
    const server = createServer(app.handler);
    let stopping = false;
    function stop() {
      if (stopping) return;
      stopping = true;
      app.close();
      server.close(() => db.close());
    }
    server.once("error", () => {
      console.error("The app could not listen on the configured address.");
      stop();
      process.exitCode = 1;
    });
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    server.listen(port, host, () => console.log(`The app is listening on port ${port}.`));
  } catch (error) {
    db.close();
    throw error;
  }
}

if (import.meta.main) {
  try {
    start();
  } catch {
    console.error("The app could not start. Check the database, assets and startup configuration.");
    process.exitCode = 1;
  }
}
