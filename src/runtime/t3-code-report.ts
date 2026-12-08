import { execFile } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { readJson, RequestError } from "../auth/http.ts";
import { transaction, type Db } from "../db/connection.ts";
import { REPORT_COMMAND } from "./report-instructions.ts";
import type { RuntimeStart } from "./runtime.ts";

const RELAY_PREFIX = "agent-report-";

function noLiveOwner(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** The PID is in the directory name from creation so startup can distinguish concurrent owners. */
export function cleanStaleReportRelays(root: string): void {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(RELAY_PREFIX)) continue;
    const owner = /^([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/.exec(entry.name.slice(RELAY_PREFIX.length));
    const pid = Number(owner?.[1]);
    if (!owner || pid > 0x7fffffff || !noLiveOwner(pid)) continue;
    const path = join(root, entry.name);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0) {
      // A crash can leave the directory with fewer owner permissions if the umask was restrictive.
      if ((info.mode & 0o700) !== 0o700) chmodSync(path, 0o700);
      rmSync(path, { force: true, recursive: true });
    }
  }
}

const RELAY_COMMAND = `const http = require("node:http");
const socketPath = Buffer.from(process.argv[1], "base64url").toString();
const request = http.request({socketPath, method: "POST", path: "/",
  headers: {"Content-Type": "application/json"}}, response => {
  response.resume();
  console.log(response.statusCode);
  process.exitCode = response.statusCode === 204 ? 0 : 1;
});
request.on("error", () => { console.error("Report delivery could not be confirmed."); process.exitCode = 1; });
process.stdin.pipe(request);`;

function runReportCommand({ url, token }: NonNullable<RuntimeStart["reporting"]>, body: object): Promise<number> {
  return new Promise((resolve) => {
    // The agent can submit a body over the socket. Only this subprocess receives the bearer.
    const child = execFile(process.execPath, ["--input-type=module", "-e", REPORT_COMMAND], {
      env: { APP_REPORT_URL: url, APP_REPORT_TOKEN: token },
      timeout: 12_000,
    }, (_error, stdout) => {
      const status = stdout.trim();
      resolve(/^[2-5]\d{2}$/.test(status) ? Number(status) : 502);
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(JSON.stringify(body));
  });
}

/** Stable across restarts so a previously delivered report command still reaches its own relay. */
export async function openReportRelay(store: Db, root: string, reference: string,
  reporting: NonNullable<RuntimeStart["reporting"]>, canSubmit: () => boolean, signal?: AbortSignal, inline = false) {
  signal?.throwIfAborted();
  const directory = join(root, `${RELAY_PREFIX}${reference.slice(0, 24)}`);
  const socket = join(directory, "submit");
  const owner = join(directory, "owner");
  const command = `node -e '${RELAY_COMMAND}' ${Buffer.from(socket).toString("base64url")}`;
  const form = inline ? `<<'TRIAGE_REPORT'\n<replace this line with the report JSON>\nTRIAGE_REPORT` : '< "$REPORT_FILE"';
  const instruction = `Submit the same report JSON through this run's private relay. Use this command for report submission:\n\n` +
    `${command} ${form}`;
  const claimed = transaction(store, () => {
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (info) {
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
        throw new Error("Invalid relay directory.");
      }
      if ((info.mode & 0o700) !== 0o700) chmodSync(directory, 0o700);
      if (lstatSync(owner, { throwIfNoEntry: false })) {
        const pid = Number(readlinkSync(owner));
        if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) throw new Error("Invalid relay owner.");
        if (!noLiveOwner(pid)) return false;
      }
      rmSync(directory, { force: true, recursive: true });
    }
    mkdirSync(directory, { mode: 0o700 });
    chmodSync(directory, 0o700);
    symlinkSync(String(process.pid), owner);
    return true;
  });
  if (!claimed) return { instruction, close: undefined };

  const server = createServer({ requestTimeout: 15_000 }, async (req, res) => {
    if (req.method !== "POST" || req.url !== "/") return void res.writeHead(404).end();
    try {
      const body = await readJson(req);
      if (!canSubmit()) return void res.writeHead(410).end();
      res.writeHead(await runReportCommand(reporting, body)).end();
    } catch (error) {
      res.writeHead(error instanceof RequestError ? error.status : 502).end();
    }
  });
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    transaction(store, () => {
      server.close();
      server.closeAllConnections();
      rmSync(directory, { force: true, recursive: true });
    });
  }
  let abort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      abort = () => {
        close();
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", abort, { once: true });
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    signal?.throwIfAborted();
    chmodSync(socket, 0o600);
    server.unref();
    return { instruction, close };
  } catch (error) {
    close();
    throw error;
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
  }
}
