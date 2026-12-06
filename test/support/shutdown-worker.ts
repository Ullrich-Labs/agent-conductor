import { randomBytes } from "node:crypto";
import { insertHost, openDatabase } from "../../src/db/index.ts";
import { createConfiguredApp, serve } from "../../src/index.ts";
import { FakeT3CodeTransport } from "../../src/runtime/index.ts";
import { ORIGIN } from "./server-http.ts";

const db = openDatabase(":memory:");
insertHost(db, { name: "worker" }, Date.now(), null);
const material = randomBytes(32).toString("base64");
const keepHandle = process.argv[2] === "leak";

class Transport extends FakeT3CodeTransport {
  readonly timer = setInterval(() => {}, 60_000);

  close(): void {
    console.log("adapter cleanup called");
    if (!keepHandle) clearInterval(this.timer);
  }
}

const app = createConfiguredApp(db, {
  origins: [ORIGIN],
  createTransport: () => {
    const transport = new Transport();
    console.log("adapter opened");
    return transport;
  },
}, { APP_REPORT_SIGNING_KEY: material });

serve(db, app, new URL(ORIGIN).hostname, 0);
