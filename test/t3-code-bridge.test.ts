import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { reportInstructions, RuntimeError, T3CodeBridge, T3CodeRuntime } from "../src/runtime/index.ts";

function unclear(error: unknown) {
  return error instanceof RuntimeError && error.kind === "unclear";
}

test("bridge recovery, report isolation, and cancellation across connections", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "t3-bridge-"));
  const database = join(directory, "bridge.sqlite");
  const firstStore = new DatabaseSync(database);
  const secondStore = new DatabaseSync(database);
  const bearer = `bridge.1.${randomBytes(32).toString("base64url")}`;
  let reporterArgsClean = false;
  let submissions = 0;
  const reporter = createServer((req, res) => {
    submissions++;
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
  const options = { endpoint: new URL("https://api.github.com"), bearer: "test-session", reportDirectory: directory,
    installationId: "installation-one" };
  const first = new T3CodeBridge({ ...options, store: firstStore });
  let completedAt: string | null = null;
  let workerStopped: boolean | undefined;
  const second = new T3CodeBridge({ ...options, store: secondStore, async workerHasStopped(target) {
    assert.deepEqual(target, { threadId, runId });
    return workerStopped;
  } });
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
  let projectedProject = "project";
  const runId = "native-run";

  t.mock.method(globalThis, "fetch", (url: URL) => {
    if (url.pathname.endsWith("/rpc")) return Response.json({ ticket: "local-test" });
    assert.equal(decodeURIComponent(url.pathname), `/api/orchestration/threads/${threadId}`);
    if (!includeRun) return Response.json({}, { status: 404 });
    const stopped = interrupted && ++readsAfterInterrupt > 1;
    return Response.json({ projection: { thread: { id: threadId, projectId: projectedProject }, runs: [
      { id: "unrelated", threadId, userMessageId: "other-message", status: "completed", completedAt: "earlier" },
      { id: runId, threadId, userMessageId: messageId, status: stopped ? "interrupted" : "running",
        completedAt: stopped ? completedAt : null },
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
        if (starts === 1) {
          const prompt: string = payload.initialMessage.text;
          assert.doesNotMatch(prompt, /APP_REPORT_TOKEN|APP_REPORT_URL|--input-type/);
          const [relay] = [...prompt.matchAll(/' ([\w-]+) < "\$REPORT_FILE"/g)];
          assert.ok(relay);
          assert.equal([...prompt.matchAll(/node -e /g)].length, 1);
          reportPath = Buffer.from(relay[1], "base64url").toString();
        }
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
    launchKey: "stable-key", project: "project",
    prompt: reportInstructions({ run_id: 1, card_id: 1, launch_key: "stable-key", role: "work" }),
    model: { provider: "codex", name: "example-model" }, reporting: { url: reportUrl, token: bearer },
  };
  const runtime = new T3CodeRuntime(first, () => undefined);
  const restarted = new T3CodeRuntime(second, () => undefined);
  assert.deepEqual(await restarted.list("unused"), []);
  await assert.rejects(runtime.start({ ...launch, reporting: { url: reportUrl, token: "legacy" } }),
    (error) => error instanceof RuntimeError && error.kind === "refused");
  const oldMask = process.umask(0o777);
  try {
    await assert.rejects(runtime.start(launch), unclear);
  } finally {
    process.umask(oldMask);
  }
  await assert.rejects(restarted.list(launch.launchKey), unclear);
  await assert.rejects(restarted.start(launch), unclear);
  assert.equal(starts, 1);

  assert.equal(lstatSync(dirname(reportPath)).mode & 0o777, 0o700);
  assert.ok(lstatSync(reportPath).isSocket());
  assert.equal(lstatSync(reportPath).mode & 0o777, 0o600);
  const submitReport = () => new Promise<number | undefined>((resolve, reject) => {
    const message = request({ socketPath: reportPath, method: "POST", path: "/",
      headers: { "content-type": "application/json" } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    message.on("error", reject);
    message.end(JSON.stringify({ report: "synthetic" }));
  });
  assert.equal(await submitReport(), 204);
  assert.ok(reporterArgsClean);

  includeRun = true;
  projectedProject = "another-project";
  await assert.rejects(restarted.list(launch.launchKey), unclear);
  projectedProject = launch.project;
  const [found] = await restarted.list(launch.launchKey);
  assert.equal(found.observation.status, "running");
  assert.deepEqual(await restarted.start(launch), found.handle);
  await t.test("interrupted without a completion timestamp is unclear", async () => {
    await assert.rejects(restarted.cancel(found.handle), unclear);
    assert.equal(readsAfterInterrupt, 2);
    await assert.rejects(restarted.list(launch.launchKey), unclear);
  });

  completedAt = "later";
  await t.test("requires the run's worker evidence when available and reports coverage", async () => {
    workerStopped = false;
    await assert.rejects(restarted.cancel(found.handle), unclear);
    workerStopped = true;
    assert.deepEqual(await restarted.cancel(found.handle), { workerProcess: "stopped", backgroundProcesses: "unchecked" });
  });

  await t.test("the socket owner rejects reporting after another bridge records termination", async () => {
    assert.equal(await submitReport(), 410);
    assert.equal(submissions, 1);
  });
  assert.deepEqual(await runtime.cancel(found.handle), { workerProcess: "unchecked", backgroundProcesses: "unchecked" });
  includeRun = false;
  assert.equal((await restarted.list(launch.launchKey))[0].observation.status, "gone");
  assert.deepEqual(await restarted.start(launch), found.handle);
  assert.equal(starts, 1);

  await t.test("a stable installation ID separates thread IDs across installations", async () => {
    const originalThread = threadId;
    const otherStore = new DatabaseSync(":memory:");
    const other = new T3CodeBridge({ ...options, installationId: "installation-two", store: otherStore });
    try {
      await assert.rejects(new T3CodeRuntime(other, () => undefined).start({ ...launch, reporting: undefined }), unclear);
      assert.notEqual(threadId, originalThread);
      assert.equal(starts, 2);
    } finally {
      other.close();
      otherStore.close();
    }
  });
});

test("bridge startup removes owned stale relay directories and preserves live and unrelated entries", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "t3-bridge-"));
  const store = new DatabaseSync(":memory:");
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const deadPid = Number(execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }));
  assert.throws(() => process.kill(deadPid, 0), { code: "ESRCH" });
  const stale = join(directory, `agent-report-${deadPid}-Abc123`);
  const live = join(directory, `agent-report-${process.pid}-Abc123`);
  const unrelated = join(directory, `unrelated-${deadPid}-Abc123`);
  const linked = join(directory, `agent-report-${deadPid}-Def456`);
  for (const path of [stale, live, unrelated]) mkdirSync(path, { mode: 0o700 });
  symlinkSync(unrelated, linked);

  const bridge = new T3CodeBridge({ endpoint: new URL("https://api.github.com"), bearer: "test-session",
    installationId: "installation-one", store, reportDirectory: directory });
  bridge.close();
  assert.equal(existsSync(stale), false);
  assert.ok(lstatSync(live).isDirectory());
  assert.ok(lstatSync(unrelated).isDirectory());
  assert.ok(lstatSync(linked).isSymbolicLink());
});
