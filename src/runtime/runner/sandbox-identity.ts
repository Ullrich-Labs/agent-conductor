import { readFileSync, statSync } from "node:fs";
import type { Readable } from "node:stream";
import { cliRecord } from "../cli-config.ts";
import { processGroup, processStart } from "./platform.ts";
import { readMessage } from "./wire.ts";

export async function sandboxIdentity(info: Readable, monitor: number | undefined, viaVerifier = false) {
  const envelope = cliRecord(await readMessage(info, 8192));
  const verifier = monitor;
  if (viaVerifier) {
    const child = envelope?.monitor;
    if (!verifier || typeof child !== "number" || !processStart(child, verifier) || processGroup(child) !== verifier) throw new Error("Unconfirmed sandbox monitor.");
    monitor = child;
  }
  const ready = viaVerifier ? cliRecord(envelope?.ready) : envelope;
  const pid = ready?.["child-pid"];
  const network = ready?.["net-namespace"];
  if (typeof pid !== "number" || monitor === undefined || typeof network !== "number" ||
      !Number.isSafeInteger(network) || network === statSync("/proc/self/ns/net").ino) {
    throw new Error("Invalid sandbox readiness signal.");
  }
  const started = processStart(pid, monitor);
  const namespacePids = /^NSpid:\s*(.+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1].trim().split(/\s+/);
  if (!started || (viaVerifier && processGroup(pid) !== verifier) || !namespacePids || namespacePids.length < 2 || namespacePids.at(-1) !== "1") {
    throw new Error("Unconfirmed sandbox namespace owner.");
  }
  return { pid, started };
}
