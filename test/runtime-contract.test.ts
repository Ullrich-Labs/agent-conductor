import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { inspect } from "node:util";
import test from "node:test";
import {
  FakeAgentRuntime, FakeT3CodeTransport, RuntimeError, T3CodeRuntime, T3CodeTransportError,
  type AgentReport, type AgentRuntime, type ReportReader, type RuntimeFailure, type RuntimeHandle,
  type RuntimeStart, type RuntimeStatus,
} from "../src/runtime/index.ts";

interface Fixture {
  runtime: AgentRuntime;
  reconnect(): AgentRuntime;
  starts(): number;
  failNextStart(error: RuntimeFailure | "lost-reply"): void;
  failNextSend(error: RuntimeFailure | "lost-reply"): void;
  setStatus(handle: RuntimeHandle, status: RuntimeStatus): void;
  archiveThread(handle: RuntimeHandle): void;
}

const implementations: Record<string, (readReport: ReportReader) => Fixture> = {
  fake: (readReport) => {
    const fake = new FakeAgentRuntime(readReport);
    return {
      runtime: fake, reconnect: () => fake, starts: () => fake.starts,
      failNextStart: (failure) => fake.failNextStart(failure),
      failNextSend: (failure) => fake.failNextSend(failure),
      setStatus: (handle, status) => fake.setStatus(handle, status),
      archiveThread: (handle) => fake.archiveThread(handle),
    };
  },
  "T3 Code bridge": (readReport) => {
    const transport = new FakeT3CodeTransport();
    return {
      runtime: new T3CodeRuntime(transport, readReport),
      reconnect: () => new T3CodeRuntime(transport, readReport),
      starts: () => transport.starts,
      failNextStart: (failure) => transport.failNextStart(failure),
      failNextSend: (failure) => transport.failNextSend(failure),
      setStatus: (handle, status) => transport.setStatus(handle, status),
      archiveThread: (handle) => transport.archiveThread(handle),
    };
  },
};

const start: RuntimeStart = { launchKey: "start-1", project: "project-1", prompt: "Implement the task." };
const launchKey = start.launchKey;
const result: AgentReport = {
  version: 1, run_id: 1, card_id: 1, report_id: "a0000000-0000-4000-8000-000000000001",
  launch_key: launchKey, role: "work", status: "done",
  result: { head_sha: "a".repeat(40), pr_number: 30, summary: "Implementation ready" },
};

function failure(kind: RuntimeFailure) {
  return (error: unknown) => error instanceof RuntimeError && error.kind === kind;
}

for (const [name, fixture] of Object.entries(implementations)) {
  test(`${name}: concurrent retries, reconnect and cancel reuse the original launch`, async () => {
    const { runtime, reconnect, starts } = fixture(() => undefined);
    assert.deepEqual(await runtime.health(), { available: true, cancelConfirmation: "configured" });
    assert.deepEqual(await runtime.list(start.launchKey), []);

    const [first, replay] = await Promise.all([runtime.start(start), reconnect().start(start)]);
    assert.deepEqual(first, replay);
    assert.equal(starts(), 1);

    assert.equal((await runtime.cancel(first)).workerProcess, "stopped");
    await reconnect().cancel(first);
    assert.equal((await reconnect().status(first)).status, "gone");
    assert.deepEqual(await reconnect().start(start), first);
    assert.equal(starts(), 1);
    assert.deepEqual(await runtime.list(start.launchKey), [{ handle: first, observation: await runtime.status(first) }]);
  });

  test(`${name}: a lost start reply is unclear and the run can be found and retried by key`, async () => {
    const { runtime, reconnect, starts, failNextStart } = fixture(() => undefined);
    failNextStart("lost-reply");
    await assert.rejects(runtime.start(start), failure("unclear"));
    assert.equal(starts(), 1);
    const client = reconnect();
    const [found] = await client.list(start.launchKey);
    assert.ok(found);
    assert.equal(found.observation.status, "running");
    assert.deepEqual(await client.start(start), found.handle);
    assert.equal(starts(), 1);
  });

  test(`${name}: a fix has its own launch, recovers a lost reply and rejects invalid resumes`, async () => {
    const { runtime, reconnect, starts, failNextStart, setStatus, archiveThread } = fixture(() => undefined);
    const reporting = { url: "https://api.github.com", token: `bridge.1.${randomBytes(32).toString("base64url")}` };
    const parent = await runtime.start({ ...start, reporting });
    setStatus(parent, "idle");
    const fix = {
      ...start, launchKey: "fix-1", resume: parent,
      reporting: { ...reporting, token: `bridge.2.${randomBytes(32).toString("base64url")}` },
    };
    await assert.rejects(runtime.start({ ...fix, project: "another-project" }), failure("permanent"));
    await assert.rejects(runtime.start({ ...fix, resume: { ...parent, launchKey: "unknown" } }), failure("permanent"));
    await assert.rejects(runtime.start({ ...fix, resume: { ...parent, reference: "unknown" } }), failure("permanent"));
    await assert.rejects(runtime.start({ ...fix, reporting }), failure("refused"));
    assert.deepEqual(await runtime.list(fix.launchKey), []);
    assert.equal(starts(), 1);

    failNextStart("lost-reply");
    await assert.rejects(runtime.start(fix), failure("unclear"));
    const recovered = await reconnect().start(fix);
    assert.notEqual(recovered.reference, parent.reference);
    assert.equal(starts(), 2);
    assert.equal((await runtime.cancel(recovered)).workerProcess, "stopped");
    assert.equal((await runtime.status(parent)).status, "idle");
    archiveThread(parent);
    await assert.rejects(runtime.start({ ...fix, launchKey: "fix-2", reporting: undefined }),
      (error) => error instanceof RuntimeError && error.kind === "permanent" && error.reason === "resume-unavailable");
    assert.deepEqual(await runtime.list("fix-2"), []);
    assert.deepEqual(await reconnect().start(fix), recovered);
  });

  test(`${name}: retry after a lost reply also deduplicates without a previous successful lookup`, async () => {
    const { runtime, reconnect, starts, failNextStart } = fixture(() => undefined);
    failNextStart("lost-reply");
    await assert.rejects(runtime.start(start), failure("unclear"));
    const recovered = await reconnect().start(start);
    assert.equal(starts(), 1);
    assert.deepEqual((await runtime.list(start.launchKey))[0]?.handle, recovered);
  });

  test(`${name}: distinguishes a definite refusal, an unclear request, and permanent failure`, async () => {
    const { runtime, starts, failNextStart } = fixture(() => undefined);
    for (const error of ["refused", "unclear", "permanent"] as const) {
      failNextStart(error);
      await assert.rejects(runtime.start(start), failure(error));
      assert.equal(starts(), 0);
      assert.deepEqual(await runtime.list(start.launchKey), []);
    }
  });

  test(`${name}: keyed sends can be reconciled after a lost reply without redelivering`, async () => {
    const { runtime, reconnect, failNextSend, setStatus } = fixture(() => undefined);
    const handle = await runtime.start(start);
    const attempt = "reminder-1";
    const next = "reminder-2";
    const message = "Send a report.";
    setStatus(handle, "idle");
    assert.equal(await runtime.wasSent(handle, attempt), false);
    failNextSend("lost-reply");
    await assert.rejects(runtime.send(handle, message, attempt), failure("unclear"));
    const client = reconnect();
    assert.equal(await client.wasSent(handle, attempt), true);
    assert.equal((await client.status(handle)).status, "running");

    setStatus(handle, "idle");
    const idle = await client.status(handle);
    await Promise.all([client.send(handle, message, attempt), runtime.send(handle, message, attempt)]);
    assert.deepEqual(await client.status(handle), idle);

    failNextSend("refused");
    await assert.rejects(client.send(handle, message, next), failure("refused"));
    assert.equal(await client.wasSent(handle, next), false);
    await client.send(handle, message, next);
    assert.equal(await client.wasSent(handle, next), true);
    assert.equal((await client.status(handle)).status, "running");
    await client.cancel(handle);
    assert.equal(await reconnect().wasSent(handle, attempt), true);
  });

  test(`${name}: stable observation identities and explicit results across turns`, async () => {
    const reports = new Map<string, AgentReport>();
    const { runtime, reconnect, setStatus } = fixture((key) => reports.get(key));
    const handle = await runtime.start(start);
    const initial = await runtime.status(handle);
    assert.equal(initial.status, "running");
    assert.deepEqual(initial, await reconnect().status(handle));

    setStatus(handle, "idle");
    const idle = await runtime.status(handle);
    setStatus(handle, "idle");
    assert.deepEqual(idle, await reconnect().status(handle));
    assert.equal(idle.status, "idle");
    assert.equal(await runtime.result(handle), undefined);

    await runtime.send(handle, "Send a report.", "reminder-1");
    const runningAgain = await runtime.status(handle);
    assert.equal(runningAgain.status, "running");
    assert.notEqual(runningAgain.id, initial.id);

    setStatus(handle, "idle");
    const idleAgain = await runtime.status(handle);
    assert.equal(idleAgain.status, "idle");
    assert.notEqual(idleAgain.id, idle.id);

    setStatus(handle, "errored");
    const errored = await runtime.status(handle);
    assert.equal(errored.status, "errored");
    assert.deepEqual(errored, (await reconnect().list(start.launchKey))[0]?.observation);

    reports.set(start.launchKey, result);
    assert.deepEqual(await runtime.result(handle), result);
    const fix = await runtime.start({ ...start, launchKey: "fix-1", resume: handle });
    assert.notEqual(fix.reference, handle.reference);
    assert.equal(await runtime.result(fix), undefined);
    await runtime.cancel(handle);
    assert.deepEqual(await runtime.result(handle), result);
    assert.equal((await runtime.status(fix)).status, "running");
  });
}

test("T3 Code adapter rejects a status response for a different run", async () => {
  class WrongRunTransport extends FakeT3CodeTransport {
    override async readRun(reference: string) {
      return { ...await super.readRun(reference), reference: "different-run" };
    }
  }
  const runtime = new T3CodeRuntime(new WrongRunTransport(), () => undefined);
  const handle = await runtime.start(start);
  await assert.rejects(runtime.status(handle), failure("unclear"));
});

test("T3 Code adapter requires the target run's terminal observation to confirm a stop", async () => {
  class UnconfirmedStopTransport extends FakeT3CodeTransport {
    override async stopRun(reference: string) {
      return { run: await this.readRun(reference), workerProcess: "unchecked" as const };
    }
  }
  const runtime = new T3CodeRuntime(new UnconfirmedStopTransport(), () => undefined);
  const handle = await runtime.start(start);
  await assert.rejects(runtime.cancel(handle), failure("unclear"));
});

test("fake T3 Code transport preserves permanent backend errors on read and stop", async () => {
  class FailingBackend extends FakeAgentRuntime {
    override async status(): Promise<never> {
      throw new RuntimeError("permanent");
    }

    override async cancel(): Promise<never> {
      throw new RuntimeError("permanent");
    }
  }
  const runtime = new T3CodeRuntime(new FakeT3CodeTransport(new FailingBackend()), () => undefined);
  const handle = await runtime.start(start);
  await assert.rejects(runtime.status(handle), failure("permanent"));
  await assert.rejects(runtime.cancel(handle), failure("permanent"));
});

test("T3 Code adapter discards transport diagnostics, and an unavailable lookup never means absent", async () => {
  const diagnostic = "private transport diagnostic";
  class FailingTransport extends FakeT3CodeTransport {
    override async ensureRun(): Promise<never> {
      throw new Error(diagnostic);
    }

    override async findRun(): Promise<never> {
      throw Object.assign(new T3CodeTransportError("outcome-unknown"), { cause: new Error(diagnostic) });
    }

    override async checkHealth() {
      return false;
    }
  }

  function sanitized(error: unknown) {
    assert.ok(error instanceof RuntimeError);
    assert.equal(error.kind, "unclear");
    assert.equal(error.cause, undefined);
    assert.ok(!inspect(error, { showHidden: true }).includes(diagnostic));
    return true;
  }

  const runtime = new T3CodeRuntime(new FailingTransport(), () => { throw new Error(diagnostic); });
  await assert.rejects(runtime.start(start), sanitized);
  await assert.rejects(runtime.list(start.launchKey), sanitized);
  await assert.rejects(runtime.result({ reference: "example", launchKey: start.launchKey }), sanitized);
  assert.deepEqual(await runtime.health(), { available: false, cancelConfirmation: "configured" });
});
