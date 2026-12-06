import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { readJson, RequestError } from "../auth/http.ts";
import { REPORT_COMMAND } from "./report-instructions.ts";
import type { RuntimeStart } from "./runtime.ts";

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

export async function openReportRelay(root: string, reporting: NonNullable<RuntimeStart["reporting"]>) {
  const directory = mkdtempSync(join(root, "report-"));
  const socket = join(directory, "submit");
  const server = createServer({ requestTimeout: 15_000 }, async (req, res) => {
    if (req.method !== "POST" || req.url !== "/") return void res.writeHead(404).end();
    try {
      res.writeHead(await runReportCommand(reporting, await readJson(req))).end();
    } catch (error) {
      res.writeHead(error instanceof RequestError ? error.status : 502).end();
    }
  });
  function close() {
    server.close();
    server.closeAllConnections();
    rmSync(directory, { force: true, recursive: true });
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    server.unref();
    return {
      instruction: `Submit the same report JSON through this run's private relay. Use this command for report submission:\n\n` +
        `node -e '${RELAY_COMMAND}' ${Buffer.from(socket).toString("base64url")} < "$REPORT_FILE"`,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
