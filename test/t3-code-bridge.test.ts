import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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

test("report-only T3 threads bind to separate empty workspaces and use the scoped relay", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "t3-triage-"));
  const store = new DatabaseSync(":memory:");
  const bridge = new T3CodeBridge({ endpoint: new URL("https://api.github.com"), bearer: "fixture",
    store, reportDirectory: directory, installationId: "triage-fixture", runtimeMode: "full-access" });
  t.after(() => { bridge.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const requests: { tag: string; payload: {
    threadId: string; runtimeMode: string; workspaceStrategy: { type: string; worktreePath: string };
    initialMessage: { messageId: string; text: string };
  } }[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    if (input.pathname.endsWith("/rpc")) return Response.json({ ticket: "local-test" });
    const launch = requests.find(({ payload }) => input.pathname.endsWith(encodeURIComponent(payload.threadId)))!.payload;
    return Response.json({ projection: { thread: { id: launch.threadId, projectId: "fixture" },
      runs: [{ id: "turn", threadId: launch.threadId, userMessageId: launch.initialMessage.messageId,
        status: "completed", completedAt: "earlier" }] } });
  });
  class Socket extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(body: string) {
      requests.push(JSON.parse(body));
      this.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success" } }),
      }));
    }
    close() {}
  }
  const webSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  Object.defineProperty(globalThis, "WebSocket", { ...webSocket, value: Socket });
  t.after(() => Object.defineProperty(globalThis, "WebSocket", webSocket));
  const runtime = new T3CodeRuntime(bridge, () => undefined);
  const reportUrl = "https://api.github.com" + "/api/agent/reports";
  const firstBearer = `bridge.71.${randomBytes(32).toString("base64url")}`;
  const secondBearer = `bridge.72.${randomBytes(32).toString("base64url")}`;
  const start = {
    launchKey: "triage-1", project: "fixture", prompt: "Only this bounded evidence.", reportOnly: true,
    model: { provider: "codex", name: "example-model" }, reporting: { url: reportUrl, token: firstBearer },
  } as const;
  await assert.rejects(runtime.start({ ...start, worktree: { base: "a".repeat(40) } }), permanent);
  await assert.rejects(runtime.start({ ...start, reporting: undefined }), permanent);
  const one = await runtime.start(start);
  const bearer = secondBearer;
  const secondReport = { url: reportUrl, token: bearer };
  await runtime.start({ ...start, launchKey: "triage-2", reporting: secondReport });
  const [first, second] = requests.map(({ tag, payload }) => {
    assert.equal(tag, "orchestration.launchThread");
    assert.equal(payload.runtimeMode, "approval-required");
    assert.equal(payload.workspaceStrategy.type, "existing_worktree");
    const path = payload.workspaceStrategy.worktreePath;
    assert.equal(dirname(path), directory);
    assert.deepEqual(readdirSync(path), []);
    assert.equal(lstatSync(path).mode & 0o777, 0o700);
    assert.match(payload.initialMessage.text, /Only this bounded evidence/);
    assert.match(payload.initialMessage.text, /<<'TRIAGE_REPORT'/);
    assert.ok(!payload.initialMessage.text.includes(firstBearer) && !payload.initialMessage.text.includes(secondBearer));
    return path;
  });
  assert.notEqual(first, second);
  assert.equal((await runtime.status(one)).status, "idle");
  assert.equal(existsSync(first!), false);
  assert.equal(existsSync(second!), true);
});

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
  let threadOnly = false;
  const restarted = new T3CodeBridge({
    ...options, store: otherStore,
    async workerHasStopped(target) {
      stops.push(target);
      return { ...target, runId: threadOnly ? undefined : target.runId, stopped: true };
    },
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
  let recoveryProbes: number[] | undefined;
  let projectionUnavailableOnce: (() => void) | undefined;
  let visibleRuns = 1;
  let projectedThread: string | undefined;
  let rejectDispatch: string | undefined;
  const commandIds: string[] = [];
  let validation: { reached(): void; wait: Promise<void> } | undefined;
  let sends = 0;
  let launches = 0;
  let loseReply = false;
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    if (input.pathname === "/.well-known/t3/environment") return Response.json({ environmentId: "test-environment" });
    if (input.pathname.endsWith("/rpc")) return Response.json({ ticket: "local-test" });
    if (input.pathname.endsWith("/shell")) return Response.json({});
    assert.equal(input.pathname, `/api/orchestration/threads/${encodeURIComponent(threadId)}`);
    if (validation) {
      const gate = validation;
      validation = undefined;
      gate.reached();
      await gate.wait;
    }
    if (projectionStatus !== 200) return new Response(null, { status: projectionStatus });
    recoveryProbes?.push(performance.now());
    if (projectionUnavailableOnce) {
      const notify = projectionUnavailableOnce;
      projectionUnavailableOnce = undefined;
      notify();
      return new Response(null, { status: 503 });
    }
    if (recoveryProbes && recoveryProbes.length < 4) return new Response(null, { status: 503 });
    return Response.json({ projection: {
      thread: { id: projectedThread ?? threadId, projectId: projectedProject, archivedAt, deletedAt },
      runs: runs.slice(0, visibleRuns),
    } });
  });

  function addRun(messageId: string, prompt: string, status: string) {
    assert.ok(!prompt.includes(workerToken) && !prompt.includes(fixToken) && !prompt.includes(reportUrl));
    const relay = /' ([\w-]+) < "\$REPORT_FILE"/g;
    const [match, extra] = prompt.matchAll(relay);
    assert.ok(!extra);
    if (match) paths.push(Buffer.from(match[1], "base64url").toString());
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
          if (rejectDispatch) assert.equal(payload.modelSelection.model, "different-model");
          else assert.equal(payload.modelSelection, undefined, "reuse the worker model when none is requested");
          assert.deepEqual(payload.attachments, []);
          assert.notEqual(payload.messageId, runs[0]!.userMessageId);
          assert.ok(payload.commandId && payload.messageId);
          if (rejectDispatch) {
            this.dispatchEvent(new MessageEvent("message", {
              data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Failure", cause: [{
                _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError",
                  commandId: payload.commandId, message: `Thread ${threadId} ${rejectDispatch}` },
              }] } }),
            }));
            return;
          }
          commandIds.push(payload.commandId);
          addRun(payload.messageId, payload.text, commandIds.length === 1 ? "queued" : "running");
          if (commandIds.length === 1 || loseReply) {
            this.dispatchEvent(new Event("close"));
            return;
          }
        } else {
          const target = runs.find((run) => run.id === payload.runId)!;
          assert.equal(payload.type, target.status === "queued" ? "queued-run.cancel" : "run.interrupt");
          Object.assign(target, { status: "cancelled", completedAt: "later" });
        }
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
  const pairedIdentity = createHash("sha256").update("test-environment").digest("hex");
  bridge.setPairingIdentitySource(() => pairedIdentity);
  restarted.setPairingIdentitySource(() => pairedIdentity);
  const next = new T3CodeRuntime(restarted, () => undefined);
  const parent = await runtime.start({ launchKey: "work", project: "project", prompt: "Implement the task.",
    model: { provider: "codex", name: "example-model" }, reporting: { url: reportUrl, token: workerToken } });
  // Existing work launches have an implicit thread ID derived from the reference.
  store.prepare("UPDATE t3_bridge_launch SET thread_id = NULL WHERE reference = ?").run(parent.reference);
  const fix = { launchKey: "fix", project: "project", prompt: "Address the findings.", resume: parent,
    reporting: { url: reportUrl, token: fixToken } };
  const testFix = (key: string) => ({ ...fix, launchKey: key, reporting: undefined });
  await t.test("rejects a different project, including a mismatched projection", async () => {
    await assert.rejects(runtime.start({ ...testFix("foreign-project"), project: "other" }), permanent);
    projectedProject = "other";
    await assert.rejects(runtime.start(testFix("wrong-project")), permanent);
    projectedProject = fix.project;
    await assert.rejects(next.list("wrong-project"), permanent);
  });
  await t.test("records refusal of an unknown, foreign, archived or deleted target", async () => {
    await assert.rejects(runtime.start({ ...testFix("unknown-ref"), resume: { ...parent, reference: "unknown" } }), permanent);
    await assert.rejects(runtime.start({ ...testFix("unknown-key"), resume: { ...parent, launchKey: "unknown" } }), permanent);
    await assert.rejects(new T3CodeRuntime(foreign, () => undefined).start(testFix("foreign-app")), permanent);
    const unavailable = (error: unknown) => permanent(error) && (error as RuntimeError).reason === "resume-unavailable";
    projectionStatus = 404;
    await assert.rejects(runtime.start(testFix("missing")), unavailable);
    projectionStatus = 200;
    archivedAt = "earlier";
    await assert.rejects(runtime.start(testFix("archived")), unavailable);
    archivedAt = null;
    deletedAt = "earlier";
    await assert.rejects(runtime.start(testFix("deleted")), unavailable);
    deletedAt = null;
    for (const key of ["missing", "archived", "deleted"]) await assert.rejects(next.list(key), unavailable);
  });
  await t.test("rejects reusing the worker relay credential through another bridge", async () => {
    await assert.rejects(next.start({ ...fix, reporting: { ...fix.reporting, token: workerToken } }), refused);
    assert.deepEqual(await next.list(fix.launchKey), []);
    assert.equal(sends, 0);
    assert.equal(paths.length, 1);
  });

  let reached!: () => void;
  let resumeValidation!: () => void;
  const entered = new Promise<void>((resolve) => { reached = resolve; });
  const release = new Promise<void>((resolve) => { resumeValidation = resolve; });
  validation = { reached, wait: release };
  const pending = assert.rejects(runtime.start(fix), unclear);
  await entered;
  try {
    await assert.rejects(next.list(fix.launchKey), unclear);
  } finally {
    resumeValidation();
    await pending;
  }
  await assert.rejects(next.start(fix), unclear);
  await assert.rejects(next.list(fix.launchKey), unclear);
  visibleRuns = 2;
  projectedThread = "wrong-thread";
  await assert.rejects(next.list(fix.launchKey), unclear);
  projectedThread = undefined;
  const [recovered] = await next.list(fix.launchKey);
  assert.equal(recovered?.observation.status, "queued");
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
  await t.test("reopens the original socket when the bridge restarts during a fix", async () => {
    assert.ok(!existsSync(workPath!), "observing the parent during resume retired its relay");
    assert.equal(await submit(fixPath!), 204);
    bridge.close();
    await assert.rejects(submit(fixPath!), { code: "ENOENT" });
    // Leave the stale ownership marker that an interrupted bridge process would leave.
    mkdirSync(dirname(fixPath!), { mode: 0o700 });
    const deadPid = execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).trim();
    symlinkSync(deadPid, join(dirname(fixPath!), "owner"));
    const unavailable = new Promise<void>((resolve) => { projectionUnavailableOnce = resolve; });
    const probes: number[] = [];
    recoveryProbes = probes;
    const recovery = restarted.restoreReportRelays((key) => key === fix.launchKey ? fix.reporting : undefined);
    await unavailable;
    await assert.rejects(submit(fixPath!), { code: "ENOENT" });
    await recovery;
    recoveryProbes = undefined;
    assert.equal(probes.length, 4);
    assert.ok(probes[1] - probes[0] >= 80, "first retry respects the initial backoff");
    assert.ok(probes[2] - probes[1] >= 160, "second retry respects the increased backoff");
    assert.ok(probes[3] - probes[2] >= 320, "third retry respects the increased backoff");
    assert.equal(await submit(fixPath!), 204);
    assert.deepEqual(received, Array(2).fill(`Bearer ${fixToken}`));
  });

  await t.test("identifies a definite rejection and preserves it on the launch key", async () => {
    const busy = { ...testFix("busy"), model: { provider: "another-provider", name: "different-model" } };
    rejectDispatch = "has an active turn. Wait for it to finish, then retry the provider selection change.";
    await assert.rejects(next.start(busy), permanent);
    rejectDispatch = undefined;
    await assert.rejects(next.list("busy"), permanent);
    await assert.rejects(next.start(busy), permanent);
    assert.equal(sends, 2);
  });

  await t.test("resends only a pre-dispatch reservation and waits for the accepted turn to appear", async () => {
    const fix2 = testFix("fix-two");
    const interrupted = new T3CodeBridge({ ...options, store });
    projectionStatus = 503;
    await assert.rejects(new T3CodeRuntime(interrupted, () => undefined).start(fix2), unclear);
    interrupted.close();
    await assert.rejects(next.list(fix2.launchKey), unclear);
    projectionStatus = 200;
    await assert.rejects(next.recoverPendingStart(fix2), unclear);
    assert.equal(commandIds.length, 2);
    assert.notEqual(commandIds[0], commandIds[1]);
    await assert.rejects(next.list(fix2.launchKey), unclear);
    assert.equal(await next.recoverPendingStart(fix2), undefined);
    visibleRuns = 3;
    assert.equal((await next.list(fix2.launchKey))[0]?.observation.status, "running");
    assert.equal(sends, 3);
  });

  const before = await next.status(parent);
  assert.equal(before.status, "idle");
  const [secondFix] = await next.list("fix-two");
  assert.ok(secondFix);
  threadOnly = true;
  assert.deepEqual(await next.cancel(recovered.handle), { workerProcess: "unchecked", backgroundProcesses: "unchecked" });
  assert.equal((await next.status(secondFix.handle)).status, "running");
  assert.equal((await next.status(recovered.handle)).status, "gone");
  threadOnly = false;
  assert.deepEqual(await next.cancel(recovered.handle), { workerProcess: "stopped", backgroundProcesses: "unchecked" });
  assert.deepEqual(await next.status(parent), before);
  assert.deepEqual(stops, [
    { threadId, runId: runs[1]!.id },
    { threadId, runId: runs[1]!.id },
  ]);
  await assert.rejects(submit(fixPath!), { code: "ENOENT" });
  await t.test("a lone 404 does not close a run, and restart retains only provisional evidence", async (t) => {
    let now = Date.now();
    const safety = { safetyIntervalMs: 10_000 };
    t.mock.method(Date, "now", () => now);
    projectionStatus = 404;
    await assert.rejects(next.status(secondFix.handle, undefined, safety), unclear);
    const terminal = () => store.prepare("SELECT terminal_run FROM t3_bridge_launch WHERE launch_key = 'fix-two'").get()?.terminal_run;
    assert.equal(terminal(), null);

    const restartedStore = new DatabaseSync(database);
    const restartedBridge = new T3CodeBridge({ ...options, store: restartedStore });
    t.after(() => { restartedBridge.close(); restartedStore.close(); });
    const afterRestart = new T3CodeRuntime(restartedBridge, () => undefined);
    now += 1_000;
    projectionStatus = 200;
    assert.equal((await afterRestart.status(secondFix.handle, undefined, safety)).status, "running");
    assert.equal(terminal(), null);

    projectionStatus = 404;
    await assert.rejects(next.status(secondFix.handle, undefined, safety), unclear);
    await assert.rejects(afterRestart.status(secondFix.handle, undefined, safety), unclear, "a second 404 too soon proves nothing");
    now += 1_000;
    assert.equal((await afterRestart.health()).available, true);
    now += 9_000;
    await assert.rejects(afterRestart.status(secondFix.handle, undefined, safety), unclear);
    assert.equal((await afterRestart.health()).available, true);
    assert.deepEqual(await afterRestart.status(secondFix.handle, undefined, safety), {
      status: "gone", goneConfirmed: true, id: (await next.status(secondFix.handle)).id,
    });
    assert.ok(terminal());
    projectionStatus = 200;
  });
  assert.deepEqual(await next.cancel(secondFix.handle), { workerProcess: "unchecked", backgroundProcesses: "unchecked" });
  assert.equal((await next.list(fix.launchKey))[0]?.observation.status, "gone");
  assert.deepEqual(await next.start(fix), recovered.handle);
  assert.equal(launches, 1);
  assert.equal(sends, 3);

  for (const outcome of ["completed", "unknown", "a different native turn"]) {
    await t.test(`restart keeps the relay closed when the fix is ${outcome}`, async (t) => {
      const previous = new T3CodeBridge({ ...options, store });
      const restored = new T3CodeBridge({ ...options, store: otherStore });
      t.after(() => { previous.close(); restored.close(); });
      const id = 2 + paths.length;
      const reporting = { url: reportUrl, token: `bridge.${id}.${randomBytes(32).toString("base64url")}` };
      const request = { ...testFix(`restart-${outcome}`), reporting };
      projectionStatus = 200;
      visibleRuns = runs.length + 1;
      const handle = await new T3CodeRuntime(previous, () => undefined).start(request);
      const path = paths.at(-1)!;
      assert.ok(existsSync(path));
      previous.close();
      const run = runs.at(-1)!;
      const originalNativeRun = run.id;
      if (outcome === "completed") Object.assign(run, { status: "completed", completedAt: "while-offline" });
      else if (outcome === "unknown") projectionStatus = 503;
      else run.id = "unexpected-native-run";

      const log = t.mock.method(console, "error", () => {});
      const terminalLog = t.mock.method(console, "info", () => {});
      // The app still has the run open and can still derive its scoped credential.
      const blocked = await restored.restoreReportRelays(
        (key) => key === request.launchKey ? reporting : undefined, AbortSignal.timeout(350));
      const beforeSubmit = received.length;
      await assert.rejects(submit(path), { code: "ENOENT" });
      assert.equal(received.length, beforeSubmit);
      const saved = otherStore.prepare("SELECT native_run, terminal_run, terminal_phase FROM t3_bridge_launch WHERE reference = ?")
        .get(handle.reference)!;
      assert.equal(saved.native_run, originalNativeRun);
      if (outcome === "completed") {
        assert.equal(saved.terminal_run, run.id);
        assert.equal(saved.terminal_phase, "waiting");
        assert.deepEqual(blocked, []);
        assert.equal(log.mock.callCount(), 0);
        const again = new T3CodeBridge({ ...options, store: otherStore });
        t.after(() => again.close());
        assert.deepEqual(await again.restoreReportRelays((key) => key === request.launchKey ? reporting : undefined), []);
        assert.deepEqual(terminalLog.mock.calls.map((call) => call.arguments),
          [["T3 Code report relay recovery found terminal turns. Their relays remain closed."]]);
      } else {
        assert.equal(saved.terminal_run, null);
        assert.deepEqual(blocked, [request.launchKey]);
        assert.deepEqual(log.mock.calls.map((call) => call.arguments),
          [["T3 Code report relay recovery timed out. Unverified relays remain closed."]]);
      }
    });
  }

  await t.test("a report reminder recovers a lost reply once and tracks its own turn and socket", async (t) => {
    const beforeSend = sends;
    const reporting = { url: reportUrl, token: workerToken };
    projectionStatus = 200;
    visibleRuns = runs.length;
    loseReply = true;
    await assert.rejects(next.send(parent, "Send the missing report.", "reminder-1", undefined, reporting), unclear);
    loseReply = false;
    await assert.rejects(next.wasSent(parent, "reminder-1"), unclear, "an invisible turn has an unknown outcome");
    assert.equal((await next.status(parent)).status, "idle", "an unconfirmed reminder does not hide its parent");
    assert.equal((await next.cancel(parent)).workerProcess, "unchecked", "a missing dispatched reminder may still run");
    await assert.rejects(next.send(parent, "Send the missing report.", "reminder-1", undefined, reporting), unclear);
    assert.equal(sends, beforeSend + 1);
    visibleRuns++;
    assert.equal(await next.wasSent(parent, "reminder-1"), true);
    await next.send(parent, "Send the missing report.", "reminder-1", undefined, reporting);
    assert.equal(sends, beforeSend + 1);
    assert.equal((await next.status(parent)).status, "running");
    const nudgePath = paths.at(-1)!;
    assert.notEqual(nudgePath, workPath);
    assert.equal(await submit(nudgePath), 204);
    assert.equal(received.at(-1), `Bearer ${workerToken}`);

    restarted.close();
    const afterRestart = new T3CodeBridge({ ...options, store,
      async workerHasStopped(target) { return { ...target, stopped: true }; } });
    t.after(() => afterRestart.close());
    assert.deepEqual(await afterRestart.restoreReportRelays((key) => key === parent.launchKey ? reporting : undefined), []);
    assert.equal(await submit(nudgePath), 204);
    assert.equal(received.at(-1), `Bearer ${workerToken}`);
    await assert.rejects(submit(workPath!), { code: "ENOENT" });
    assert.equal((await new T3CodeRuntime(afterRestart, () => undefined).cancel(parent)).workerProcess, "stopped");
    assert.equal(runs.at(-1)?.status, "cancelled");
    await assert.rejects(submit(nudgePath), { code: "ENOENT" });

    archivedAt = "earlier";
    await assert.rejects(next.send(parent, "Send the missing report.", "reminder-2", undefined, reporting), permanent);
    assert.equal(sends, beforeSend + 1);
  });
});

test("cancellation interrupts the parent and every visible reminder while holding for an invisible turn", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "cancel-reminders-"));
  const store = new DatabaseSync(":memory:");
  const bridge = new T3CodeBridge({ store, endpoint: new URL("https://api.github.com"), bearer: "synthetic-session",
    installationId: "cancel-test", reportDirectory: directory,
    async workerHasStopped(target) { return { ...target, stopped: true }; },
  });
  const socket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  t.after(() => { bridge.close(); store.close(); rmSync(directory, { recursive: true, force: true });
    Object.defineProperty(globalThis, "WebSocket", socket); });
  const threadId = "shared-thread";
  const turns = ["parent", "queued", "running", "invisible"].map((reference) => ({
    reference, id: `native-${reference}`, userMessageId: `bridge:message:${reference}`, threadId,
    status: reference === "queued" ? "queued" : "running", completedAt: null as string | null,
  }));
  const insert = store.prepare(`INSERT INTO t3_bridge_launch
    (launch_key, reference, project, thread_id, delivery, parent_ref, nudge) VALUES (?, ?, 'project', ?, ?, ?, ?)`);
  for (const { reference } of turns) insert.run(reference, reference, threadId, reference === "invisible" ? "dispatching" : "accepted",
    reference === "parent" ? null : "parent", reference === "parent" ? null : 1);
  let reveal = false;
  t.mock.method(globalThis, "fetch", (url: URL) => url.pathname.endsWith("/rpc") ? Response.json({ ticket: "stub" })
    : Response.json({ projection: { thread: { id: threadId, projectId: "project" },
        runs: turns.filter((turn) => turn.reference !== "invisible" || reveal) } }));
  const stops = new Map<string, string>();
  class StubSocket extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(body: string) {
      const { payload } = JSON.parse(body);
      const turn = turns.find(({ id }) => id === payload.runId)!;
      stops.set(turn.reference, payload.type);
      Object.assign(turn, { status: "cancelled", completedAt: "later" });
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success" } }) }));
    }
    close() {}
  }
  Object.defineProperty(globalThis, "WebSocket", { ...socket, value: StubSocket });
  const runtime = new T3CodeRuntime(bridge, () => undefined);
  const handle = { launchKey: "parent", reference: "parent" };
  assert.equal((await runtime.cancel(handle)).workerProcess, "unchecked");
  assert.equal(stops.get("parent"), "run.interrupt");
  assert.equal(stops.get("queued"), "queued-run.cancel");
  assert.equal(stops.get("running"), "run.interrupt");
  assert.equal(stops.has("invisible"), false);
  reveal = true;
  assert.equal((await runtime.cancel(handle)).workerProcess, "stopped");
  assert.equal(stops.get("invisible"), "run.interrupt");
});

test("thread absence requires fresh status evidence, intervening health, and an isolated failure", async (t) => {
  async function fixture(t: TestContext, interval = 10_000) {
    const directory = mkdtempSync(join(tmpdir(), "t3-evidence-"));
    const database = join(directory, "bridge.db");
    const store = new DatabaseSync(database);
    const options = { endpoint: new URL("https://api.github.com"), bearer: "stub", reportDirectory: directory,
      installationId: "status-installation" };
    const bridge = new T3CodeBridge({ ...options, store });
    const next = new T3CodeRuntime(bridge, () => undefined);
    const health = () => next.health();
    let now = 100_000;
    let environmentId = "test-environment";
    t.mock.method(Date, "now", () => now);
    const modes = new Map<string, "active" | "missing" | "archived">();
    const handles = [
      { launchKey: "first", reference: "ref-first", threadId: "thread-a" },
      { launchKey: "same-thread", reference: "ref-same", threadId: "thread-a" },
      { launchKey: "other-thread", reference: "ref-other", threadId: "thread-b" },
    ];
    const [first, same, other] = handles;
    for (const { launchKey, reference, threadId } of handles) {
      store.prepare(`INSERT INTO t3_bridge_launch (launch_key, reference, project, thread_id, delivery, native_run)
        VALUES (?, ?, 'project', ?, 'accepted', ?)`).run(launchKey, reference, threadId, reference);
    }
    t.mock.method(globalThis, "fetch", (url: URL) => {
      if (url.pathname === "/.well-known/t3/environment") return Response.json({ environmentId });
      if (url.pathname.endsWith("/shell")) return Response.json({});
      const threadId = decodeURIComponent(url.pathname.split("/").at(-1)!);
      const mode = modes.get(threadId);
      if (mode === "missing") return new Response(null, { status: 404 });
      const runs = handles.filter((item) => item.threadId === threadId).map(({ reference }) => ({
        id: reference, threadId, userMessageId: `bridge:message:${reference}`, status: "running", completedAt: null,
      }));
      return Response.json({ projection: { thread: { id: threadId, projectId: "project", archivedAt: mode === "archived" ? "earlier" : null }, runs } });
    });
    t.after(() => { bridge.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
    const pairedIdentity = createHash("sha256").update(environmentId).digest("hex");
    bridge.setPairingIdentitySource(() => pairedIdentity);
    assert.equal((await next.status(first!)).status, "running");
    return { bridge, next, store, interval, modes, first: first!, same: same!, other: other!, health,
      changeIdentity() { environmentId = "other-environment"; },
      advance(ms: number) { now += ms; },
      status(handle = first!, runtime = next) { return runtime.status(handle, undefined, { safetyIntervalMs: interval }); },
      restart() {
        const reopened = new DatabaseSync(database);
        const restarted = new T3CodeBridge({ ...options, store: reopened });
        restarted.setPairingIdentitySource(() => pairedIdentity);
        t.after(() => { restarted.close(); reopened.close(); });
        return new T3CodeRuntime(restarted, () => undefined);
      },
    };
  }

  await t.test("rapid misses and non-status reads do not establish absence", async (t) => {
    const f = await fixture(t);
    f.modes.set(f.first.threadId, "missing");
    await assert.rejects(f.next.list(f.first.launchKey), unclear);
    await assert.rejects(f.next.cancel(f.first), unclear);
    await assert.rejects(f.next.status(f.first, undefined, "recovery"), unclear);
    const dedupe = "reminder";
    const reminderKey = "nudge:" + createHash("sha256").update(JSON.stringify([f.first.reference, dedupe])).digest("hex");
    f.store.prepare(`INSERT INTO t3_bridge_launch (launch_key, reference, project, thread_id, delivery, parent_ref, nudge)
      VALUES (?, 'reminder-run', 'project', ?, 'dispatching', ?, 1)`).run(reminderKey, f.first.threadId, f.first.reference);
    await assert.rejects(f.next.wasSent(f.first, dedupe), unclear);
    assert.deepEqual(f.store.prepare("SELECT * FROM t3_bridge_thread_absence").all(), []);
    await assert.rejects(f.status(), unclear);
    f.advance(500);
    await f.health();
    f.advance(500);
    await assert.rejects(f.status(), unclear);
    await f.health();
    await assert.rejects(f.status(), unclear);
    f.modes.delete(f.first.threadId);
    assert.equal((await f.status()).status, "running");
  });

  await t.test("a successful read of a different turn clears evidence for the entire thread", async (t) => {
    const f = await fixture(t);
    f.modes.set(f.first.threadId, "missing");
    await assert.rejects(f.status(), unclear);
    f.advance(f.interval / 2);
    f.modes.delete(f.first.threadId);
    assert.equal((await f.next.list(f.same.launchKey))[0]?.observation.status, "running");
    f.modes.set(f.first.threadId, "missing");
    f.advance(f.interval / 2);
    await assert.rejects(f.status(), unclear);
    await f.health();
    await assert.rejects(f.status(), unclear);
    assert.equal(f.store.prepare("SELECT paired_at FROM t3_bridge_thread_absence").get()?.paired_at, null);
  });

  await t.test("days-old evidence expires across a restart", async (t) => {
    const f = await fixture(t);
    f.modes.set(f.first.threadId, "missing");
    await assert.rejects(f.status(), unclear);
    f.advance(f.interval / 2);
    await f.health();
    const restart = f.restart();
    f.advance(2 * 24 * 60 * 60_000);
    await assert.rejects(f.status(f.first, restart), unclear);
    await restart.health();
    await assert.rejects(f.status(f.first, restart), unclear);
    assert.equal(f.store.prepare("SELECT paired_at FROM t3_bridge_thread_absence").get()?.paired_at, null);
  });

  await t.test("a known healthy thread between spaced checks can corroborate an isolated missing thread", async (t) => {
    const f = await fixture(t);
    f.modes.set(f.first.threadId, "missing");
    await assert.rejects(f.status(), unclear);
    const restart = f.restart();
    f.advance(f.interval);
    await assert.rejects(f.status(f.first, restart), unclear, "spacing alone supplies no healthy witness");
    assert.equal(f.store.prepare("SELECT paired_at FROM t3_bridge_thread_absence").get()?.paired_at, null);
    f.advance(1);
    assert.equal((await f.next.list(f.other.launchKey))[0]?.observation.status, "running");
    f.advance(1);
    await assert.rejects(f.status(f.first, restart), unclear);
    assert.equal((await restart.health()).available, true);
    assert.equal((await f.status(f.first, restart)).goneConfirmed, true);
    assert.equal((await f.next.list(f.first.launchKey))[0]?.observation.status, "gone");
  });

  await t.test("the second miss cannot win a race with a server-wide 404 pattern", async (t) => {
    const f = await fixture(t);
    const log = t.mock.method(console, "error", () => {});
    f.modes.set(f.first.threadId, "missing");
    await assert.rejects(f.status(), unclear);
    f.advance(f.interval / 2);
    assert.equal((await f.health()).available, true);
    f.advance(f.interval / 2);
    await assert.rejects(f.status(), unclear, "the first turn checked cannot settle before the host sweep");
    f.modes.set(f.other.threadId, "missing");
    await assert.rejects(f.status(f.other), unclear);
    assert.equal((await f.health()).available, false, "even a healthy shell cannot clear a multi-thread outage");
    f.advance(f.interval);
    await assert.rejects(f.status(), unclear);
    await assert.rejects(f.status(f.other), unclear);
    assert.equal((await f.health()).available, false);
    assert.equal(f.store.prepare("SELECT count(*) AS count FROM t3_bridge_launch WHERE terminal_run IS NOT NULL").get()?.count, 0);
    assert.equal(log.mock.callCount(), 1);
    f.modes.delete(f.other.threadId);
    f.advance(f.interval / 2);
    assert.equal((await f.status(f.other)).status, "running");
    assert.equal((await f.health()).available, true);
    f.advance(f.interval / 2);
    await assert.rejects(f.status(), unclear);
    assert.equal(f.store.prepare("SELECT paired_at FROM t3_bridge_thread_absence").get()?.paired_at, null,
      "a 404 from the outage cannot start a new pair");
  });

  await t.test("an archive with stale active work needs the same evidence and cancellation refuses immediately", async (t) => {
    const f = await fixture(t);
    f.modes.set(f.first.threadId, "archived");
    await assert.rejects(f.status(), unclear);
    await assert.rejects(f.next.cancel(f.first), permanent);
    f.advance(f.interval / 2);
    await f.health();
    f.advance(f.interval / 2);
    await assert.rejects(f.status(), unclear);
    await f.health();
    assert.equal((await f.status()).goneConfirmed, true);
    assert.equal((await f.next.cancel(f.first)).workerProcess, "unchecked");
  });

  for (const minutes of [5, 8]) {
    await t.test(`a five-minute schedule settles absence at minute ${2 * minutes} with ${minutes}-minute sweeps`, async (t) => {
      const f = await fixture(t, 5 * 60_000);
      const sweep = minutes * 60_000;
      f.modes.set(f.first.threadId, "missing");
      f.modes.set(f.other.threadId, "missing");
      await assert.rejects(f.status(), unclear);
      f.advance(3 * 60_000);
      assert.equal((await f.health()).available, true);
      f.advance(sweep - 3 * 60_000);
      await assert.rejects(f.status(), unclear);
      f.advance(3 * 60_000);
      assert.equal((await f.health()).available, true);
      f.advance(sweep - 3 * 60_000);
      assert.equal((await f.status()).goneConfirmed, true);
    });
  }

  await t.test("an intervening 200 resets absence on the irregular 0, 8, 16 minute cadence", async (t) => {
    const f = await fixture(t, 5 * 60_000);
    f.modes.set(f.first.threadId, "missing");
    await assert.rejects(f.status(), unclear);
    f.advance(3 * 60_000);
    await f.health();
    f.advance(5 * 60_000);
    f.modes.delete(f.first.threadId);
    assert.equal((await f.status()).status, "running");
    f.advance(3 * 60_000);
    await f.health();
    f.advance(5 * 60_000);
    f.modes.set(f.first.threadId, "missing");
    await assert.rejects(f.status(), unclear);
    await f.health();
    await assert.rejects(f.status(), unclear);
  });

  await t.test("a replacement instance cannot consume an already verified pair on a single-worker host", async (t) => {
    const f = await fixture(t);
    const log = t.mock.method(console, "error", () => {});
    f.store.exec("DELETE FROM t3_bridge_launch WHERE launch_key <> 'first'");
    f.modes.set(f.first.threadId, "missing");
    await assert.rejects(f.status(), unclear);
    f.advance(f.interval / 2);
    await f.health();
    f.advance(f.interval / 2);
    await assert.rejects(f.status(), unclear);
    await f.health();
    f.changeIdentity();
    const restart = f.restart();
    await assert.rejects(f.status(f.first, restart), unclear);
    const health = await restart.health();
    assert.equal(health.available, false);
    assert.equal(health.warning, "identity_changed");
    assert.equal(log.mock.callCount(), 1);
    assert.equal(f.store.prepare("SELECT terminal_run FROM t3_bridge_launch").get()?.terminal_run, null);
  });
});

test("relay verification uses a bounded parallel pool and abandons unverified relays at its deadline", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "t3-bridge-"));
  const store = new DatabaseSync(":memory:");
  const installationId = "installation-one";
  const bridge = new T3CodeBridge({ endpoint: new URL("https://api.github.com"), bearer: "test-session",
    store, reportDirectory: directory, installationId });
  t.after(() => { bridge.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const pending = new Map<string, { url: string; token: string }>();
  const insert = store.prepare(`INSERT INTO t3_bridge_launch
    (launch_key, reference, project, report_digest, delivery) VALUES (?, ?, 'project', ?, 'accepted')`);
  for (let index = 1; index <= 12; index++) {
    const key = `work-${index}`;
    const bearer = `bridge.${index}.${randomBytes(32).toString("base64url")}`;
    const reference = createHash("sha256").update(JSON.stringify([installationId, key])).digest("hex");
    insert.run(key, reference, createHash("sha256").update(bearer).digest("hex"));
    pending.set(key, { url: "https://api.github.com", token: bearer });
  }
  let inFlight = 0;
  let peak = 0;
  t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
    const signal = options.signal!;
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    inFlight--;
    throw signal.reason;
  });
  const log = t.mock.method(console, "error", () => {});
  const safety = new AbortController();
  const timer = setTimeout(() => safety.abort(), 100);
  const watchdog = new AbortController();
  t.after(() => { clearTimeout(timer); watchdog.abort(); });
  const blocked = await Promise.race([
    bridge.restoreReportRelays((key) => pending.get(key), safety.signal),
    delay(1_000, undefined, { signal: watchdog.signal }).then(() => assert.fail("Relay verification did not finish")),
  ]);
  watchdog.abort();
  assert.equal(peak, 4);
  assert.equal(inFlight, 0);
  assert.deepEqual(new Set(blocked), new Set(pending.keys()));
  assert.equal(log.mock.callCount(), 1);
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
    return workerStopped === undefined ? undefined : { ...target, stopped: workerStopped };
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
    if (url.pathname === "/.well-known/t3/environment") return Response.json({ environmentId: "test-environment" });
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
