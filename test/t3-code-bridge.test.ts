import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { RuntimeError, T3CodeBridge, T3CodeRuntime } from "../src/runtime/index.ts";

function unclear(error: unknown) {
  return error instanceof RuntimeError && error.kind === "unclear";
}

test("T3 Code keyed launch survives a dropped reply, and only the exact terminal run confirms cancellation", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "t3-bridge-"));
  const database = join(directory, "bridge.sqlite");
  const firstStore = new DatabaseSync(database);
  const secondStore = new DatabaseSync(database);
  const bearer = randomBytes(24).toString("hex");
  let reporterArgsClean = false;
  const reporter = createServer((req, res) => {
    const credential = req.headers.authorization;
    const processArgs = execFileSync("ps", ["-eo", "args="], { encoding: "utf8" });
    reporterArgsClean = processArgs.includes("Authorization:") && processArgs.includes("APP_REPORT_TOKEN") &&
      !processArgs.includes(bearer);
    req.resume();
    res.writeHead(credential === `Bearer ${bearer}` ? 204 : 403).end();
  });
  await new Promise<void>((resolve) => reporter.listen(0, "127.0.0.1", resolve));
  const address = reporter.address();
  assert.ok(address && typeof address !== "string");
  const reportUrl = new URL("/api/agent/reports", `http:${"//"}127.0.0.1:${address.port}`).href;
  const options = { endpoint: new URL("https://api.github.com"), bearer: "test-session", reportDirectory: directory };
  const first = new T3CodeBridge({ ...options, store: firstStore });
  const second = new T3CodeBridge({ ...options, store: secondStore });
  t.after(() => {
    first.close();
    second.close();
    firstStore.close();
    secondStore.close();
    reporter.close();
    rmSync(directory, { recursive: true, force: true });
  });

  let starts = 0;
  let readsAfterInterrupt = 0;
  let interrupted = false;
  let includeRun = false;
  let threadId: string;
  let messageId: string;
  let reportPath = "";
  const runId = "native-run";

  t.mock.method(globalThis, "fetch", (url: URL) => {
    if (url.pathname.endsWith("/rpc")) return Response.json({ ticket: "local-test" });
    assert.equal(decodeURIComponent(url.pathname), `/api/orchestration/threads/${threadId}`);
    if (!includeRun) return Response.json({}, { status: 404 });
    const stopped = interrupted && ++readsAfterInterrupt > 1;
    return Response.json({ projection: { thread: { id: threadId, projectId: "project" }, runs: [
      { id: "unrelated", threadId, userMessageId: "other-message", status: "completed", completedAt: "earlier" },
      { id: runId, threadId, userMessageId: messageId, status: stopped ? "interrupted" : "running",
        completedAt: stopped ? "later" : null },
    ] } });
  });

  class StubSocket extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }

    send(body: string) {
      const { tag, payload } = JSON.parse(body);
      if (tag === "orchestration.launchThread") {
        starts++;
        assert.ok(!body.includes(bearer));
        assert.ok(!body.includes(reportUrl));
        threadId = payload.threadId;
        messageId = payload.initialMessage.messageId;
        const encoded = /' ([\w-]+) < "\$REPORT_FILE"/.exec(payload.initialMessage.text)?.[1];
        assert.ok(encoded);
        reportPath = Buffer.from(encoded, "base64url").toString();
        this.dispatchEvent(new Event("close"));
        return;
      }
      assert.equal(tag, "orchestration.dispatchCommand");
      assert.equal(payload.type, "run.interrupt");
      assert.equal(payload.runId, runId);
      assert.equal(payload.threadId, threadId);
      interrupted = true;
      this.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success" } }),
      }));
    }

    close() {}
  }
  const webSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  Object.defineProperty(globalThis, "WebSocket", { value: StubSocket, configurable: true, writable: true });
  t.after(() => Object.defineProperty(globalThis, "WebSocket", webSocket));

  const launch = {
    launchKey: "stable-key", project: "project", prompt: "Run the task.",
    model: { provider: "codex", name: "example-model" }, reporting: { url: reportUrl, token: bearer },
  };
  const runtime = new T3CodeRuntime(first, () => undefined);
  const restarted = new T3CodeRuntime(second, () => undefined);
  assert.deepEqual(await restarted.list("unused"), []);
  await assert.rejects(runtime.start(launch), unclear);
  await assert.rejects(restarted.list(launch.launchKey), unclear);
  await assert.rejects(restarted.start(launch), unclear);
  assert.equal(starts, 1);

  const reportStatus = await new Promise<number | undefined>((resolve, reject) => {
    const message = request({ socketPath: reportPath, method: "POST", path: "/",
      headers: { "content-type": "application/json" } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    message.on("error", reject);
    message.end(JSON.stringify({ report: "synthetic" }));
  });
  assert.equal(reportStatus, 204);
  assert.ok(reporterArgsClean);

  includeRun = true;
  const [found] = await restarted.list(launch.launchKey);
  assert.equal(found.observation.status, "running");
  assert.deepEqual(await restarted.start(launch), found.handle);
  await runtime.cancel(found.handle);
  assert.equal(readsAfterInterrupt, 2);
  includeRun = false;
  assert.equal((await restarted.list(launch.launchKey))[0].observation.status, "gone");
  assert.deepEqual(await restarted.start(launch), found.handle);
  assert.equal(starts, 1);
});
