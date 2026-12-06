import { createServer } from "node:http";
import { loadMasterKeys } from "./auth/index.ts";
import { openDatabase } from "./db/index.ts";
import { createApp } from "./server/app.ts";
import { loadAssets } from "./server/assets.ts";

function start(): void {
  const port = Number(process.env.PORT ?? 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port.");
  const host = process.env.APP_HOST ?? "127.0.0.1";
  const authority = host.includes(":") ? `[${host}]` : host;
  const origins = process.env.APP_ORIGINS?.split(",").map((origin) => origin.trim()) ??
    [new URL("http://" + authority + ":" + port).origin];
  const masterKeys = process.env.APP_SECRET_KEYS !== undefined || process.env.APP_SECRET_KEY_VERSION !== undefined
    ? loadMasterKeys() : undefined;
  const asset = loadAssets(new URL("../", import.meta.url));
  const db = openDatabase(process.env.APP_DB_FILE ?? "app.db");
  try {
    const app = createApp(db, { origins, masterKeys, timezone: process.env.APP_TIMEZONE, asset });
    // Engine loop and runtime port integration point. Future adapters use app.write,
    // app.setRuntimeHealth and app.completeTest. This process currently starts HTTP only.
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

try {
  start();
} catch {
  console.error("The app could not start. Check the database, assets and startup configuration.");
  process.exitCode = 1;
}
