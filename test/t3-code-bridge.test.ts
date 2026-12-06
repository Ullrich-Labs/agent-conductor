import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openDatabase } from "../src/db/index.ts";
import { reportInstructions, RuntimeError, T3CodeBridge, T3CodeRuntime } from "../src/runtime/index.ts";

function unclear(error: unknown) {
  return error instanceof RuntimeError && error.kind === "unclear";
}

function permanent(error: unknown) {
  return error instanceof RuntimeError && error.kind === "permanent";
}

function refused(error: unknown) {
  return error instanceof RuntimeError && error.kind === "refused";
}

test("bridge fix turns recover lost replies and keep their reports and cancellation separate", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "t3-bridge-"));
  const database = join(directory, "bridge.sqlite");
  const store = new DatabaseSync(database);
  // Open a store created by the previous version of the bridge.
  store.exec(`CREATE TABLE t3_bridge_launch (
    launch_key TEXT PRIMARY KEY, reference TEXT UNIQUE NOT NULL, project TEXT NOT NULL,
    terminal_run TEXT, terminal_phase TEXT
  ) STRICT`);
  const otherStore = new DatabaseSync(database);
  const options = { endpoint: new URL("https://api.github.com"), bearer: "test-session", reportDirectory: directory,
    installationId: "installation-one" };
  const bridge = new T3CodeBridge({ ...options, store });
  const stops: unknown[] = [];
  const restarted = new T3CodeBridge({
    ...options, store: otherStore,
    async workerHasStopped(target) { stops.push(target); return true; },
  });
  const foreign = new T3CodeBridge({ ...options, store: otherStore, installationId: "installation-two" });
  const workerToken = `bridge.1.${randomBytes(32).toString("base64url")}`;
  const fixToken = `bridge.2.${randomBytes(32).toString("base64url")}`;
  const received: string[] = [];
  const reporter = createServer((req, res) => {
    received.push(req.headers.authorization ?? "");
    req.resume();
    res.writeHead(204).end();
  });
  t.after(() => {
    bridge.close();
    restarted.close();
    foreign.close();
    store.close();
    otherStore.close();
    reporter.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => reporter.listen(0, "127.0.0.1", resolve));
  const address = reporter.address();
  assert.ok(address && typeof address !== "string");
  const reportUrl = new URL("/api/agent/reports", `http:${"//"}127.0.0.1:${address.port}`).href;

  const paths: string[] = [];
  const runs: { id: string; threadId: string; userMessageId: string; status: string; completedAt: string | null }[] = [];
  let threadId = "";
  let archivedAt: string | null = null;
  let deletedAt: string | null = null;
  let projectedProject = "project";
  let projectionStatus = 200;
  let includeFix = false;
  let sends = 0;
  let launches = 0;
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    if (input.pathname.endsWith("/rpc")) return Response.json({ ticket: "local-test" });
    assert.equal(input.pathname, `/api/orchestration/threads/${encodeURIComponent(threadId)}`);
    if (projectionStatus !== 200) return new Response(null, { status: projectionStatus });
    return Response.json({ projection: {
      thread: { id: threadId, projectId: projectedProject, archivedAt, deletedAt },
      runs: includeFix ? runs : runs.slice(0, 1),
    } });
  });

  function addRun(messageId: string, prompt: string, status: string) {
    assert.ok(!prompt.includes(workerToken) && !prompt.includes(fixToken) && !prompt.includes(reportUrl));
    const relay = /' ([\w-]+) < "\$REPORT_FILE"/g;
    const [match, extra] = prompt.matchAll(relay);
    assert.ok(match && !extra);
    paths.push(Buffer.from(match[1], "base64url").toString());
    runs.push({ id: `native-${runs.length + 1}`, threadId, userMessageId: messageId,
      status, completedAt: status === "completed" ? "earlier" : null });
  }

  class StubSocket extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }

    send(body: string) {
      assert.ok(!body.includes(workerToken) && !body.includes(fixToken) && !body.includes(reportUrl));
      const { tag, payload } = JSON.parse(body);
      if (tag === "orchestration.launchThread") {
        launches++;
        threadId = payload.threadId;
        addRun(payload.initialMessage.messageId, payload.initialMessage.text, "completed");
      } else {
        assert.equal(tag, "orchestration.dispatchCommand");
        assert.equal(payload.threadId, threadId);
        if (payload.type === "message.dispatch") {
          sends++;
          assert.deepEqual(payload.dispatchMode, { type: "queue_after_active" });
          assert.equal(payload.modelSelection, undefined, "reuse the worker model when none is requested");
          assert.deepEqual(payload.attachments, []);
          assert.notEqual(payload.messageId, runs[0]!.userMessageId);
          assert.ok(payload.commandId && payload.messageId);
          addRun(payload.messageId, payload.text, "queued");
          this.dispatchEvent(new Event("close"));
          return;
        }
        assert.equal(payload.type, "queued-run.cancel");
        assert.equal(payload.runId, runs[1]!.id);
        Object.assign(runs[1]!, { status: "cancelled", completedAt: "later" });
      }
      this.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success" } }),
      }));
    }

    close() {}
  }
  const webSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  Object.defineProperty(globalThis, "WebSocket", { ...webSocket, value: StubSocket });
  t.after(() => Object.defineProperty(globalThis, "WebSocket", webSocket));

  const runtime = new T3CodeRuntime(bridge, () => undefined);
  const next = new T3CodeRuntime(restarted, () => undefined);
  const parent = await runtime.start({ launchKey: "work", project: "project", prompt: "Implement the task.",
    model: { provider: "codex", name: "example-model" }, reporting: { url: reportUrl, token: workerToken } });
  // Existing work launches have an implicit thread ID derived from the reference.
  store.prepare("UPDATE t3_bridge_launch SET thread_id = NULL WHERE reference = ?").run(parent.reference);
  const fix = { launchKey: "fix", project: "project", prompt: "Address the findings.", resume: parent,
    reporting: { url: reportUrl, token: fixToken } };
  const assertNoFix = async () => {
    assert.deepEqual(await next.list(fix.launchKey), []);
    assert.equal(sends, 0);
    assert.equal(paths.length, 1);
  };
  await t.test("rejects a different project, including a mismatched projection", async () => {
    await assert.rejects(runtime.start({ ...fix, project: "other" }), permanent);
    projectedProject = "other";
    await assert.rejects(runtime.start(fix), permanent);
    projectedProject = fix.project;
    await assertNoFix();
  });
  await t.test("rejects unknown or foreign handles and missing threads", async () => {
    await assert.rejects(runtime.start({ ...fix, resume: { ...parent, reference: "unknown" } }), permanent);
    await assert.rejects(runtime.start({ ...fix, resume: { ...parent, launchKey: "unknown" } }), permanent);
    await assert.rejects(new T3CodeRuntime(foreign, () => undefined).start(fix), permanent);
    projectionStatus = 404;
    await assert.rejects(runtime.start(fix), permanent);
    projectionStatus = 503;
    await assert.rejects(runtime.start(fix), unclear);
    projectionStatus = 200;
    await assertNoFix();
  });
  await t.test("rejects an archived or deleted thread", async () => {
    archivedAt = "earlier";
    await assert.rejects(runtime.start(fix), permanent);
    archivedAt = null;
    deletedAt = "earlier";
    await assert.rejects(runtime.start(fix), permanent);
    deletedAt = null;
    await assertNoFix();
  });
  await t.test("rejects reusing the worker relay credential through another bridge", async () => {
    await assert.rejects(next.start({ ...fix, reporting: { ...fix.reporting, token: workerToken } }), refused);
    await assertNoFix();
  });

  await assert.rejects(runtime.start(fix), unclear);
  await assert.rejects(next.start(fix), unclear);
  await assert.rejects(next.list(fix.launchKey), unclear);
  includeFix = true;
  const [recovered] = await next.list(fix.launchKey);
  assert.equal(recovered?.observation.status, "running");
  assert.notEqual(recovered.handle.reference, parent.reference);
  assert.deepEqual(await next.start(fix), recovered.handle);

  const [workPath, fixPath] = paths;
  assert.notEqual(workPath, fixPath);
  const submit = (socketPath: string) => new Promise<number | undefined>((resolve, reject) => {
    const message = request({ socketPath, method: "POST", path: "/", agent: false,
      headers: { "content-type": "application/json" } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    message.on("error", reject);
    message.end("{}");
  });
  assert.equal(await submit(fixPath!), 204);
  assert.deepEqual(received, [`Bearer ${fixToken}`]);
  const before = await next.status(parent);
  assert.equal(before.status, "idle");
  assert.equal(await submit(workPath!), 410);
  assert.deepEqual(await next.cancel(parent), { workerProcess: "stopped", backgroundProcesses: "unchecked" });
  assert.equal((await next.status(recovered.handle)).status, "running");
  assert.deepEqual(await next.cancel(recovered.handle), { workerProcess: "stopped", backgroundProcesses: "unchecked" });
  assert.deepEqual(await next.status(parent), before);
  assert.deepEqual(stops, [{ threadId, runId: runs[0]!.id }, { threadId, runId: runs[1]!.id }]);
  assert.equal(await submit(fixPath!), 410);
  includeFix = false;
  assert.equal((await next.list(fix.launchKey))[0]?.observation.status, "gone");
  assert.deepEqual(await next.start(fix), recovered.handle);
  assert.equal(launches, 1);
  assert.equal(sends, 1);
});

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
    const message = request({ socketPath: reportPath, method: "POST", path: "/", agent: false,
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
  await t.test("the socket owner removes its relay when reading the other bridge's terminal record", async () => {
    assert.ok(existsSync(reportPath));
    assert.deepEqual(await runtime.cancel(found.handle), { workerProcess: "unchecked", backgroundProcesses: "unchecked" });
    assert.equal(existsSync(reportPath), false);
    assert.equal(existsSync(dirname(reportPath)), false);
    await assert.rejects(submitReport(), { code: "ENOENT" });
  });
  includeRun = false;
  assert.equal((await restarted.list(launch.launchKey))[0].observation.status, "gone");
  assert.deepEqual(await restarted.start(launch), found.handle);
  assert.equal(starts, 1);
});

test("independent bridge processes derive the same thread ID from the same stored installation and launch key", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "t3-bridge-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const appFile = join(directory, "app.sqlite");
  const otherAppFile = join(directory, "other.sqlite");
  openDatabase(appFile).close();
  openDatabase(otherAppFile).close();
  const dbModule = new URL("../src/db/index.ts", import.meta.url).href;
  const runtimeModule = new URL("../src/runtime/index.ts", import.meta.url).href;

  const deriveThreadId = (file: string) => execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    const [file, reportDirectory, dbModule, runtimeModule] = process.argv.slice(1);
    const { getInstallationId } = await import(dbModule);
    const { T3CodeBridge } = await import(runtimeModule);
    const app = new DatabaseSync(file, { readOnly: true });
    const store = new DatabaseSync(":memory:");
    globalThis.fetch = async () => Response.json({ ticket: "local-test" });
    globalThis.WebSocket = class extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(body) {
        const { tag, payload } = JSON.parse(body);
        if (tag !== "orchestration.launchThread") throw new Error("Expected a new launch.");
        console.log(payload.threadId);
        this.dispatchEvent(new MessageEvent("message", {
          data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success" } }),
        }));
      }
      close() {}
    };
    const bridge = new T3CodeBridge({ endpoint: new URL("https://api.github.com"), bearer: "test-session",
      installationId: getInstallationId(app), store, reportDirectory });
    try {
      await bridge.ensureRun({ launchKey: "stable-key", project: "project", prompt: "Run the task.",
        model: { provider: "codex", name: "example-model" } });
    } finally {
      bridge.close();
      app.close();
      store.close();
    }
  `, file, directory, dbModule, runtimeModule], { encoding: "utf8" }).trim();

  const first = deriveThreadId(appFile);
  assert.ok(first);
  assert.equal(deriveThreadId(appFile), first);
  assert.notEqual(deriveThreadId(otherAppFile), first);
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
